import { normalizeInput } from './schema.js';
import { buildClockModel } from './calibration.js';
import { absNs, cmpNs, formatDuration, medianNs } from './time.js';

const SEVERITY_RANK = { error: 0, warn: 1, info: 2 };
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };

function timestampSignature(event) {
  return [event.sw, event.hw, event.switchTs].map((value) => (value === undefined ? '-' : value.toString())).join('|');
}

function resolvePoint(model, event, packetId) {
  const point = {
    packetId,
    eventId: event.id,
    direction: event.direction,
    queue: event.queue,
    seq: event.seq ?? null,
    swNs: event.sw ?? null,
    hwRawNs: event.hw ?? null,
    switchRawNs: event.switchTs ?? null,
    trueNs: null,
    primarySource: null,
    segmentId: null,
    hwTrueNs: null,
    switchTrueNs: null,
    switchOffsetScope: null,
  };

  let segment = null;
  if (event.sw !== undefined) segment = model.segmentForRef(event.sw);
  else if (event.hw !== undefined) segment = model.segmentForPhc(event.hw);
  if (segment) point.segmentId = segment.id;

  if (event.hw !== undefined && segment?.fit) {
    point.hwTrueNs = segment.mapPhc(event.hw);
    point.trueNs = point.hwTrueNs;
    point.primarySource = 'hw-calibrated';
  }

  if (event.switchTs !== undefined && point.segmentId) {
    const mapped = model.mapSwitch(point.segmentId, event.switchTs);
    if (mapped) {
      point.switchTrueNs = mapped.trueNs;
      point.switchOffsetScope = mapped.scope;
      if (point.trueNs === null) {
        point.trueNs = mapped.trueNs;
        point.primarySource = 'switch-calibrated';
      }
    }
  }

  if (point.trueNs === null && event.sw !== undefined) {
    point.trueNs = event.sw;
    point.primarySource = 'sw';
  }
  return point;
}

function calibrationSummary(model) {
  const shift = model.segmentSwitchShifts();
  return {
    segments: model.segments.map((segment) => ({
      id: segment.id,
      index: segment.index,
      startRefNs: segment.startRef,
      endRefNs: segment.endRef,
      reloadId: segment.boundaryReload?.id ?? null,
      reloadAtSwNs: segment.boundaryReload?.atSw ?? null,
      sampleCount: segment.fit?.sampleCount ?? 0,
      slope: segment.fit?.slope ?? null,
      driftPpm: segment.fit ? (segment.fit.slope - 1) * 1e6 : null,
      interceptMs: segment.fit?.interceptMs ?? null,
      residualRmsNs: segment.fit?.residualRmsNs ?? null,
      residualMaxNs: segment.fit?.residualMaxNs ?? null,
      enoughSamples: (segment.fit?.sampleCount ?? 0) >= model.options.minCalibrationSamples,
    })),
    switchOffsets: [...model.switchOffsets.values()].map((offset) => ({
      key: offset.key,
      segmentId: offset.segmentId,
      offsetPhcMinusSwitchNs: offset.offsetNs,
      sampleCount: offset.sampleCount,
      maxDeviationNs: offset.maxDeviationNs,
      driftNsPerSecond: offset.driftNsPerSecond,
    })),
    globalSwitchOffsetPhcMinusSwitchNs: model.globalSwitchOffsetNs,
    switchOffsetMaxShiftNs: shift.maxShiftNs,
    switchOffsetShiftPair: shift.pair,
  };
}

/**
 * Validate a SO_TIMESTAMPING event capture and compute packet true intervals,
 * clock offsets, anomalies and calibration actions.
 *
 * Input shape is documented in README.md. All nanosecond values may be
 * decimal strings (recommended for epoch-scale values), numbers or BigInts.
 */
