import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const bin = join(root, 'bin', 'so-ts-check.js');
const fixture = join(root, 'examples', 'sample-capture.json');

function runCli(args) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', cwd: root });
}

test('CLI renders the Chinese report and declares no real capture', () => {
  const result = runCli([fixture]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SO_TIMESTAMPING 事件离线校验报告/);
  assert.match(result.stdout, /时钟分段与校准/);
  assert.match(result.stdout, /包真实时间区间/);
  assert.match(result.stdout, /校准与处置动作/);
  assert.match(result.stdout, /不抓取真实报文/);
  assert.match(result.stdout, /p-11-cross-reload/);
  assert.match(result.stdout, /timeline-inversion/);
});

test('CLI --json emits a parseable serialized result', () => {
  const result = runCli([fixture, '--json']);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.summary.packets, 24);
  assert.equal(parsed.summary.bySeverity.error, 3);
  assert.ok(Array.isArray(parsed.anomalies) && parsed.anomalies.length === 15);
  assert.ok(Array.isArray(parsed.actions) && parsed.actions.length === 9);
  assert.equal(typeof parsed.packets[0].intervals.trueNs, 'string');
});

test('CLI --strict exits 1 when error-severity anomalies exist', () => {
  const result = runCli([fixture, '--strict']);
  assert.equal(result.status, 1);
});

test('CLI reports missing file with exit code 2', () => {
  const result = runCli([join(tmpdir(), 'so-ts-missing-capture.json')]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /无法读取输入文件/);
});

test('CLI reports validation errors with exit code 2', () => {
  const badPath = join(tmpdir(), 'so-ts-bad-capture.json');
  writeFileSync(badPath, JSON.stringify({ events: [{ packetId: 'x' }] }), 'utf8');
  try {
    const result = runCli([badPath]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /输入校验失败/);
    assert.match(result.stderr, /direction/);
  } finally {
    rmSync(badPath, { force: true });
  }
});

test('CLI prints usage for --help', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: so-ts-check/);
});
