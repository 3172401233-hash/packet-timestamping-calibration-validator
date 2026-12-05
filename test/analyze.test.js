import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeCapture } from '../src/analyze.js';
import { serializeResult } from '../src/report.js';
import { ValidationError } from '../src/errors.js';
import { absNs } from '../src/time.js';
import { buildSampleCapture } from '../examples/build-sample.mjs';

const sample = buildSampleCapture();
const result = analyzeCapture(sample);
const packetsById = new Map(result.packets.map((packet) => [packet.packetId, packet]));
const anomaliesByCode = (code) => result.anomalies.filter((anomaly) => anomaly.code === code);
const hasCode = (code, predicate) => result.anomalies.some((anomaly) => anomaly.code === code && (!predicate || predicate(anomaly)));

test('fixture input shape and summary counts are stable', () => {
  assert.equal(sample.events.length, 48);
  assert.equal(result.summary.packets, 24);
  assert.equal(result.summary.events, 48);
  assert.equal(result.summary.reloads, 1);
  assert.equal(result.summary.calibrationSamples, 14);
  assert.deepEqual(result.summary.packetsByStatus, { ok: 21, anomaly: 2, lost: 1, incomplete: 0 });
  assert.equal(result.summary.bySeverity.error, 3);
  assert.equal(result.summary.bySeverity.warn, 9);
  assert.equal(result.summary.bySeverity.info, 3);
  assert.equal(result.ok, false);
});

test('normal packets recover their synthetic dwell times through calibration', () => {
  const expected = {
    'p-01-normal': 120_000n,
    'p-02-normal': 240_000n,
    'p-03-normal': 90_000n,
    'p-04-normal': 510_000n,
    'p-05-normal': 150_000n,
    'p-06-normal': 300_000n,
    'p-07-normal': 70_000n,
    'p-08-normal': 420_000n,
    'p-12-normal': 130_000n,
    'p-13-normal': 260_000n,
    'p-14-normal': 110_000n,
    'p-15-normal': 380_000n,
    'p-16-normal': 95_000n,
    'p-17-normal': 200_000n,
    'p-18-normal': 470_000n,
    'p-19-normal': 160_000n,
    'p-21-dup-a': 150_000n,
    'p-22-dup-b': 150_000n,
    'p-23-inv-a': 1_000_000n,
    'p-24-inv-b': 600_000n,
  };
  for (const [packetId, dwell] of Object.entries(expected)) {
    const packet = packetsById.get(packetId);
    assert.ok(packet, `missing packet ${packetId}`);
    assert.equal(packet.intervals.trueSource, 'hw-calibrated', `${packetId} source`);
    const error = packet.intervals.trueNs - dwell;
    assert.ok(error >= -2_000n && error <= 2_000n, `${packetId} interval ${packet.intervals.trueNs} vs ${dwell}`);
  }
});

test('reload-crossing packet has negative raw HW interval but positive calibrated interval', () => {
  const packet = packetsById.get('p-11-cross-reload');
  assert.ok(packet);
  assert.ok(packet.intervals.hwNs < 0n, `raw hw interval should be negative: ${packet.intervals.hwNs}`);
  assert.equal(packet.ingress.segmentId, 'seg-0');
  assert.equal(packet.egress.segmentId, 'seg-1');
  assert.ok(absNs(packet.intervals.trueNs - 20_000_000n) <= 5_000n);
  assert.ok(packet.anomalyCodes.includes('raw-monotonicity-break'));
  assert.ok(packet.anomalyCodes.includes('timestamp-domain-disagreement'));
  assert.ok(!packet.anomalyCodes.includes('negative-interval'));
  const finding = anomaliesByCode('raw-monotonicity-break')[0];
  assert.equal(finding.packetId, 'p-11-cross-reload');
  assert.ok(finding.details.rawHwIntervalNs < 0n);
  assert.ok(finding.details.trueIntervalNs > 0n);
});

