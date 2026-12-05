#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { analyzeCapture, formatReport, serializeResult, ValidationError, formatValidationError } from '../src/index.js';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const strict = args.includes('--strict');
const help = args.includes('-h') || args.includes('--help');
const file = args.find((arg) => !arg.startsWith('-'));

if (help || !file) {
  process.stdout.write(
    [
      'Usage: so-ts-check <capture.json> [--json] [--strict]',
      '',
      '  <capture.json>  离线 SO_TIMESTAMPING 事件输入（见 README.md）',
      '  --json          输出 JSON（纳秒时间戳序列化为字符串）',
      '  --strict        存在 severity=error 的异常时以退出码 1 结束',
      '',
      '退出码: 0=分析完成; 1=--strict 下存在 error 异常; 2=用法/读取/输入校验错误',
      '',
    ].join('\n'),
  );
  process.exit(help ? 0 : 2);
}

let rawText;
try {
  rawText = await readFile(file, 'utf8');
} catch (error) {
  process.stderr.write(`无法读取输入文件 ${file}: ${error.message}\n`);
  process.exit(2);
}

let input;
try {
  input = JSON.parse(rawText);
} catch (error) {
  process.stderr.write(`输入 JSON 解析失败: ${error.message}\n`);
  process.exit(2);
}

let result;
try {
  result = analyzeCapture(input);
} catch (error) {
  if (error instanceof ValidationError) {
    process.stderr.write(`${formatValidationError(error)}\n`);
    process.exit(2);
  }
  throw error;
}

if (asJson) {
  process.stdout.write(`${serializeResult(result)}\n`);
} else {
  process.stdout.write(`${formatReport(result)}\n`);
}

if (strict && result.summary.bySeverity.error > 0) {
  process.exit(1);
}
