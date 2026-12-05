import { writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * Deterministic synthetic SO_TIMESTAMPING capture used by the CLI demo,
 * the JSON fixture and the node:test suite. It never touches a real socket
 * or NIC: every timestamp is computed from a documented clock model.
 */

export const T0 = 1_765_000_000_000_000_000n;
const RELOAD_AT_SEC = 10;
export const RELOAD_AT = T0 + BigInt(RELOAD_AT_SEC * 1_000_000_000);

// Segment seg-0 (before driver reload):
//   ref = PHC + 50 ms + 2 ppm * (PHC - P_A0), with P_A0 = T0 - 50 ms.
const OFFSET_A_NS = 50_000_000n;
const DRIFT_A = 2e-6;
const PHC_ANCHOR_A = T0 - OFFSET_A_NS;

// Segment seg-1 (after reload time-source switch):
//   ref = PHC + 250 ms - 1.5 ppm * (PHC - P_B0), with P_B0 = RELOAD - 250 ms.
const OFFSET_B_NS = 250_000_000n;
const DRIFT_B = -1.5e-6;
const PHC_ANCHOR_B = RELOAD_AT - OFFSET_B_NS;

// Switch hardware clock keeps its own domain with a fixed offset to ref:
//   switchTs = ref - 62.345 ms.
const SWITCH_REF_OFFSET_NS = 62_345_000n;

const SW_RX_DELAY_NS = 30_000n; // software RX stamp is ~30 µs after wire HW
const SW_TX_LEAD_NS = 25_000n; // software TX stamp is ~25 µs before wire HW

const nsString = (value) => value.toString();
const atSeconds = (seconds) => T0 + BigInt(Math.round(seconds * 1_000_000_000));

function phcFromRefSegmentA(refNs) {
  const delta = Number(refNs - T0) / (1 + DRIFT_A);
  return PHC_ANCHOR_A + BigInt(Math.round(delta));
}

function phcFromRefSegmentB(refNs) {
  const delta = Number(refNs - RELOAD_AT) / (1 + DRIFT_B);
  return PHC_ANCHOR_B + BigInt(Math.round(delta));
}

function phcFromRef(segmentId, refNs) {
  return segmentId === 'seg-0' ? phcFromRefSegmentA(refNs) : phcFromRefSegmentB(refNs);
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function shuffled(values, seed = 20261206) {
  const result = [...values];
  const random = mulberry32(seed);
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function makeEvent(spec) {
  const { id, packetId, seq, queue, direction, refNs, segmentId, hwShiftNs = 0n } = spec;
  const hwNs = phcFromRef(segmentId, refNs) + hwShiftNs;
  const swNs = direction === 'ingress' ? refNs + SW_RX_DELAY_NS : refNs - SW_TX_LEAD_NS;
  const switchNs = refNs - SWITCH_REF_OFFSET_NS;
  return {
    id,
    packetId,
    seq,
    queue,
    direction,
    sw: nsString(swNs),
    hw: nsString(hwNs),
    switchTs: nsString(switchNs),
    length: 64 + ((seq * 37 + queue * 13) % 1400),
  };
}

const packetSpecs = [
  { id: 'p-01-normal', seq: 1, queue: 0, inSec: 0.2, dwellNs: 120_000n },
  { id: 'p-02-normal', seq: 2, queue: 0, inSec: 0.5, dwellNs: 240_000n },
  { id: 'p-03-normal', seq: 3, queue: 1, inSec: 1.1, dwellNs: 90_000n },
  { id: 'p-04-normal', seq: 4, queue: 0, inSec: 2.0, dwellNs: 510_000n },
  { id: 'p-05-normal', seq: 5, queue: 1, inSec: 3.2, dwellNs: 150_000n },
  { id: 'p-06-normal', seq: 6, queue: 0, inSec: 4.4, dwellNs: 300_000n },
  { id: 'p-07-normal', seq: 7, queue: 0, inSec: 6.0, dwellNs: 70_000n },
  { id: 'p-08-normal', seq: 8, queue: 1, inSec: 8.2, dwellNs: 420_000n },
  { id: 'p-09-dup-record', seq: 9, queue: 0, inSec: 9.1, dwellNs: 180_000n, extraDuplicateIngress: true },
  { id: 'p-10-lost', seq: 10, queue: 1, inSec: 9.6, ingressOnly: true },
  { id: 'p-11-cross-reload', seq: 11, queue: 1, inSec: 9.99, dwellNs: 20_000_000n },
  { id: 'p-12-normal', seq: 12, queue: 0, inSec: 10.8, dwellNs: 130_000n },
  { id: 'p-13-normal', seq: 13, queue: 1, inSec: 11.2, dwellNs: 260_000n },
  { id: 'p-14-normal', seq: 14, queue: 0, inSec: 12.0, dwellNs: 110_000n },
  { id: 'p-15-normal', seq: 15, queue: 0, inSec: 12.8, dwellNs: 380_000n },
  { id: 'p-16-normal', seq: 16, queue: 1, inSec: 13.5, dwellNs: 95_000n },
  { id: 'p-17-normal', seq: 17, queue: 0, inSec: 14.2, dwellNs: 200_000n },
  { id: 'p-18-normal', seq: 18, queue: 0, inSec: 15.0, dwellNs: 470_000n },
  { id: 'p-19-normal', seq: 19, queue: 1, inSec: 15.8, dwellNs: 160_000n },
  { id: 'p-20-bad-jump', seq: 20, queue: 1, inSec: 16.5, dwellNs: 200_000n, egressHwShiftNs: -35_000_000n },
  { id: 'p-21-dup-a', seq: 21, queue: 0, inSec: 18.0, dwellNs: 150_000n },
  { id: 'p-22-dup-b', seq: 22, queue: 0, inSec: 18.0, dwellNs: 150_000n },
  { id: 'p-23-inv-a', seq: 23, queue: 2, inSec: 20.0, outSec: 20.001 },
  { id: 'p-24-inv-b', seq: 24, queue: 2, inSec: 20.0002, outSec: 20.0008 },
];

export function buildSampleCapture() {
  const events = [];

  for (const spec of packetSpecs) {
    const ingressRef = atSeconds(spec.inSec);
    const egressRef = spec.outSec !== undefined
      ? atSeconds(spec.outSec)
      : ingressRef + (spec.dwellNs ?? 0n);
    const ingressSegment = ingressRef < RELOAD_AT ? 'seg-0' : 'seg-1';
    const egressSegment = egressRef < RELOAD_AT ? 'seg-0' : 'seg-1';

    events.push(
      makeEvent({
        id: `${spec.id}-in`,
        packetId: spec.id,
        seq: spec.seq,
        queue: spec.queue,
        direction: 'ingress',
        refNs: ingressRef,
        segmentId: ingressSegment,
      }),
    );

    if (!spec.ingressOnly) {
      events.push(
        makeEvent({
          id: `${spec.id}-eg`,
          packetId: spec.id,
          seq: spec.seq,
          queue: spec.queue,
          direction: 'egress',
          refNs: egressRef,
          segmentId: egressSegment,
          hwShiftNs: spec.egressHwShiftNs ?? 0n,
        }),
      );
    }

    if (spec.extraDuplicateIngress) {
      events.push(
        makeEvent({
          id: `${spec.id}-in-dup`,
          packetId: spec.id,
          seq: spec.seq,
          queue: spec.queue,
          direction: 'ingress',
          refNs: ingressRef,
          segmentId: ingressSegment,
        }),
      );
    }
  }

  const calibration = [];
  [0.5, 1.5, 2.5, 3.5, 4.5, 5.5].forEach((seconds, index) => {
    const ref = atSeconds(seconds);
    calibration.push({
      id: `cal-a-triple-${index + 1}`,
      ref: nsString(ref),
      phc: nsString(phcFromRefSegmentA(ref)),
      switchTs: nsString(ref - SWITCH_REF_OFFSET_NS),
    });
  });
  [7.0, 8.0].forEach((seconds, index) => {
    const ref = atSeconds(seconds);
    calibration.push({
      id: `cal-a-switch-only-${index + 1}`,
      segment: 'seg-0',
      phc: nsString(phcFromRefSegmentA(ref)),
      switchTs: nsString(ref - SWITCH_REF_OFFSET_NS),
    });
  });
  [10.6, 11.6, 12.6, 13.6, 14.6, 15.6].forEach((seconds, index) => {
    const ref = atSeconds(seconds);
    calibration.push({
      id: `cal-b-triple-${index + 1}`,
      ref: nsString(ref),
      phc: nsString(phcFromRefSegmentB(ref)),
      switchTs: nsString(ref - SWITCH_REF_OFFSET_NS),
    });
  });

  const phcAtReloadOldSource = phcFromRefSegmentA(RELOAD_AT);
  const reloadPhcJump = PHC_ANCHOR_B - phcAtReloadOldSource;

  return {
    schemaVersion: 1,
    description:
      '合成 SO_TIMESTAMPING 事件样本：交换机硬件时间戳与 PHC 存在固定偏移，reload-drv-1 后 NIC 切换时间源；包含乱序、时钟跳变、重复时间戳、队列逆序与丢包。',
    options: {
      toleranceNs: '2000000',
      jumpThresholdNs: '20000000',
      maxIntervalNs: '60000000000',
      orderToleranceNs: '0',
      minCalibrationSamples: 3,
      switchOffsetToleranceNs: '1000000',
      residualWarnNs: '1000000',
    },
    queues: [
      { id: 0, name: 'rxq-0' },
      { id: 1, name: 'rxq-1' },
      { id: 2, name: 'rxq-2' },
    ],
    reloads: [
      {
        id: 'reload-drv-1',
        type: 'driver-reload',
        atSw: nsString(RELOAD_AT),
        atPhc: nsString(phcAtReloadOldSource),
        phcJumpNs: nsString(reloadPhcJump),
        fromSource: 'ptp-switch-phc',
        toSource: 'free-running-phc',
      },
    ],
    calibration,
    losses: [
      {
        id: 'loss-queue-overflow',
        packetId: 'p-10-lost',
        seq: 10,
        queue: 1,
        atSw: nsString(atSeconds(9.6001)),
        reason: 'nic-rx-queue-overflow',
      },
      {
        id: 'loss-orphan',
        packetId: 'p-ghost-unknown',
        seq: 99,
        queue: 0,
        atSw: nsString(atSeconds(19.9)),
        reason: 'correlation-key-missing',
      },
    ],
    events: shuffled(events),
  };
}

const invokedPath = process.argv[1] ? fileURLToPath(import.meta.url) : null;
const isMain = invokedPath !== null && pathToFileURL(process.argv[1]).href === pathToFileURL(invokedPath).href;

if (isMain) {
  const here = dirname(fileURLToPath(import.meta.url));
  const outputPath = join(here, 'sample-capture.json');
  await writeFile(outputPath, `${JSON.stringify(buildSampleCapture(), null, 2)}\n`, 'utf8');
  process.stdout.write(`wrote ${outputPath}\n`);
}
