import { bigIntReplacer, formatDuration, toIso } from './time.js';

const STATUS_LABEL = {
  ok: 'OK',
  anomaly: 'ANOMALY',
  lost: 'LOST',
  incomplete: 'INCOMPLETE',
};

const SEVERITY_LABEL = { error: 'ERROR', warn: 'WARN ', info: 'INFO ' };
const PRIORITY_LABEL = { high: 'HIGH  ', medium: 'MED   ', low: 'LOW   ' };

function padEnd(value, width) {
  return String(value ?? '').padEnd(width);
}

function formatDetailValue(key, value) {
  if (typeof value === 'bigint') {
    if (key.endsWith('Ns') || key === 'atSw' || key === 'atPhc') {
      return `${value} ns (${formatDuration(value)})`;
    }
    return value.toString();
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return JSON.stringify(value, bigIntReplacer);
  }
  if (value && typeof value === 'object') {
    return JSON.stringify(value, bigIntReplacer);
  }
  if (value === null || value === undefined) return '∅';
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.round(value * 1000) / 1000);
  return String(value);
}

function formatDetails(details, indent = '      ') {
  if (!details || typeof details !== 'object') return '';
  const lines = [];
  for (const [key, value] of Object.entries(details)) {
    if (value === null || value === undefined) continue;
    lines.push(`${indent}${padEnd(key, 22)} = ${formatDetailValue(key, value)}`);
  }
  return lines.join('\n');
}

export function serializeResult(result) {
  return JSON.stringify(result, bigIntReplacer, 2);
}

