import { ValidationError } from './errors.js';
import { toNs, NS_PER_S } from './time.js';

export const DIRECTION_ALIASES = {
  rx: 'ingress',
  receive: 'ingress',
  recv: 'ingress',
  ingress: 'ingress',
  in: 'ingress',
  inbound: 'ingress',
  'incoming': 'ingress',
  tx: 'egress',
  transmit: 'egress',
  send: 'egress',
  egress: 'egress',
  out: 'egress',
  outbound: 'egress',
  outgoing: 'egress',
};

export const DEFAULT_OPTIONS = {
  toleranceNs: 2_000_000n,
  jumpThresholdNs: 20_000_000n,
  maxIntervalNs: 60n * NS_PER_S,
  orderToleranceNs: 0n,
  minCalibrationSamples: 3,
  switchOffsetToleranceNs: 1_000_000n,
  residualWarnNs: 1_000_000n,
};

function parseNsField(issues, path, value) {
  if (value === undefined || value === null) return undefined;
  try {
    return toNs(value, path);
  } catch (error) {
    issues.push({ path, message: error.message });
    return undefined;
  }
}

function parseInteger(issues, path, value, { min = 0, allowNull = false } = {}) {
  if (value === undefined || value === null) {
    if (allowNull) return undefined;
    issues.push({ path, message: 'required integer is missing' });
    return undefined;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    issues.push({ path, message: `expected safe integer >= ${min}, got ${String(value)}` });
    return undefined;
  }
  return parsed;
}

function normalizeOptions(rawOptions, issues) {
  const options = { ...DEFAULT_OPTIONS };
  if (rawOptions === undefined || rawOptions === null) return options;
  if (typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
    issues.push({ path: 'options', message: 'options must be an object' });
    return options;
  }
  const nsKeys = [
    'toleranceNs',
    'jumpThresholdNs',
    'maxIntervalNs',
    'orderToleranceNs',
    'switchOffsetToleranceNs',
    'residualWarnNs',
  ];
  for (const key of nsKeys) {
    if (rawOptions[key] !== undefined) {
      const parsed = parseNsField(issues, `options.${key}`, rawOptions[key]);
      if (parsed !== undefined) options[key] = parsed;
    }
  }
  if (rawOptions.minCalibrationSamples !== undefined) {
    options.minCalibrationSamples = parseInteger(issues, 'options.minCalibrationSamples', rawOptions.minCalibrationSamples, {
      min: 1,
    }) ?? options.minCalibrationSamples;
  }
  return options;
}

function normalizeQueues(rawQueues, issues) {
  const queues = new Map();
  if (rawQueues === undefined || rawQueues === null) return queues;
  if (!Array.isArray(rawQueues)) {
    issues.push({ path: 'queues', message: 'queues must be an array' });
    return queues;
  }
  rawQueues.forEach((rawQueue, index) => {
    const path = `queues[${index}]`;
    if (!rawQueue || typeof rawQueue !== 'object') {
      issues.push({ path, message: 'queue entry must be an object' });
      return;
    }
    const id = parseInteger(issues, `${path}.id`, rawQueue.id);
    if (id === undefined) return;
    queues.set(id, { id, name: typeof rawQueue.name === 'string' ? rawQueue.name : `queue-${id}` });
  });
  return queues;
}

function normalizeReloads(rawReloads, issues) {
  if (rawReloads === undefined || rawReloads === null) return [];
  if (!Array.isArray(rawReloads)) {
    issues.push({ path: 'reloads', message: 'reloads must be an array' });
    return [];
  }
  return rawReloads.map((rawReload, index) => {
    const path = `reloads[${index}]`;
    if (!rawReload || typeof rawReload !== 'object') {
      issues.push({ path, message: 'reload entry must be an object' });
      return null;
    }
    const atSw = parseNsField(issues, `${path}.atSw`, rawReload.atSw ?? rawReload.atSwNs ?? rawReload.time);
    if (atSw === undefined) return null;
    return {
      id: typeof rawReload.id === 'string' && rawReload.id ? rawReload.id : `reload-${index + 1}`,
      atSw,
      atPhc: parseNsField(issues, `${path}.atPhc`, rawReload.atPhc ?? rawReload.phc),
      phcJumpNs: parseNsField(issues, `${path}.phcJumpNs`, rawReload.phcJumpNs ?? rawReload.jumpNs),
      type: typeof rawReload.type === 'string' ? rawReload.type : 'driver-reload',
      fromSource: typeof rawReload.fromSource === 'string' ? rawReload.fromSource : null,
      toSource: typeof rawReload.toSource === 'string' ? rawReload.toSource : null,
    };
  }).filter(Boolean);
}

