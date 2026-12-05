import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildClockModel } from '../src/calibration.js';
import { absNs } from '../src/time.js';

const OPTIONS = { minCalibrationSamples: 3 };

function linearSamples({ anchorPhc, offsetNs, drift, count = 5, stepNs = 1_000_000_000n }) {
  const samples = [];
  for (let i = 0; i < count; i += 1) {
    const phc = anchorPhc + BigInt(i) * stepNs;
    const ref = phc + offsetNs + BigInt(Math.round(drift * Number(phc - anchorPhc)));
    samples.push({ id: `s${i}`, ref: ref.toString(), phc: phc.toString() });
  }
  return samples;
}

test('linear PHC fit recovers offset and drift within a few ns', () => {
  const anchorPhc = 1_000_000_000_000n;
  const samples = linearSamples({ anchorPhc, offsetNs: 12_345_000n, drift: 2e-6 });
  const model = buildClockModel({ calibration: samples, reloads: [], options: OPTIONS });
  const segment = model.segments[0];
  assert.equal(segment.fit.sampleCount, 5);
  assert.ok(Math.abs(segment.fit.slope - (1 + 2e-6)) < 1e-9);
  assert.ok(segment.fit.residualRmsNs <= 2n);
  for (const sample of samples) {
    const mapped = segment.mapPhc(BigInt(sample.phc));
    assert.ok(mapped - BigInt(sample.ref) >= -2n && mapped - BigInt(sample.ref) <= 2n);
  }
});

test('reload boundaries split the timeline into independently fitted segments', () => {
  const reloadAt = 20_000_000_000n;
  const pre = linearSamples({ anchorPhc: 10_000_000_000n, offsetNs: 50_000_000n, drift: 1e-6, count: 3 });
  const postAnchor = reloadAt - 250_000_000n;
  const post = linearSamples({ anchorPhc: postAnchor, offsetNs: 250_000_000n, drift: -1e-6, count: 3 });
  const calibration = [
    ...pre.map((sample) => ({ ...sample, ref: sample.ref, phc: sample.phc })),
    ...post.map((sample, index) => ({ ...sample, id: `post-${index}` })),
  ];
  // Shift post reference times to the post-reload reference timeline.
  for (const sample of calibration.slice(3)) {
    const phc = BigInt(sample.phc);
    sample.ref = (phc + 250_000_000n + BigInt(Math.round(-1e-6 * Number(phc - postAnchor)))).toString();
  }
  const model = buildClockModel({
    calibration,
    reloads: [{ id: 'r1', atSw: reloadAt }],
    options: OPTIONS,
  });
  assert.equal(model.segments.length, 2);
  assert.equal(model.segmentForRef(reloadAt - 1n).id, 'seg-0');
  assert.equal(model.segmentForRef(reloadAt).id, 'seg-1');
  assert.equal(model.segments[0].fit.sampleCount, 3);
  assert.equal(model.segments[1].fit.sampleCount, 3);
  const postSample = calibration[4];
  const mapped = model.segments[1].mapPhc(BigInt(postSample.phc));
  assert.ok(absNs(mapped - BigInt(postSample.ref)) <= 3n);
});

test('switch<->PHC offset uses median and reports segment shifts', () => {
  const calibration = [
    { id: 'w1', segment: 'seg-0', phc: '1000000000', switchTs: '993000000' },
    { id: 'w2', segment: 'seg-0', phc: '2000000000', switchTs: '1993000000' },
    { id: 'w3', segment: 'seg-0', phc: '3000000000', switchTs: '2993000000' },
    { id: 'w4', segment: 'seg-0', phc: '4000000000', switchTs: '3993000000' },
    { id: 'w5', segment: 'seg-0', phc: '5000000000', switchTs: '4901000000' },
    { id: 'w6', segment: 'seg-1', phc: '9000000000', switchTs: '9200000000' },
    { id: 'w7', segment: 'seg-1', phc: '10000000000', switchTs: '10200000000' },
  ];
  const model = buildClockModel({
    calibration,
    reloads: [{ id: 'r1', atSw: '8000000000' }],
    options: OPTIONS,
  });
  assert.equal(model.switchOffsets.get('seg-0').offsetNs, 7_000_000n);
  assert.equal(model.switchOffsets.get('seg-1').offsetNs, -200_000_000n);
  const shift = model.segmentSwitchShifts();
  assert.equal(shift.maxShiftNs, 207_000_000n);
  assert.equal(shift.pair.fromSegmentId, 'seg-0');
  assert.equal(shift.pair.toSegmentId, 'seg-1');
});

test('mapSwitch converts a switch timestamp through offset and PHC fit', () => {
  const calibration = linearSamples({ anchorPhc: 10_000_000_000n, offsetNs: 50_000_000n, drift: 0, count: 3 });
  calibration.push({ id: 'sw', segment: 'seg-0', phc: calibration[0].phc, switchTs: '9900000000' });
  const model = buildClockModel({ calibration, reloads: [], options: OPTIONS });
  const mapped = model.mapSwitch('seg-0', 9_900_000_000n);
  assert.ok(mapped);
  assert.equal(mapped.scope, 'segment');
  // phc equivalent = 9.9s + median(phc-switch); first sample phc = 10s,
  // and the switch sample pairs phc=10s with switch=9.9s => offset 100ms.
  assert.equal(mapped.offsetNs, 100_000_000n);
  // ref mapping has 50ms offset at anchor phc=10s => ref ~ 10.05s.
  assert.ok(absNs(mapped.trueNs - 10_050_000_000n) <= 2n);
});
