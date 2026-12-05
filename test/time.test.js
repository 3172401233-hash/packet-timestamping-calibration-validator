import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toNs, medianNs, formatDuration, cmpNs } from '../src/time.js';
import { ValidationError } from '../src/errors.js';

test('toNs accepts BigInt, decimal strings and integer numbers', () => {
  assert.equal(toNs(12345n), 12345n);
  assert.equal(toNs('1765000000000000123'), 1765000000000000123n);
  assert.equal(toNs(42), 42n);
  assert.equal(toNs('  -7 '), -7n);
});

test('toNs parses duration suffixes', () => {
  assert.equal(toNs('2ms'), 2_000_000n);
  assert.equal(toNs('500us'), 500_000n);
  assert.equal(toNs('1.5s'), 1_500_000_000n);
  assert.equal(toNs('100ns'), 100n);
  assert.equal(toNs('1µs'), 1_000n);
});

test('toNs rejects garbage and non-finite numbers', () => {
  assert.throws(() => toNs('not-a-time'), ValidationError);
  assert.throws(() => toNs(Number.POSITIVE_INFINITY), ValidationError);
  assert.throws(() => toNs({}), ValidationError);
});

test('medianNs is robust and handles even counts', () => {
  assert.equal(medianNs([3n, 1n, 2n]), 2n);
  assert.equal(medianNs([7n, 1n, 9n, 3n]), 5n);
  assert.equal(medianNs([-10n, 2n]), -4n);
  assert.equal(medianNs([]), null);
});

test('cmpNs and formatDuration render signed human units', () => {
  assert.equal(cmpNs(1n, 2n), -1);
  assert.equal(formatDuration(0n), '0 ns');
  assert.equal(formatDuration(-35_000_000n), '-35.000 ms');
  assert.match(formatDuration(120_000n), /120\.000 µs/);
  assert.match(formatDuration(20_000_000n), /20\.000 ms/);
  assert.match(formatDuration(1_500_000_000n), /1\.500000 s/);
});