test('corrupted egress timestamp produces negative interval and a single clock-jump', () => {
  const packet = packetsById.get('p-20-bad-jump');
  assert.ok(packet.intervals.trueNs < 0n);
  assert.ok(packet.anomalyCodes.includes('negative-interval'));
  assert.ok(packet.anomalyCodes.includes('clock-jump'));

  const negative = anomaliesByCode('negative-interval')[0];
  assert.equal(negative.packetId, 'p-20-bad-jump');
  assert.ok(negative.details.trueIntervalNs < 0n);

  const jumps = anomaliesByCode('clock-jump');
  assert.equal(jumps.length, 1);
  assert.equal(jumps[0].packetId, 'p-20-bad-jump');
  assert.ok(absNs(jumps[0].details.deviationNs) > 20_000_000n);
  assert.equal(jumps[0].severity, 'error');
});

test('duplicate true timestamps are grouped across distinct packets', () => {
  const groups = anomaliesByCode('duplicate-timestamp');
  assert.equal(groups.length, 2);
  const pairedIds = groups.map((group) => group.details.entries.map((entry) => entry.packetId).sort().join(','));
  assert.ok(pairedIds.includes('p-21-dup-a,p-22-dup-b'));
  for (const group of groups) {
    assert.equal(group.details.entries.length, 2);
    assert.equal(group.severity, 'warn');
  }
});

test('per-queue egress sequence inversion is detected with backward amount', () => {
  const inversions = anomaliesByCode('timeline-inversion');
  assert.equal(inversions.length, 1);
  const inversion = inversions[0];
  assert.equal(inversion.queue, 2);
  assert.equal(inversion.direction, 'egress');
  assert.equal(inversion.packetId, 'p-24-inv-b');
  assert.ok(absNs(inversion.details.backwardNs - 200_000n) <= 2_000n);
  assert.equal(inversion.details.previous.packetId, 'p-23-inv-a');
  assert.equal(inversion.severity, 'error');
  assert.ok(packetsById.get('p-24-inv-b').anomalyCodes.includes('timeline-inversion'));
});

test('loss records join to packets and orphan losses are reported once', () => {
  const lost = packetsById.get('p-10-lost');
  assert.equal(lost.status, 'lost');
  assert.deepEqual(lost.lossIds, ['loss-queue-overflow']);
  const lossFinding = anomaliesByCode('packet-loss')[0];
  assert.equal(lossFinding.packetId, 'p-10-lost');
  assert.deepEqual(lossFinding.details.lossIds, ['loss-queue-overflow']);
  assert.equal(lossFinding.details.queue, 1);

  const orphan = anomaliesByCode('orphan-loss');
  assert.equal(orphan.length, 1);
  assert.equal(orphan[0].details.lossId, 'loss-orphan');
});

test('duplicate SO_TIMESTAMPING records on one direction are flagged', () => {
  const duplicates = anomaliesByCode('duplicate-event');
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].packetId, 'p-09-dup-record');
  assert.equal(duplicates[0].details.count, 2);
  assert.deepEqual(duplicates[0].details.eventIds, ['p-09-dup-record-in', 'p-09-dup-record-in-dup']);
});

test('shuffled input order is reported but does not change intervals', () => {
  const disorder = anomaliesByCode('input-out-of-order');
  assert.equal(disorder.length, 1);
  assert.ok(disorder[0].details.inversionCount > 0);

  const reversedInput = { ...sample, events: [...sample.events].reverse() };
  const reversedResult = analyzeCapture(reversedInput);
  const reversedById = new Map(reversedResult.packets.map((packet) => [packet.packetId, packet]));
  for (const packet of result.packets) {
    const other = reversedById.get(packet.packetId);
    assert.equal(other.intervals.trueNs, packet.intervals.trueNs, `${packet.packetId} interval invariant`);
    assert.equal(other.status, packet.status);
  }
  assert.deepEqual(
    reversedResult.summary.byCode,
    result.summary.byCode,
  );
});

test('reload and switch offset shift drive calibration actions', () => {
  assert.ok(hasCode('clock-source-switch', (a) => a.relatedReloadId === 'reload-drv-1'));
  const shift = anomaliesByCode('switch-offset-shift')[0];
  assert.ok(shift.details.shiftNs > 199_000_000n);
  assert.equal(shift.details.fromSegmentId, 'seg-0');
  assert.equal(shift.details.toSegmentId, 'seg-1');

  const codes = new Set(result.actions.map((action) => action.code));
  for (const expected of [
    'recalibrate-clock-after-reload',
    'recalibrate-switch-offset',
    'reanchor-clock-segment',
    'inspect-duplicate-timestamps',
    'check-queue-loss',
    'inspect-timeline-order',
    'reconcile-loss-records',
  ]) {
    assert.ok(codes.has(expected), `missing action ${expected}`);
  }
  const reloadAction = result.actions.find((action) => action.code === 'recalibrate-clock-after-reload');
  assert.equal(reloadAction.target, 'segment:seg-1');
});