export function analyzeCapture(rawInput) {
  const input = normalizeInput(rawInput);
  const model = buildClockModel(input);
  const options = input.options;

  const anomalies = [];
  const actions = new Map();
  const addAnomaly = (anomaly) => {
    anomalies.push({ anomalyId: `ANM-${String(anomalies.length + 1).padStart(4, '0')}`, ...anomaly });
  };
  const addAction = (action) => {
    const key = `${action.code}::${action.target}`;
    if (!actions.has(key)) actions.set(key, { actionId: `ACT-${String(actions.size + 1).padStart(4, '0')}`, ...action });
  };

  // ---- Reload boundaries: always explain the time-source switch. ----------
  for (const reload of input.reloads) {
    addAnomaly({
      code: 'clock-source-switch',
      severity: 'info',
      category: 'clock',
      message: `驱动重载 ${reload.id}（${reload.fromSource ?? '未知源'} → ${reload.toSource ?? '未知源'}）切换时间源，时间线按重载边界分段`,
      relatedReloadId: reload.id,
      details: {
        atSwNs: reload.atSw,
        atPhcNs: reload.atPhc ?? null,
        phcJumpNs: reload.phcJumpNs ?? null,
        fromSource: reload.fromSource,
        toSource: reload.toSource,
      },
    });
    const segmentAfter = model.segments.find((segment) => segment.startRef === reload.atSw)
      ?? model.segments[model.segments.length - 1];
    const covered = segmentAfter?.fit && segmentAfter.fit.sampleCount >= options.minCalibrationSamples;
    addAction({
      code: 'recalibrate-clock-after-reload',
      priority: covered ? 'medium' : 'high',
      target: `segment:${segmentAfter?.id ?? 'seg-1'}`,
      title: `重载后重建 PHC 校准（${reload.id}）`,
      detail: covered
        ? `重载后段 ${segmentAfter.id} 已有 ${segmentAfter.fit.sampleCount} 个校准样本，建议复核残差与偏移`
        : '重载切换时间源后旧 PHC 校准失效，需采集新的 {ref, phc} 样本并重建分段线性模型',
      related: { reloadId: reload.id, segmentId: segmentAfter?.id ?? null },
    });
  }

  // ---- Calibration quality. ----------------------------------------------
  for (const segment of model.segments) {
    if (!segment.fit) {
      addAnomaly({
        code: 'calibration-missing',
        severity: 'warn',
        category: 'calibration',
        message: `校准段 ${segment.id} 缺少 {ref, phc} 样本，该段硬件时间戳无法映射到真实时间`,
        details: { segmentId: segment.id },
      });
      addAction({
        code: 'collect-calibration-samples',
        priority: 'high',
        target: `segment:${segment.id}`,
        title: `采集校准样本（${segment.id}）`,
        detail: `至少需要 ${options.minCalibrationSamples} 组配对的参考时钟与 PHC 读数`,
        related: { segmentId: segment.id },
      });
      continue;
    }
    if (segment.fit.sampleCount < options.minCalibrationSamples) {
      addAnomaly({
        code: 'calibration-insufficient-samples',
        severity: 'warn',
        category: 'calibration',
        message: `校准段 ${segment.id} 仅有 ${segment.fit.sampleCount} 个样本（建议 ≥ ${options.minCalibrationSamples}），漂移拟合不可靠`,
        details: { segmentId: segment.id, sampleCount: segment.fit.sampleCount },
      });
      addAction({
        code: 'collect-calibration-samples',
        priority: 'medium',
        target: `segment:${segment.id}`,
        title: `补充校准样本（${segment.id}）`,
        detail: '样本不足时斜率固定为 1，无法修正 PHC 漂移',
        related: { segmentId: segment.id },
      });
    }
    if (segment.fit.residualRmsNs > options.residualWarnNs) {
      addAnomaly({
        code: 'calibration-residual',
        severity: 'warn',
        category: 'calibration',
        message: `校准段 ${segment.id} 拟合残差 RMS 为 ${formatDuration(segment.fit.residualRmsNs)}，超过阈值 ${formatDuration(options.residualWarnNs)}`,
        details: {
          segmentId: segment.id,
          residualRmsNs: segment.fit.residualRmsNs,
          residualMaxNs: segment.fit.residualMaxNs,
        },
      });
      addAction({
        code: 'recalibrate-phc',
        priority: 'medium',
        target: `segment:${segment.id}`,
        title: `重新校准 PHC 段 ${segment.id}`,
        detail: '残差过大可能来自时钟跳变、样本噪声或未建模的漂移',
        related: { segmentId: segment.id },
      });
    }
  }

  // ---- Switch <-> PHC fixed offset drift across reload segments. ----------
  const shiftInfo = model.segmentSwitchShifts();
  if (shiftInfo.maxShiftNs > options.switchOffsetToleranceNs) {
    const firstOffset = model.switchOffsets.get(shiftInfo.pair.fromSegmentId);
    const lastOffset = model.switchOffsets.get(shiftInfo.pair.toSegmentId);
    addAnomaly({
      code: 'switch-offset-shift',
      severity: 'warn',
      category: 'calibration',
      message: `交换机硬件时间戳与 PHC 的偏移在 ${shiftInfo.pair.fromSegmentId} → ${shiftInfo.pair.toSegmentId} 之间变化 ${formatDuration(shiftInfo.maxShiftNs)}（${formatDuration(firstOffset?.offsetNs)} → ${formatDuration(lastOffset?.offsetNs)}），单一固定偏移不再成立`,
      details: {
        fromSegmentId: shiftInfo.pair.fromSegmentId,
        toSegmentId: shiftInfo.pair.toSegmentId,
        fromOffsetNs: firstOffset?.offsetNs ?? null,
        toOffsetNs: lastOffset?.offsetNs ?? null,
        shiftNs: shiftInfo.maxShiftNs,
        toleranceNs: options.switchOffsetToleranceNs,
      },
    });
    addAction({
      code: 'recalibrate-switch-offset',
      priority: 'high',
      target: 'domain:switch-phc',
      title: '重新标定交换机↔PHC 偏移',
      detail: '重载后 NIC 时间源/PHC 纪元可能改变；请在每个时间源段内采集 {switchTs, phc} 样本，或对交换机时间域单独建模',
      related: { fromSegmentId: shiftInfo.pair.fromSegmentId, toSegmentId: shiftInfo.pair.toSegmentId },
    });
  }
  for (const offsetModel of model.switchOffsets.values()) {
    if (offsetModel.maxDeviationNs > options.switchOffsetToleranceNs) {
      addAnomaly({
        code: 'switch-offset-drift',
        severity: 'warn',
        category: 'calibration',
        message: `交换机↔PHC 偏移在 ${offsetModel.segmentId ?? offsetModel.key} 内最大偏差 ${formatDuration(offsetModel.maxDeviationNs)} 超过容差`,
        details: {
          segmentId: offsetModel.segmentId,
          maxDeviationNs: offsetModel.maxDeviationNs,
          driftNsPerSecond: offsetModel.driftNsPerSecond,
          toleranceNs: options.switchOffsetToleranceNs,
        },
      });
      addAction({
        code: 'recalibrate-switch-offset',
        priority: 'medium',
        target: `domain:switch-phc:${offsetModel.segmentId ?? offsetModel.key}`,
        title: '检查交换机时间戳漂移',
        detail: '固定偏移假设不成立，需要线性漂移模型或提高校准样本密度',
        related: { segmentId: offsetModel.segmentId },
      });
    }
  }

  // ---- Group raw SO_TIMESTAMPING events by packet correlation id. ----------
  const packetMap = new Map();
  for (const event of input.events) {
    let packet = packetMap.get(event.packetId);
    if (!packet) {
      packet = {
        packetId: event.packetId,
        seq: event.seq ?? null,
        queue: event.queue,
        firstIndex: event.rawIndex,
        events: [],
        ingress: [],
        egress: [],
      };
      packetMap.set(event.packetId, packet);
    }
    packet.events.push(event);
    if (packet.seq === null && event.seq !== undefined) packet.seq = event.seq;
    if (event.direction === 'ingress') packet.ingress.push(event);
    else packet.egress.push(event);
  }

  const lossByPacket = new Map();
  const lossBySeq = new Map();
  for (const loss of input.losses) {
    if (loss.packetId !== undefined) {
      if (!lossByPacket.has(loss.packetId)) lossByPacket.set(loss.packetId, []);
      lossByPacket.get(loss.packetId).push(loss);
    }
    if (loss.seq !== undefined) {
      if (!lossBySeq.has(loss.seq)) lossBySeq.set(loss.seq, []);
      lossBySeq.get(loss.seq).push(loss);
    }
  }
  const matchedLosses = new Set();

  // Input array disorder (capture order vs logical seq).
  const firstSeen = [...packetMap.values()].map((packet) => ({
    packetId: packet.packetId,
    seq: packet.seq,
    index: packet.firstIndex,
  }));
  let inputInversions = 0;
  const inversionExamples = [];
  for (let i = 0; i < firstSeen.length; i += 1) {
    for (let j = i + 1; j < firstSeen.length; j += 1) {
      const a = firstSeen[i];
      const b = firstSeen[j];
      if (a.seq !== null && b.seq !== null && a.seq > b.seq) {
        inputInversions += 1;
        if (inversionExamples.length < 5) {
          inversionExamples.push({ earlierPacketId: a.packetId, earlierSeq: a.seq, laterPacketId: b.packetId, laterSeq: b.seq });
        }
      }
    }
  }
  if (inputInversions > 0) {
    addAnomaly({
      code: 'input-out-of-order',
      severity: 'info',
      category: 'ingestion',
      message: `事件输入顺序与 seq 不一致：${inputInversions} 个逆序对；分析已按 packetId 分组并按真实时间排序，不影响区间计算`,
      details: { inversionCount: inputInversions, examples: inversionExamples },
    });
  }

  const packetResults = [];
  const timeline = [];

  for (const packet of packetMap.values()) {
    const codes = [];
    const addPacketAnomaly = (anomaly) => {
      codes.push(anomaly.code);
      addAnomaly({ ...anomaly, packetId: packet.packetId, seq: packet.seq, queue: packet.queue });
    };

    const queuesUsed = new Set(packet.events.map((event) => event.queue));
    if (queuesUsed.size > 1) {
      addPacketAnomaly({
        code: 'queue-mismatch',
        severity: 'warn',
        category: 'queue',
        message: `包 ${packet.packetId} 的事件跨越多个队列: ${[...queuesUsed].join(', ')}`,
        details: { queues: [...queuesUsed] },
      });
    }
    const seqsUsed = new Set(packet.events.map((event) => event.seq).filter((seq) => seq !== undefined));
    if (seqsUsed.size > 1) {
      addPacketAnomaly({
        code: 'seq-mismatch',
        severity: 'warn',
        category: 'correlation',
        message: `包 ${packet.packetId} 的事件携带多个 seq: ${[...seqsUsed].join(', ')}`,
        details: { seqs: [...seqsUsed] },
      });
    }

    for (const direction of ['ingress', 'egress']) {
      const duplicates = packet[direction];
      if (duplicates.length > 1) {
        const identical = duplicates.every((event) => timestampSignature(event) === timestampSignature(duplicates[0]));
        addPacketAnomaly({
          code: identical ? 'duplicate-event' : 'conflicting-timestamps',
          severity: identical ? 'info' : 'error',
          category: 'duplicate',
          message: identical
            ? `包 ${packet.packetId} 的 ${direction} 方向存在 ${duplicates.length} 条时间戳完全相同的 SO_TIMESTAMPING 记录`
            : `包 ${packet.packetId} 的 ${direction} 方向存在 ${duplicates.length} 条时间戳互相冲突的记录`,
          direction,
          details: { direction, count: duplicates.length, eventIds: duplicates.map((event) => event.id) },
        });
        addAction({
          code: identical ? 'inspect-duplicate-timestamps' : 'inspect-timestamping-source',
          priority: identical ? 'low' : 'high',
          target: `packet:${packet.packetId}:${direction}`,
          title: identical ? `核查重复时间戳记录 ${packet.packetId}` : `解决冲突时间戳 ${packet.packetId}`,
          detail: identical
            ? '重复上报可能来自重复 cmsg/重传事件；区间计算采用输入顺序中的第一条规范记录'
            : '同一方向多条记录时间戳不一致，需检查时间戳来源与驱动去重逻辑',
          related: { packetId: packet.packetId, direction },
        });
      }
    }

    const lossRecords = [];
    const seenLoss = new Set();
    const candidateLosses = [
      ...(lossByPacket.get(packet.packetId) ?? []),
      ...(packet.seq !== null ? lossBySeq.get(packet.seq) ?? [] : []),
    ];
    for (const loss of candidateLosses) {
      if (seenLoss.has(loss)) continue;
      seenLoss.add(loss);
      lossRecords.push(loss);
    }
    for (const loss of lossRecords) matchedLosses.add(loss);
    const flaggedDropped = packet.events.some((event) => event.dropped);

    const ingressEvent = packet.ingress[0] ?? null;
    const egressEvent = packet.egress[0] ?? null;
    const ingressPoint = ingressEvent ? resolvePoint(model, ingressEvent, packet.packetId) : null;
    const egressPoint = egressEvent ? resolvePoint(model, egressEvent, packet.packetId) : null;
    if (ingressPoint) timeline.push(ingressPoint);
    if (egressPoint) timeline.push(egressPoint);

    const intervals = {
      trueNs: null,
      trueSource: null,
      swNs: null,
      hwNs: null,
      switchNs: null,
    };
    const offsets = {};

    if (ingressPoint && egressPoint) {
      if (ingressPoint.swNs !== null && egressPoint.swNs !== null) {
        intervals.swNs = egressPoint.swNs - ingressPoint.swNs;
      }
      if (ingressPoint.hwRawNs !== null && egressPoint.hwRawNs !== null) {
        intervals.hwNs = egressPoint.hwRawNs - ingressPoint.hwRawNs;
      }
      if (ingressPoint.switchRawNs !== null && egressPoint.switchRawNs !== null) {
        intervals.switchNs = egressPoint.switchRawNs - ingressPoint.switchRawNs;
      }
      if (ingressPoint.hwTrueNs !== null && egressPoint.hwTrueNs !== null) {
        intervals.trueNs = egressPoint.hwTrueNs - ingressPoint.hwTrueNs;
        intervals.trueSource = 'hw-calibrated';
      } else if (intervals.swNs !== null) {
        intervals.trueNs = intervals.swNs;
        intervals.trueSource = 'sw';
      } else if (ingressPoint.switchTrueNs !== null && egressPoint.switchTrueNs !== null) {
        intervals.trueNs = egressPoint.switchTrueNs - ingressPoint.switchTrueNs;
        intervals.trueSource = 'switch-calibrated';
      }

      if (ingressPoint.hwTrueNs !== null && ingressPoint.swNs !== null) {
        offsets.ingressHwMinusSwNs = ingressPoint.hwTrueNs - ingressPoint.swNs;
      }
      if (egressPoint.hwTrueNs !== null && egressPoint.swNs !== null) {
        offsets.egressHwMinusSwNs = egressPoint.hwTrueNs - egressPoint.swNs;
      }
      if (ingressPoint.switchTrueNs !== null && ingressPoint.hwTrueNs !== null) {
        offsets.ingressSwitchMinusHwTrueNs = ingressPoint.switchTrueNs - ingressPoint.hwTrueNs;
      }
      if (egressPoint.switchTrueNs !== null && egressPoint.hwTrueNs !== null) {
        offsets.egressSwitchMinusHwTrueNs = egressPoint.switchTrueNs - egressPoint.hwTrueNs;
      }
    }

    let status = 'ok';
    const hasPair = Boolean(ingressPoint && egressPoint);

    if (!hasPair) {
      const missingDirection = ingressPoint ? 'egress' : 'ingress';
      if (lossRecords.length > 0 || flaggedDropped) {
        status = 'lost';
        const reasons = [...new Set(lossRecords.map((loss) => loss.reason).filter(Boolean))];
        addPacketAnomaly({
          code: 'packet-loss',
          severity: 'warn',
          category: 'loss',
          message: `包 ${packet.packetId}（seq=${packet.seq ?? '?'}，队列 ${packet.queue}）缺少 ${missingDirection} 时间戳，按丢包记录处理${reasons.length ? `：${reasons.join('; ')}` : ''}`,
          direction: missingDirection,
          details: {
            queue: packet.queue,
            missingDirection,
            lossCount: lossRecords.length,
            reasons,
            flaggedDropped,
            lossIds: lossRecords.map((loss) => loss.id),
          },
        });
        addAction({
          code: 'check-queue-loss',
          priority: 'high',
          target: `queue:${packet.queue}`,
          title: `排查队列 ${packet.queue} 丢包`,
          detail: `包 ${packet.packetId} 未形成 ingress/egress 区间；检查队列深度、丢弃计数与驱动统计`,
          related: { queue: packet.queue, packetId: packet.packetId },
        });
      } else {
        status = 'incomplete';
        addPacketAnomaly({
          code: missingDirection === 'egress' ? 'missing-egress' : 'missing-ingress',
          severity: 'warn',
          category: 'capture',
          message: `包 ${packet.packetId} 只有 ${ingressPoint ? 'ingress' : 'egress'} 事件，无法计算完整真实区间`,
          direction: missingDirection,
          details: { queue: packet.queue, presentDirection: ingressPoint ? 'ingress' : 'egress' },
        });
      }
    } else if (lossRecords.length > 0) {
      addPacketAnomaly({
        code: 'loss-record-conflict',
        severity: 'warn',
        category: 'loss',
        message: `包 ${packet.packetId} 同时存在完整 ingress/egress 时间戳和 ${lossRecords.length} 条丢包记录，请核对关联键`,
        details: { lossIds: lossRecords.map((loss) => loss.id) },
      });
    }

    if (hasPair) {
      const trueInterval = intervals.trueNs;
      if (trueInterval !== null) {
        if (trueInterval < 0n) {
          status = 'anomaly';
          addPacketAnomaly({
            code: 'negative-interval',
            severity: 'error',
            category: 'monotonicity',
            message: `包 ${packet.packetId} 校准后真实区间为 ${formatDuration(trueInterval)}：egress 真实时间早于 ingress，时间线单调性被破坏`,
            details: {
              trueIntervalNs: trueInterval,
              trueSource: intervals.trueSource,
              ingressTrueNs: ingressPoint.trueNs,
              egressTrueNs: egressPoint.trueNs,
              rawSwIntervalNs: intervals.swNs,
              rawHwIntervalNs: intervals.hwNs,
              rawSwitchIntervalNs: intervals.switchNs,
            },
          });
        } else if (trueInterval === 0n) {
          status = 'anomaly';
          addPacketAnomaly({
            code: 'zero-interval',
            severity: 'warn',
            category: 'monotonicity',
            message: `包 ${packet.packetId} 的 ingress/egress 真实时间完全相同，区间为 0`,
            details: { trueIntervalNs: 0n, trueSource: intervals.trueSource },
          });
        } else if (trueInterval > options.maxIntervalNs) {
          status = 'anomaly';
          addPacketAnomaly({
            code: 'implausible-interval',
            severity: 'warn',
            category: 'monotonicity',
            message: `包 ${packet.packetId} 真实区间 ${formatDuration(trueInterval)} 超过上限 ${formatDuration(options.maxIntervalNs)}`,
            details: { trueIntervalNs: trueInterval, maxIntervalNs: options.maxIntervalNs },
          });
        }
      }

      if (intervals.hwNs !== null && intervals.hwNs < 0n && intervals.trueNs !== null && intervals.trueNs >= 0n) {
        addPacketAnomaly({
          code: 'raw-monotonicity-break',
          severity: 'warn',
          category: 'monotonicity',
          message: `包 ${packet.packetId} 原始硬件区间为 ${formatDuration(intervals.hwNs)}（负值），分段校准后真实区间为 ${formatDuration(intervals.trueNs)}：重载/时钟跳变造成的纪元错位已被模型修正`,
          details: { rawHwIntervalNs: intervals.hwNs, trueIntervalNs: intervals.trueNs, segmentIngress: ingressPoint.segmentId, segmentEgress: egressPoint.segmentId },
        });
      }
      if (
        intervals.hwNs !== null &&
        intervals.swNs !== null &&
        (intervals.hwNs < 0n) !== (intervals.swNs < 0n)
      ) {
        addPacketAnomaly({
          code: 'timestamp-domain-disagreement',
          severity: 'warn',
          category: 'clock',
          message: `包 ${packet.packetId} 的硬件区间符号（${formatDuration(intervals.hwNs)}）与软件区间符号（${formatDuration(intervals.swNs)}）不一致`,
          details: { rawHwIntervalNs: intervals.hwNs, rawSwIntervalNs: intervals.swNs },
        });
      }
      if (offsets.ingressHwMinusSwNs !== undefined && offsets.egressHwMinusSwNs !== undefined) {
        const offsetDrift = offsets.egressHwMinusSwNs - offsets.ingressHwMinusSwNs;
        if (absNs(offsetDrift) > options.toleranceNs) {
          addPacketAnomaly({
            code: 'timestamp-offset-drift',
            severity: 'warn',
            category: 'clock',
            message: `包 ${packet.packetId} 内 hw−sw 偏移变化 ${formatDuration(offsetDrift)}，超过容差 ${formatDuration(options.toleranceNs)}`,
            details: {
              offsetDriftNs: offsetDrift,
              ingressHwMinusSwNs: offsets.ingressHwMinusSwNs,
              egressHwMinusSwNs: offsets.egressHwMinusSwNs,
              toleranceNs: options.toleranceNs,
            },
          });
        }
      }
    }

    packetResults.push({
      packetId: packet.packetId,
      seq: packet.seq,
      queue: packet.queue,
      status,
      anomalyCodes: codes,
      eventCount: packet.events.length,
      ingressRecordCount: packet.ingress.length,
      egressRecordCount: packet.egress.length,
      intervals,
      offsets,
      ingress: ingressPoint,
      egress: egressPoint,
      lossIds: lossRecords.map((loss) => loss.id),
    });
  }

  // ---- Orphan loss records. ----------------------------------------------
  for (const loss of input.losses) {
    if (matchedLosses.has(loss)) continue;
    addAnomaly({
      code: 'orphan-loss',
      severity: 'warn',
      category: 'loss',
      message: `丢包记录 ${loss.id}（packetId=${loss.packetId ?? '∅'}, seq=${loss.seq ?? '∅'}）未匹配到任何事件包`,
      details: { lossId: loss.id, packetId: loss.packetId ?? null, seq: loss.seq ?? null, queue: loss.queue, reason: loss.reason },
    });
    addAction({
      code: 'reconcile-loss-records',
      priority: 'medium',
      target: `loss:${loss.id}`,
      title: `核对丢包关联键 ${loss.id}`,
      detail: '丢包记录与 SO_TIMESTAMPING 事件的 packetId/seq 不一致，检查采集管线的关联逻辑',
      related: { lossId: loss.id, queue: loss.queue },
    });
  }

  // ---- Duplicate true timestamps across distinct events. ------------------
  const timedEntries = timeline.filter((entry) => entry.trueNs !== null);
  const byTrueTime = new Map();
  for (const entry of timedEntries) {
    const key = entry.trueNs.toString();
    if (!byTrueTime.has(key)) byTrueTime.set(key, []);
    byTrueTime.get(key).push(entry);
  }
  for (const [timeKey, group] of byTrueTime) {
    if (group.length < 2) continue;
    const samePacketPair =
      group.length === 2 && group.every((entry) => entry.packetId === group[0].packetId) &&
      group[0].direction !== group[1].direction;
    if (samePacketPair) continue;
    const tsTrueNs = BigInt(timeKey);
    addAnomaly({
      code: 'duplicate-timestamp',
      severity: 'warn',
      category: 'duplicate',
      message: `${group.length} 个不同方向/包的事件映射到完全相同的真实时间 ${formatDuration(tsTrueNs)}（绝对 ${tsTrueNs} ns）`,
      details: {
        tsTrueNs,
        entries: group.map((entry) => ({
          packetId: entry.packetId,
          seq: entry.seq,
          queue: entry.queue,
          direction: entry.direction,
          eventId: entry.eventId,
          primarySource: entry.primarySource,
          segmentId: entry.segmentId,
        })),
      },
    });
    addAction({
      code: 'inspect-duplicate-timestamps',
      priority: 'medium',
      target: `time:${timeKey}`,
      title: '核查重复时间戳来源',
      detail: '多个事件共享同一纳秒时间戳，可能是时间戳粒度、驱动批量打戳或时钟停摆',
      related: { tsTrueNs },
    });
  }

  // ---- Per-queue, per-direction sequence monotonicity. --------------------
  const monotonicityChecks = [];
  const queues = new Map();
  for (const entry of timedEntries) {
    if (!queues.has(entry.queue)) queues.set(entry.queue, []);
    queues.get(entry.queue).push(entry);
  }
  for (const [queue, entries] of [...queues.entries()].sort((a, b) => cmpNs(BigInt(a[0]), BigInt(b[0])))) {
    for (const direction of ['ingress', 'egress']) {
      const list = entries
        .filter((entry) => entry.direction === direction && entry.seq !== null)
        .sort((a, b) => a.seq - b.seq || cmpNs(a.trueNs, b.trueNs));
      const inversions = [];
      for (let i = 1; i < list.length; i += 1) {
        const previous = list[i - 1];
        const current = list[i];
        const allowed = options.orderToleranceNs;
        if (current.trueNs + allowed < previous.trueNs) {
          const backwardNs = previous.trueNs - current.trueNs;
          const inversion = {
            queue,
            direction,
            previous: { packetId: previous.packetId, seq: previous.seq, eventId: previous.eventId, trueNs: previous.trueNs },
            current: { packetId: current.packetId, seq: current.seq, eventId: current.eventId, trueNs: current.trueNs },
            backwardNs,
          };
          inversions.push(inversion);
          addAnomaly({
            code: 'timeline-inversion',
            severity: 'error',
            category: 'monotonicity',
            message: `队列 ${queue} ${direction} 时间线在 seq ${previous.seq} → ${current.seq} 处回退 ${formatDuration(backwardNs)}（${previous.packetId} → ${current.packetId}）`,
            packetId: current.packetId,
            seq: current.seq,
            queue,
            direction,
            details: inversion,
          });
          addAction({
            code: 'inspect-timeline-order',
            priority: 'high',
            target: `queue:${queue}:${direction}`,
            title: `修复队列 ${queue} ${direction} 单调性`,
            detail: `seq 顺序的真实时间回退 ${formatDuration(backwardNs)}；优先排查时钟跳变、重载时间源切换与驱动时间戳顺序`,
            related: { queue, direction, packetId: current.packetId },
          });
        }
      }
      monotonicityChecks.push({ queue, direction, checked: list.length, inversionCount: inversions.length, inversions });
    }
  }

  // ---- Clock jump detection on the hw-vs-sw offset series. ---------------
  // A single corrupted timestamp must be attributed to the offending event
  // rather than to the innocent event that returns the series to baseline.
  const offsetSeries = timedEntries
    .filter((entry) => entry.hwTrueNs !== null && entry.swNs !== null)
    .map((entry) => ({ entry, offsetNs: entry.hwTrueNs - entry.swNs }));
  const offsetsBySegment = new Map();
  for (const item of offsetSeries) {
    const key = item.entry.segmentId ?? '__none__';
    if (!offsetsBySegment.has(key)) offsetsBySegment.set(key, []);
    offsetsBySegment.get(key).push(item.offsetNs);
  }
  const segmentMedianOffset = new Map();
  for (const [segmentId, offsets] of offsetsBySegment) {
    segmentMedianOffset.set(segmentId, medianNs(offsets));
  }
  for (const item of offsetSeries) {
    const segmentKey = item.entry.segmentId ?? '__none__';
    const baseline = segmentMedianOffset.get(segmentKey) ?? 0n;
    const deviationNs = item.offsetNs - baseline;
    if (absNs(deviationNs) <= options.jumpThresholdNs) continue;
    addAnomaly({
      code: 'clock-jump',
      severity: 'error',
      category: 'clock',
      message: `段 ${item.entry.segmentId} 内 hw−sw 偏移相对段内基线 ${formatDuration(baseline)} 偏离 ${formatDuration(deviationNs)}（阈值 ${formatDuration(options.jumpThresholdNs)}），疑似时钟跳变或坏时间戳`,
      packetId: item.entry.packetId,
      seq: item.entry.seq,
      queue: item.entry.queue,
      direction: item.entry.direction,
      details: {
        deviationNs,
        baselineOffsetNs: baseline,
        currentOffsetNs: item.offsetNs,
        thresholdNs: options.jumpThresholdNs,
        segmentId: item.entry.segmentId,
      },
    });
    addAction({
      code: 'reanchor-clock-segment',
      priority: 'high',
      target: `segment:${item.entry.segmentId}`,
      title: `重新锚定时钟段 ${item.entry.segmentId}`,
      detail: `事件 ${item.entry.packetId} 的偏移偏离基线 ${formatDuration(deviationNs)}；在跳变点两侧拆分校准段并采集新样本，或隔离该坏时间戳`,
      related: { segmentId: item.entry.segmentId, packetId: item.entry.packetId },
    });
  }

  // Large adjacent offset changes that cross a reload segment are explained
  // by the time-source switch and are reported as boundary findings.
  const orderedOffsetSeries = [...offsetSeries].sort(
    (a, b) => cmpNs(a.entry.swNs, b.entry.swNs) || a.entry.eventId.localeCompare(b.entry.eventId),
  );
  for (let i = 1; i < orderedOffsetSeries.length; i += 1) {
    const previous = orderedOffsetSeries[i - 1];
    const current = orderedOffsetSeries[i];
    if (previous.entry.segmentId === current.entry.segmentId) continue;
    const deltaNs = current.offsetNs - previous.offsetNs;
    if (absNs(deltaNs) <= options.jumpThresholdNs) continue;
    const reload = input.reloads.find((item) => item.atSw === model.segmentById.get(current.entry.segmentId)?.startRef);
    addAnomaly({
      code: 'clock-source-switch',
      severity: 'warn',
      category: 'clock',
      message: `hw−sw 偏移在时间源段 ${previous.entry.segmentId} → ${current.entry.segmentId} 之间跳变 ${formatDuration(deltaNs)}，与重载/时间源切换边界吻合`,
      packetId: current.entry.packetId,
      seq: current.entry.seq,
      queue: current.entry.queue,
      details: {
        deltaNs,
        thresholdNs: options.jumpThresholdNs,
        fromSegmentId: previous.entry.segmentId,
        toSegmentId: current.entry.segmentId,
        relatedReloadId: reload?.id ?? null,
      },
    });
    addAction({
      code: 'recalibrate-clock-after-reload',
      priority: 'high',
      target: `segment:${current.entry.segmentId}`,
      title: `重载边界后校准 ${current.entry.segmentId}`,
      detail: '跨段偏移跳变超过阈值，确认新时间源的校准样本已覆盖该区间',
      related: { reloadId: reload?.id ?? null, segmentId: current.entry.segmentId, packetId: current.entry.packetId },
    });
  }

  // ---- Backfill global findings onto their packets. ----------------------
  const packetById = new Map(packetResults.map((packet) => [packet.packetId, packet]));
  const errorCodes = new Set(anomalies.filter((anomaly) => anomaly.severity === 'error').map((anomaly) => anomaly.code));
  for (const anomaly of anomalies) {
    if (!anomaly.packetId) continue;
    const packet = packetById.get(anomaly.packetId);
    if (packet && !packet.anomalyCodes.includes(anomaly.code)) packet.anomalyCodes.push(anomaly.code);
  }
  for (const packet of packetResults) {
    if (packet.status === 'ok' && packet.anomalyCodes.some((code) => errorCodes.has(code))) {
      packet.status = 'anomaly';
    }
  }

  // ---- Finalize ordering and summary. -------------------------------------
  const severityOrder = { error: 0, warn: 1, info: 2 };
  anomalies.sort((a, b) => {
    const severityDiff = severityOrder[a.severity] - severityOrder[b.severity];
    if (severityDiff !== 0) return severityDiff;
    return a.code.localeCompare(b.code) || (a.packetId ?? '').localeCompare(b.packetId ?? '');
  });
  const actionList = [...actions.values()].sort(
    (a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.code.localeCompare(b.code),
  );
  timeline.sort((a, b) => {
    if (a.trueNs === null && b.trueNs === null) return 0;
    if (a.trueNs === null) return 1;
    if (b.trueNs === null) return -1;
    return cmpNs(a.trueNs, b.trueNs) || a.eventId.localeCompare(b.eventId);
  });

  const bySeverity = { error: 0, warn: 0, info: 0 };
  const byCode = {};
  for (const anomaly of anomalies) {
    bySeverity[anomaly.severity] += 1;
    byCode[anomaly.code] = (byCode[anomaly.code] ?? 0) + 1;
  }
  const packetsByStatus = { ok: 0, anomaly: 0, lost: 0, incomplete: 0 };
  for (const packet of packetResults) packetsByStatus[packet.status] += 1;
  const distinctQueues = new Set(input.events.map((event) => event.queue));

  return {
    schemaVersion: 1,
    ok: bySeverity.error === 0,
    summary: {
      events: input.events.length,
      packets: packetResults.length,
      queues: distinctQueues.size,
      queueMetadata: input.queues.size,
      reloads: input.reloads.length,
      calibrationSamples: input.calibration.length,
      losses: input.losses.length,
      inputOutOfOrderInversions: inputInversions,
      packetsByStatus,
      anomalies: anomalies.length,
      bySeverity,
      byCode,
      actions: actionList.length,
    },
    options,
    calibration: calibrationSummary(model),
    packets: packetResults,
    timeline,
    monotonicity: monotonicityChecks,
    anomalies,
    actions: actionList,
  };
}