function normalizeCalibration(rawSamples, issues) {
  if (rawSamples === undefined || rawSamples === null) return [];
  if (!Array.isArray(rawSamples)) {
    issues.push({ path: 'calibration', message: 'calibration must be an array' });
    return [];
  }
  return rawSamples.map((rawSample, index) => {
    const path = `calibration[${index}]`;
    if (!rawSample || typeof rawSample !== 'object') {
      issues.push({ path, message: 'calibration sample must be an object' });
      return null;
    }
    const ref = parseNsField(issues, `${path}.ref`, rawSample.ref ?? rawSample.refNs ?? rawSample.reference ?? rawSample.trueNs);
    const phc = parseNsField(issues, `${path}.phc`, rawSample.phc ?? rawSample.phcNs ?? rawSample.phcTime);
    const switchTs = parseNsField(issues, `${path}.switchTs`, rawSample.switchTs ?? rawSample.switch ?? rawSample.switchTimestamp);
    if (phc === undefined) {
      issues.push({ path: `${path}.phc`, message: 'calibration sample requires a PHC timestamp' });
      return null;
    }
    if (ref === undefined && switchTs === undefined) {
      issues.push({ path, message: 'calibration sample needs either {ref, phc} or {switchTs, phc}' });
      return null;
    }
    return {
      id: typeof rawSample.id === 'string' && rawSample.id ? rawSample.id : `cal-${index + 1}`,
      ref,
      phc,
      switchTs,
      segment: typeof rawSample.segment === 'string' ? rawSample.segment : undefined,
      uncertaintyNs: parseNsField(issues, `${path}.uncertaintyNs`, rawSample.uncertaintyNs),
    };
  }).filter(Boolean);
}

function normalizeLosses(rawLosses, issues) {
  if (rawLosses === undefined || rawLosses === null) return [];
  if (!Array.isArray(rawLosses)) {
    issues.push({ path: 'losses', message: 'losses must be an array' });
    return [];
  }
  return rawLosses.map((rawLoss, index) => {
    const path = `losses[${index}]`;
    if (!rawLoss || typeof rawLoss !== 'object') {
      issues.push({ path, message: 'loss entry must be an object' });
      return null;
    }
    const packetId = rawLoss.packetId ?? rawLoss.packet_id;
    const seq = parseInteger(issues, `${path}.seq`, rawLoss.seq ?? rawLoss.sequence, { min: 0, allowNull: true });
    if ((packetId === undefined || packetId === null || packetId === '') && seq === undefined) {
      issues.push({ path, message: 'loss entry requires packetId or seq' });
      return null;
    }
    return {
      id: typeof rawLoss.id === 'string' && rawLoss.id ? rawLoss.id : `loss-${index + 1}`,
      packetId: packetId === undefined || packetId === null ? undefined : String(packetId),
      seq,
      queue: parseInteger(issues, `${path}.queue`, rawLoss.queue ?? rawLoss.q, { min: 0, allowNull: true }) ?? 0,
      atSw: parseNsField(issues, `${path}.atSw`, rawLoss.atSw ?? rawLoss.atSwNs ?? rawLoss.time),
      reason: typeof rawLoss.reason === 'string' ? rawLoss.reason : null,
    };
  }).filter(Boolean);
}