export function formatReport(result) {
  const lines = [];
  const rule = '='.repeat(78);
  const thin = '-'.repeat(78);

  lines.push(rule);
  lines.push(' SO_TIMESTAMPING 事件离线校验报告');
  lines.push(rule);

  const summary = result.summary;
  lines.push(
    ` 事件 ${summary.events} | 包 ${summary.packets} | 队列 ${summary.queues} | 重载 ${summary.reloads} | ` +
      `校准样本 ${summary.calibrationSamples} | 丢包记录 ${summary.losses}`,
  );
  lines.push(
    ` 包状态: OK ${summary.packetsByStatus.ok} / 异常 ${summary.packetsByStatus.anomaly} / ` +
      `丢失 ${summary.packetsByStatus.lost} / 不完整 ${summary.packetsByStatus.incomplete}`,
  );
  lines.push(
    ` 异常: ${summary.anomalies}（ERROR ${summary.bySeverity.error} / WARN ${summary.bySeverity.warn} / INFO ${summary.bySeverity.info}）` +
      ` | 校准动作 ${summary.actions} 项 | 总体结论: ${result.ok ? 'PASS（无 error）' : 'FAIL（存在 error）'}`,
  );

  lines.push('');
  lines.push(thin);
  lines.push('[1] 时钟分段与校准');
  lines.push(thin);
  for (const segment of result.calibration.segments) {
    const rangeStart = segment.startRefNs === null ? '-∞' : `${segment.startRefNs} (${toIso(segment.startRefNs)})`;
    const rangeEnd = segment.endRefNs === null ? '+∞' : `${segment.endRefNs} (${toIso(segment.endRefNs)})`;
    lines.push(
      `  ${padEnd(segment.id, 7)} 样本 ${padEnd(String(segment.sampleCount), 2)} 区间 [${rangeStart}, ${rangeEnd})` +
        (segment.reloadId ? ` 重载边界=${segment.reloadId}` : ''),
    );
    if (segment.slope === null) {
      lines.push('    拟合: 无 ref/phc 样本，硬件时间戳不可映射');
    } else {
      lines.push(
        `    拟合 slope=${segment.slope.toFixed(9)}（漂移 ${segment.driftPpm.toFixed(3)} ppm）` +
          ` 残差 RMS=${formatDuration(segment.residualRmsNs)} max=${formatDuration(segment.residualMaxNs)}` +
          ` 样本充足=${segment.enoughSamples ? 'yes' : 'no'}`,
      );
    }
  }
  if (result.calibration.switchOffsets.length > 0) {
    lines.push('  交换机 ↔ PHC 偏移（phc - switchTs，中位数）:');
    for (const offset of result.calibration.switchOffsets) {
      lines.push(
        `    ${padEnd(offset.segmentId ?? offset.key, 14)} offset=${formatDuration(offset.offsetPhcMinusSwitchNs)}` +
          ` 样本=${offset.sampleCount} 最大偏差=${formatDuration(offset.maxDeviationNs)}` +
          ` 漂移=${offset.driftNsPerSecond.toFixed(1)} ns/s`,
      );
    }
    if (result.calibration.switchOffsetMaxShiftNs > 0n) {
      lines.push(
        `  段间最大偏移变化: ${formatDuration(result.calibration.switchOffsetMaxShiftNs)}` +
          `（${result.calibration.switchOffsetShiftPair.fromSegmentId} → ${result.calibration.switchOffsetShiftPair.toSegmentId}）`,
      );
    }
  } else {
    lines.push('  交换机 ↔ PHC: 无 {switchTs, phc} 校准样本，交换机时间戳仅能输出原始区间');
  }

  lines.push('');
  lines.push(thin);
  lines.push('[2] 包真实时间区间');
  lines.push(thin);
  const orderedPackets = [...result.packets].sort((a, b) => {
    if (a.seq === null && b.seq === null) return a.packetId.localeCompare(b.packetId);
    if (a.seq === null) return 1;
    if (b.seq === null) return -1;
    return a.seq - b.seq || a.packetId.localeCompare(b.packetId);
  });
  for (const packet of orderedPackets) {
    const intervalText = packet.intervals.trueNs === null ? 'n/a' : formatDuration(packet.intervals.trueNs);
    const source = packet.intervals.trueSource ?? '-';
    const rawHw = packet.intervals.hwNs === null ? '-' : formatDuration(packet.intervals.hwNs);
    const rawSw = packet.intervals.swNs === null ? '-' : formatDuration(packet.intervals.swNs);
    const rawSwitch = packet.intervals.switchNs === null ? '-' : formatDuration(packet.intervals.switchNs);
    const codes = packet.anomalyCodes.length ? packet.anomalyCodes.join(',') : '—';
    lines.push(
      `  ${padEnd(packet.packetId, 22)} seq=${padEnd(String(packet.seq ?? '?'), 3)} q=${padEnd(String(packet.queue), 2)}` +
        ` ${padEnd(STATUS_LABEL[packet.status], 10)} 真实区间=${padEnd(intervalText, 14)}[${padEnd(source, 17)}]`,
    );
    lines.push(`    原始区间 sw=${rawSw} | hw(PHC)=${rawHw} | switch=${rawSwitch}`);
    lines.push(`    异常代码: ${codes}`);
  }

  lines.push('');
  lines.push(thin);
  lines.push(`[3] 异常包与事件（${result.anomalies.length}）`);
  lines.push(thin);
  if (result.anomalies.length === 0) {
    lines.push('  未发现异常。');
  }
  for (const anomaly of result.anomalies) {
    const target = [
      anomaly.packetId ? `packet=${anomaly.packetId}` : null,
      anomaly.queue !== undefined && anomaly.queue !== null ? `q=${anomaly.queue}` : null,
      anomaly.direction ? anomaly.direction : null,
    ].filter(Boolean).join(' ');
    lines.push(
      `  [${SEVERITY_LABEL[anomaly.severity] ?? anomaly.severity}] ${padEnd(anomaly.code, 28)} ${target}`,
    );
    lines.push(`      ${anomaly.message}`);
    const details = formatDetails(anomaly.details);
    if (details) lines.push(details);
  }

  lines.push('');
  lines.push(thin);
  lines.push(`[4] 校准与处置动作（${result.actions.length}）`);
  lines.push(thin);
  if (result.actions.length === 0) {
    lines.push('  无需校准动作。');
  }
  result.actions.forEach((action, index) => {
    lines.push(
      `  ${String(index + 1).padStart(2)}. [${PRIORITY_LABEL[action.priority] ?? action.priority}] ${action.code}`,
    );
    lines.push(`      目标: ${action.target}`);
    lines.push(`      ${action.title}`);
    lines.push(`      ${action.detail}`);
  });

  lines.push('');
  lines.push(rule);
  lines.push(' 说明: 本报告由离线事件校验生成，不抓取真实报文、不访问 socket 或网卡。');
  lines.push(rule);
  return lines.join('\n');
}