test('calibration summary exposes fitted drift and segment offsets', () => {
  const [seg0, seg1] = result.calibration.segments;
  assert.equal(seg0.id, 'seg-0');
  assert.equal(seg1.id, 'seg-1');
  assert.ok(Math.abs(seg0.driftPpm - 2) < 0.01);
  assert.ok(Math.abs(seg1.driftPpm + 1.5) < 0.01);
  assert.ok(seg0.residualRmsNs <= 2n);
  assert.ok(seg1.residualRmsNs <= 2n);
  assert.ok(result.calibration.switchOffsetMaxShiftNs > 199_000_000n);
});

test('serialization is JSON-safe with nanosecond strings and deterministic', () => {
  const json = serializeResult(result);
  const parsed = JSON.parse(json);
  assert.equal(parsed.anomalies.length, 15);
  const p01 = parsed.packets.find((packet) => packet.packetId === 'p-01-normal');
  assert.equal(typeof p01.intervals.trueNs, 'string');
  assert.equal(BigInt(p01.intervals.trueNs), 120_000n);
  assert.equal(serializeResult(analyzeCapture(buildSampleCapture())), json);
});

test('minimal sw-only events pair regardless of array order', () => {
  const mini = {
    events: [
      { id: 'eg-1', packetId: 'p1', seq: 1, queue: 0, direction: 'egress', sw: '2000000000' },
      { id: 'in-1', packetId: 'p1', seq: 1, queue: 0, direction: 'ingress', sw: '1000000000' },
    ],
  };
  const miniResult = analyzeCapture(mini);
  const packet = miniResult.packets[0];
  assert.equal(packet.intervals.trueNs, 1_000_000_000n);
  assert.equal(packet.intervals.trueSource, 'sw');
  assert.equal(miniResult.summary.bySeverity.error, 0);
});

test('packet-bundle input shape is expanded into ingress/egress events', () => {
  const bundled = analyzeCapture({
    calibration: [
      { id: 'c1', ref: '1000', phc: '900' },
      { id: 'c2', ref: '2500', phc: '2400' },
      { id: 'c3', ref: '4000', phc: '3900' },
    ],
    packets: [
      {
        packetId: 'bp-1',
        seq: 1,
        queue: 0,
        ingress: { sw: '1000', hw: '900' },
        egress: { sw: '2500', hw: '2400' },
      },
    ],
  });
  const packet = bundled.packets[0];
  assert.equal(packet.packetId, 'bp-1');
  assert.equal(packet.intervals.swNs, 1500n);
  assert.equal(packet.intervals.hwNs, 1500n);
  assert.equal(packet.intervals.trueNs, 1500n);
  assert.equal(packet.intervals.trueSource, 'hw-calibrated');
});

test('malformed input throws ValidationError with field issues', () => {
  assert.throws(() => analyzeCapture(null), ValidationError);
  assert.throws(() => analyzeCapture({}), ValidationError);
  assert.throws(
    () => analyzeCapture({ events: [{ packetId: 'x' }] }),
    (error) => error instanceof ValidationError && error.issues.some((issue) => issue.path.includes('direction')),
  );
  assert.throws(
    () => analyzeCapture({ events: [{ packetId: 'x', direction: 'sideways', sw: '1' }] }),
    ValidationError,
  );
});

test('unknown queue and missing calibration degrade gracefully', () => {
  const sparse = analyzeCapture({
    events: [
      { packetId: 'q1', queue: 7, direction: 'ingress', hw: '1000000000' },
      { packetId: 'q1', queue: 7, direction: 'egress', hw: '1000100000' },
    ],
  });
  const packet = sparse.packets[0];
  assert.equal(packet.intervals.trueNs, null);
  assert.equal(packet.ingress.primarySource, null);
  assert.ok(sparse.anomalies.some((anomaly) => anomaly.code === 'calibration-missing'));
  assert.ok(sparse.actions.some((action) => action.code === 'collect-calibration-samples'));
});
