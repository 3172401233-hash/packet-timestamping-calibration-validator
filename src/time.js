import { ValidationError } from './errors.js';

export const NS_PER_US = 1_000n;
export const NS_PER_MS = 1_000_000n;
export const NS_PER_S = 1_000_000_000n;

const DURATION_RE = /^([+-]?\d+(?:\.\d+)?)\s*(ns|us|µs|ms|s)?$/i;

/**
 * Convert a timestamp/duration value to nanosecond BigInt.
 * Epoch-scale timestamps should be passed as decimal strings (or BigInt)
 * because JSON numbers cannot represent ~1.7e18 ns exactly.
 */
export function toNs(value, field = 'value') {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ValidationError(`字段 ${field} 必须是有限数`, [
        { path: field, message: 'expected a finite number of nanoseconds' },
      ]);
    }
    return BigInt(Math.trunc(value));
  }
  if (typeof value === 'boolean' || typeof value === 'object') {
    throw new ValidationError(`字段 ${field} 的时间戳类型不受支持`, [
      { path: field, message: 'expected decimal ns string, number or BigInt' },
    ]);
  }

  const raw = String(value).trim();
  if (/^[+-]?\d+$/.test(raw)) return BigInt(raw);

  const match = raw.match(DURATION_RE);
  if (!match) {
    throw new ValidationError(`字段 ${field} 无法解析为纳秒时间: ${String(value)}`, [
      { path: field, message: 'expected integer nanoseconds or a duration like "2ms"' },
    ]);
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? 'ns').toLowerCase().replace('µ', 'u');
  const factor = unit === 's' ? 1e9 : unit === 'ms' ? 1e6 : unit === 'us' ? 1e3 : 1;
  return BigInt(Math.round(amount * factor));
}

export function absNs(value) {
  return value < 0n ? -value : value;
}

export function cmpNs(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function medianNs(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => cmpNs(a, b));
  const middle = sorted.length >> 1;
  if (sorted.length % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) >> 1n;
}

export function formatDuration(ns) {
  if (ns === null || ns === undefined) return 'n/a';
  const value = typeof ns === 'bigint' ? ns : BigInt(Math.trunc(Number(ns)));
  const sign = value < 0n ? '-' : '';
  const absolute = absNs(value);
  if (absolute < NS_PER_US) return `${sign}${absolute} ns`;
  if (absolute < NS_PER_MS) return `${sign}${(Number(absolute) / 1e3).toFixed(3)} µs`;
  if (absolute < NS_PER_S) return `${sign}${(Number(absolute) / 1e6).toFixed(3)} ms`;
  return `${sign}${(Number(absolute) / 1e9).toFixed(6)} s`;
}

export function toIso(ns) {
  if (ns === null || ns === undefined) return null;
  const ms = Number(ns / NS_PER_MS);
  return new Date(ms).toISOString();
}

export function bigIntReplacer(_key, value) {
  return typeof value === 'bigint' ? value.toString() : value;
}
