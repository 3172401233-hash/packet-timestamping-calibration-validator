import { cmpNs, medianNs, absNs, toNs } from './time.js';

function linearFit(xValues, yValues) {
  const count = xValues.length;
  if (count === 0) return null;
  const meanX = xValues.reduce((sum, value) => sum + value, 0) / count;
  const meanY = yValues.reduce((sum, value) => sum + value, 0) / count;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < count; i += 1) {
    const dx = xValues[i] - meanX;
    sxx += dx * dx;
    sxy += dx * (yValues[i] - meanY);
  }
  const slope = sxx > 0 ? sxy / sxx : 1;
  const intercept = meanY - slope * meanX;
  const residuals = yValues.map((y, i) => y - (intercept + slope * xValues[i]));
  const rms = Math.sqrt(residuals.reduce((sum, residual) => sum + residual * residual, 0) / count);
  const maxAbs = residuals.reduce((max, residual) => Math.max(max, Math.abs(residual)), 0);
  return { slope, interceptMs: intercept, residualMs: residuals, residualRmsMs: rms, residualMaxMs: maxAbs };
}

function createSegments(reloadsSorted) {
  if (reloadsSorted.length === 0) {
    return [{ id: 'seg-0', index: 0, startRef: null, endRef: null, boundaryReload: null }];
  }
  const segments = [
    { id: 'seg-0', index: 0, startRef: null, endRef: reloadsSorted[0].atSw, boundaryReload: reloadsSorted[0] },
  ];
  for (let i = 1; i < reloadsSorted.length; i += 1) {
    segments.push({
      id: `seg-${i}`,
      index: i,
      startRef: reloadsSorted[i - 1].atSw,
      endRef: reloadsSorted[i].atSw,
      boundaryReload: reloadsSorted[i],
    });
  }
  segments.push({
    id: `seg-${reloadsSorted.length}`,
    index: reloadsSorted.length,
    startRef: reloadsSorted[reloadsSorted.length - 1].atSw,
    endRef: null,
    boundaryReload: null,
  });
  return segments;
}

/**
 * Build the piecewise clock model.
 *
 * Each reload boundary splits the reference (host SW) timeline into segments.
 * Within a segment the PHC is mapped to the reference clock with a linear
 * fit  ref = intercept + slope * phc  (units: ms relative to the first
 * sample anchor), which captures a fixed offset plus oscillator drift.
 * Switch hardware timestamps are mapped through a robust median
 * `phc - switchTs` offset per segment, then through the PHC fit.
 */