function normalizeEvent(rawEvent, index, issues) {
  const path = `events[${index}]`;
  if (!rawEvent || typeof rawEvent !== 'object' || Array.isArray(rawEvent)) {
    issues.push({ path, message: 'event must be an object' });
    return null;
  }
  const rawPacketId = rawEvent.packetId ?? rawEvent.packet_id ?? rawEvent.correlationId;
  if (rawPacketId === undefined || rawPacketId === null || String(rawPacketId) === '') {
    issues.push({ path: `${path}.packetId`, message: 'event requires packetId for ingress/egress correlation' });
    return null;
  }

  const rawDirection = rawEvent.direction ?? rawEvent.dir ?? rawEvent.stage ?? rawEvent.kind;
  const direction = DIRECTION_ALIASES[String(rawDirection ?? '').toLowerCase()];
  if (!direction) {
    issues.push({ path: `${path}.direction`, message: `unknown direction ${String(rawDirection)} (use ingress/egress or rx/tx)` });
    return null;
  }

  const queue = parseInteger(issues, `${path}.queue`, rawEvent.queue ?? rawEvent.q, { min: 0, allowNull: true }) ?? 0;
  const seq = parseInteger(issues, `${path}.seq`, rawEvent.seq ?? rawEvent.sequence, { min: 0, allowNull: true });

  const sw = parseNsField(issues, `${path}.sw`, rawEvent.sw ?? rawEvent.swTs ?? rawEvent.software ?? rawEvent.softwareTs);
  const hwPrimary = parseNsField(issues, `${path}.hw`, rawEvent.hw ?? rawEvent.hwTs ?? rawEvent.hardware ?? rawEvent.rawHw ?? rawEvent.rawHardware);
  const phcAlias = parseNsField(issues, `${path}.phc`, rawEvent.phc ?? rawEvent.phcTs);
  let hw = hwPrimary;
  if (hw === undefined && phcAlias !== undefined) hw = phcAlias;
  if (hwPrimary !== undefined && phcAlias !== undefined && hwPrimary !== phcAlias) {
    issues.push({ path, message: 'hw and phc are aliases for the NIC PHC timestamp but differ' });
  }
  const switchTs = parseNsField(
    issues,
    `${path}.switchTs`,
    rawEvent.switchTs ?? rawEvent.switch ?? rawEvent.switchTimestamp ?? rawEvent.switchHw,
  );

  if (sw === undefined && hw === undefined && switchTs === undefined) {
    issues.push({ path, message: 'event requires at least one of sw, hw/phc or switchTs timestamps' });
    return null;
  }

  return {
    id: rawEvent.id !== undefined && rawEvent.id !== null ? String(rawEvent.id) : `evt-${index}`,
    idProvided: rawEvent.id !== undefined && rawEvent.id !== null,
    packetId: String(rawPacketId),
    seq,
    queue,
    direction,
    sw,
    hw,
    switchTs,
    length: parseInteger(issues, `${path}.length`, rawEvent.length ?? rawEvent.packetLength, { min: 0, allowNull: true }),
    dropped: rawEvent.dropped === true || rawEvent.lost === true,
    lossReason: typeof rawEvent.lossReason === 'string' ? rawEvent.lossReason : null,
    rawIndex: index,
  };
}

function expandPackets(rawPackets, issues, startIndex) {
  const events = [];
  let index = startIndex;
  rawPackets.forEach((rawPacket, packetIndex) => {
    const path = `packets[${packetIndex}]`;
    if (!rawPacket || typeof rawPacket !== 'object') {
      issues.push({ path, message: 'packet must be an object' });
      return;
    }
    const packetId = rawPacket.packetId ?? rawPacket.id ?? rawPacket.packet_id;
    if (packetId === undefined || packetId === null || String(packetId) === '') {
      issues.push({ path: `${path}.packetId`, message: 'packet requires packetId' });
      return;
    }
    const seq = rawPacket.seq ?? rawPacket.sequence;
    const queue = rawPacket.queue ?? rawPacket.q ?? 0;
    for (const direction of ['ingress', 'egress']) {
      const bundle = rawPacket[direction];
      if (bundle === undefined || bundle === null) continue;
      const event = normalizeEvent(
        {
          ...(typeof bundle === 'object' ? bundle : { [direction]: bundle }),
          packetId,
          seq,
          queue,
          direction,
          id: typeof bundle === 'object' && bundle.id ? bundle.id : `${String(packetId)}-${direction}`,
          dropped: rawPacket.dropped,
          lossReason: rawPacket.lossReason,
        },
        index,
        issues,
      );
      if (event) {
        event.rawIndex = index;
        events.push(event);
      }
      index += 1;
    }
  });
  return { events, nextIndex: index };
}

export function normalizeInput(rawInput) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new ValidationError('输入必须是一个 JSON 对象', [
      { path: '$', message: 'expected an object with events/calibration/reloads' },
    ]);
  }
  const issues = [];
  const options = normalizeOptions(rawInput.options, issues);
  const queues = normalizeQueues(rawInput.queues, issues);
  const reloads = normalizeReloads(rawInput.reloads, issues);
  const calibration = normalizeCalibration(rawInput.calibration, issues);
  const losses = normalizeLosses(rawInput.losses, issues);

  const events = [];
  if (Array.isArray(rawInput.events)) {
    rawInput.events.forEach((rawEvent, index) => {
      const event = normalizeEvent(rawEvent, index, issues);
      if (event) events.push(event);
    });
  }
  if (Array.isArray(rawInput.packets)) {
    const expanded = expandPackets(rawInput.packets, issues, events.length);
    events.push(...expanded.events);
  }
  if (!Array.isArray(rawInput.events) && !Array.isArray(rawInput.packets)) {
    issues.push({ path: 'events', message: 'input requires an "events" array (or a "packets" array)' });
  }

  if (issues.length > 0) {
    throw new ValidationError(`输入校验失败：${issues.length} 个问题`, issues);
  }
  return { options, queues, reloads, calibration, losses, events };
}