export function buildClockModel(input) {
  const options = input.options ?? {};
  const samples = (input.calibration ?? []).map((sample) => ({
    ...sample,
    ref: sample.ref === undefined || sample.ref === null ? undefined : toNs(sample.ref, 'calibration.ref'),
    phc: toNs(sample.phc, 'calibration.phc'),
    switchTs: sample.switchTs === undefined || sample.switchTs === null ? undefined : toNs(sample.switchTs, 'calibration.switchTs'),
    uncertaintyNs:
      sample.uncertaintyNs === undefined || sample.uncertaintyNs === null
        ? undefined
        : toNs(sample.uncertaintyNs, 'calibration.uncertaintyNs'),
  }));
  const reloads = (input.reloads ?? []).map((reload) => ({
    ...reload,
    atSw: toNs(reload.atSw, 'reload.atSw'),
    atPhc: reload.atPhc === undefined || reload.atPhc === null ? undefined : toNs(reload.atPhc, 'reload.atPhc'),
    phcJumpNs: reload.phcJumpNs === undefined || reload.phcJumpNs === null ? undefined : toNs(reload.phcJumpNs, 'reload.phcJumpNs'),
  }));
  const reloadsSorted = [...reloads].sort((a, b) => cmpNs(a.atSw, b.atSw));
  const segments = createSegments(reloadsSorted);
  const segmentById = new Map(segments.map((segment) => [segment.id, segment]));

  const segmentForRef = (refNs) => {
    const match = segments.find(
      (segment) =>
        (segment.startRef === null || refNs >= segment.startRef) &&
        (segment.endRef === null || refNs < segment.endRef),
    );
    return match ?? segments[segments.length - 1];
  };

  const sampleSegmentId = (sample) => {
    if (typeof sample.segment === 'string' && segmentById.has(sample.segment)) {
      return sample.segment;
    }
    if (sample.ref !== undefined) return segmentForRef(sample.ref).id;
    return null;
  };

  for (const segment of segments) {
    const points = samples
      .filter((sample) => sample.ref !== undefined && sample.phc !== undefined && sampleSegmentId(sample) === segment.id)
      .sort((a, b) => cmpNs(a.phc, b.phc));
    segment.phcRefSamples = points;
    segment.fit = null;

    if (points.length === 0) continue;
    const anchor = points[0];
    const xMs = points.map((sample) => Number(sample.phc - anchor.phc) / 1e6);
    const yMs = points.map((sample) => Number(sample.ref - anchor.ref) / 1e6);
    const fit = linearFit(xMs, yMs);
    if (!fit) continue;

    segment.fit = {
      sampleCount: points.length,
      anchorPhc: anchor.phc,
      anchorRef: anchor.ref,
      slope: fit.slope,
      interceptMs: fit.interceptMs,
      residualRmsNs: BigInt(Math.round(fit.residualRmsMs * 1e6)),
      residualMaxNs: BigInt(Math.round(fit.residualMaxMs * 1e6)),
      residualBySample: fit.residualMs.map((value) => BigInt(Math.round(value * 1e6))),
    };
    segment.mapPhc = (phcNs) => {
      const x = Number(phcNs - anchor.phc) / 1e6;
      const yMs = fit.interceptMs + fit.slope * x;
      return anchor.ref + BigInt(Math.round(yMs * 1e6));
    };
  }

  const switchGroups = new Map();
  const allSwitchDiffs = [];
  for (const sample of samples) {
    if (sample.switchTs === undefined || sample.phc === undefined) continue;
    const diff = sample.phc - sample.switchTs;
    allSwitchDiffs.push(diff);
    const key = sampleSegmentId(sample) ?? '__global__';
    if (!switchGroups.has(key)) switchGroups.set(key, []);
    switchGroups.get(key).push(sample);
  }

  const switchOffsets = new Map();
  for (const [key, group] of switchGroups) {
    const diffs = group.map((sample) => sample.phc - sample.switchTs);
    const offsetNs = medianNs(diffs);
    const maxDeviationNs = diffs.reduce((max, diff) => {
      const deviation = absNs(diff - offsetNs);
      return deviation > max ? deviation : max;
    }, 0n);
    let driftNsPerSecond = 0;
    const sortedGroup = [...group].sort((a, b) => cmpNs(a.phc, b.phc));
    if (sortedGroup.length >= 2) {
      const anchor = sortedGroup[0];
      const x = sortedGroup.map((sample) => Number(sample.phc - anchor.phc) / 1e6);
      const y = sortedGroup.map((sample) => Number(sample.phc - sample.switchTs) / 1e6);
      const fit = linearFit(x, y);
      if (fit) driftNsPerSecond = fit.slope * 1e9;
    }
    switchOffsets.set(key, {
      key,
      segmentId: key === '__global__' ? null : key,
      offsetNs,
      sampleCount: group.length,
      maxDeviationNs,
      driftNsPerSecond: Number.isFinite(driftNsPerSecond) ? driftNsPerSecond : 0,
    });
  }

  const globalSwitchOffsetNs = medianNs(allSwitchDiffs);

  const segmentForPhc = (phcNs) => {
    const containing = segments.find((segment) => {
      if (!segment.fit) return false;
      const phcValues = segment.phcRefSamples.map((sample) => sample.phc);
      const min = phcValues[0];
      const max = phcValues[phcValues.length - 1];
      return phcNs >= min && phcNs <= max;
    });
    if (containing) return containing;
    let best = segments[0];
    let bestDistance = null;
    for (const segment of segments) {
      if (!segment.fit) continue;
      const distance = absNs(phcNs - segment.fit.anchorPhc);
      if (bestDistance === null || distance < bestDistance) {
        bestDistance = distance;
        best = segment;
      }
    }
    return best;
  };

  const mapSwitch = (segmentId, switchTsNs) => {
    const segment = segmentById.get(segmentId) ?? segments[segments.length - 1];
    const specific = switchOffsets.get(segment.id);
    const unassigned = switchOffsets.get('__global__');
    const offsetModel = specific ?? unassigned;
    const offsetNs = offsetModel ? offsetModel.offsetNs : globalSwitchOffsetNs;
    if (offsetNs === null || offsetNs === undefined || !segment.fit) return null;
    const phcEquivalent = switchTsNs + offsetNs;
    return {
      trueNs: segment.mapPhc(phcEquivalent),
      offsetNs,
      phcEquivalentNs: phcEquivalent,
      scope: specific ? 'segment' : unassigned ? 'unassigned-samples' : 'global-median',
      segmentId: segment.id,
    };
  };

  const segmentSwitchShifts = () => {
    const perSegment = segments
      .map((segment) => switchOffsets.get(segment.id))
      .filter((model) => model && model.segmentId !== null);
    let maxShiftNs = 0n;
    let pair = null;
    for (let i = 0; i < perSegment.length; i += 1) {
      for (let j = i + 1; j < perSegment.length; j += 1) {
        const shift = absNs(perSegment[i].offsetNs - perSegment[j].offsetNs);
        if (shift > maxShiftNs) {
          maxShiftNs = shift;
          pair = { fromSegmentId: perSegment[i].segmentId, toSegmentId: perSegment[j].segmentId };
        }
      }
    }
    return { maxShiftNs, pair };
  };

  return {
    options,
    reloadsSorted,
    segments,
    segmentById,
    segmentForRef,
    segmentForPhc,
    switchOffsets,
    globalSwitchOffsetNs,
    mapSwitch,
    segmentSwitchShifts,
  };
}
