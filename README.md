# packet-timestamping-calibration-validator

离线 `SO_TIMESTAMPING` 事件校验器（Node.js **24.16.0**，零第三方依赖，测试走 `node:test`）。

解决的问题：交换机硬件时间戳与主机 PHC 之间存在固定偏移，NIC 在驱动重载后切换时间源，
导致抓包中 ingress/egress 时间线出现单调性破坏。本工具接收解码后的软硬件时间戳、PHC
校准样本、队列、丢包与重载事件，分段校准时钟，计算每个包的**真实时间区间与时钟偏移**，
处理乱序、时钟跳变与重复时间戳，并输出**异常包**与**校准动作**。

> **本工具不抓取真实报文。** 它不打开 socket、不设置 `SO_TIMESTAMPING`、不调用
> `recvmsg`/`setsockopt`、不访问网卡或 PHC 设备，也不发送任何流量。输入是从真实采集
> 管线导出并转换好的 JSON 事件；仓库自带的 `examples/sample-capture.json` 与
> `examples/build-sample.mjs` 全部是确定性合成数据。`node --test` 全程离线运行。

## 快速开始

环境要求 Node.js 24.16.0（仓库附带 `.nvmrc`）。无需 `npm install`：

```bash
node --test                      # 运行全部 node:test 测试（31 个用例）
npm test                         # 同上，package.json 中 script 为 node --test

node bin/so-ts-check.js examples/sample-capture.json
node bin/so-ts-check.js examples/sample-capture.json --json
node bin/so-ts-check.js examples/sample-capture.json --strict   # 存在 error 级异常时退出码 1

node examples/build-sample.mjs   # 用内置时钟模型重新生成 examples/sample-capture.json
```

CLI 退出码：`0` 分析完成；`1` `--strict` 下存在 `severity: "error"` 异常；`2` 用法、
文件读取或输入校验错误（错误详情打到 stderr）。

## 时钟模型

每个时间戳都属于一个时钟域，内部统一用 **BigInt 纳秒**表示：

- `sw`：`SO_TIMESTAMPING` 软件时间戳（`scm_timestamping.ts[0]`，主机软件时钟），
  作为参考时间轴 `ref`。
- `hw` / `phc`：`SOF_TIMESTAMPING_RAW_HARDWARE` 原始硬件时间戳（`ts[2]`，NIC PHC）。
- `switchTs`：交换机硬件时间戳（独立交换机时钟域）。

校准与映射规则：

1. **重载分段**：每条 `reloads[].atSw` 把参考时间轴切成段；段内用最小二乘拟合
   `ref = intercept + slope * phc`（单位 ms，`slope - 1` 即漂移 ppm），样本不足时
   `slope = 1` 并给出补充样本动作。
2. **交换机固定偏移**：对 `{switchTs, phc}` 样本按段取稳健中位数
   `offset = median(phc - switchTs)`，同时报告最大偏差与漂移；段间偏移变化超过
   `switchOffsetToleranceNs` 时判定“单一固定偏移失效”，输出重新标定动作。
3. **真实时间映射**：包的真实时间优先取校准后的硬件时间
   `mapPhc(hw)`；没有可用校准段时回退到 `sw`；再回退到校准后的 `switchTs`。
4. **区间与偏移**：计算 `trueNs = egress.true - ingress.true`，以及原始
   `sw/hw/switch` 区间、每方向 `hwTrue - sw` 偏移、包内偏移漂移。

合成样例完整复现了目标场景：重载前 PHC 偏移 50 ms、漂移 +2 ppm，交换机相对参考钟
固定滞后 62.345 ms（即 `phc - switch ≈ +12.34 ms`）；`reload-drv-1` 在 10 s 处切换
时间源，新段偏移 250 ms、漂移 −1.5 ppm，交换机↔PHC 偏移随之变为约 −187.65 ms。
一个跨越重载边界的包原始硬件区间为 **−179.98 ms**，分段校准后真实区间恢复为
**+20 ms**。

## 输入格式

顶层对象（所有 `*Ns` 字段接受十进制纳秒字符串、BigInt 或数字；Epoch 级时间戳
**请用字符串**，因为 JSON 数字在 `~1.7e18 ns` 量级无法精确表示；容差类字段还支持
`"2ms"`、`"500us"`、`"1s"` 时长字符串）：

```jsonc
{
  "schemaVersion": 1,
  "options": {
    "toleranceNs": "2000000",
    "jumpThresholdNs": "20000000",
    "maxIntervalNs": "60000000000",
    "orderToleranceNs": "0",
    "minCalibrationSamples": 3,
    "switchOffsetToleranceNs": "1000000",
    "residualWarnNs": "1000000"
  },
  "queues": [{ "id": 0, "name": "rxq-0" }],
  "reloads": [
    {
      "id": "reload-drv-1",
      "type": "driver-reload",
      "atSw": "1765000010000000000",
      "atPhc": "1765000009949980000",
      "phcJumpNs": "-199980000",
      "fromSource": "ptp-switch-phc",
      "toSource": "free-running-phc"
    }
  ],
  "calibration": [
    { "id": "cal-a-1", "ref": "1765000000500000000", "phc": "1765000000450000000", "switchTs": "1765000000437655000" },
    { "id": "cal-sw-1", "segment": "seg-0", "phc": "1765000007000000000", "switchTs": "1765000006987655000" }
  ],
  "losses": [
    { "id": "loss-1", "packetId": "p-10-lost", "seq": 10, "queue": 1, "reason": "queue-overflow" }
  ],
  "events": [
    {
      "id": "p-01-in",
      "packetId": "p-01",
      "seq": 1,
      "queue": 0,
      "direction": "ingress",
      "sw": "1765000000200030000",
      "hw": "1765000000200000000",
      "switchTs": "1765000000137655000",
      "length": 1500
    }
  ]
}
```

也可以直接提供包级 bundle（会被展开成 ingress/egress 事件）：

```json
{
  "packets": [
    { "packetId": "p-1", "seq": 1, "queue": 0,
      "ingress": { "sw": "1000", "hw": "900" },
      "egress": { "sw": "2500", "hw": "2400" } }
  ]
}
```

事件数组顺序任意：乱序输入只产生一条 `input-out-of-order` 信息，分组与排序不依赖
数组顺序。同一 `packetId` 同一方向出现多条记录时，时间戳完全相同记为
`duplicate-event`，互相冲突记为 `conflicting-timestamps`，区间计算采用输入顺序中的
第一条规范记录。

## 输出与异常代码

`analyzeCapture(input)` 返回确定性结果对象（内部纳秒为 BigInt；用 `serializeResult`
转成 JSON 安全字符串）。关键字段：`summary`、`calibration`（分段拟合与交换机偏移）、
`packets[]`（每包区间/偏移/点映射/状态/异常代码）、`timeline[]`（按真实时间排序的
事件）、`monotonicity[]`（逐队列逐方向检查）、`anomalies[]`、`actions[]`。

| 代码 | 级别 | 含义 |
| --- | --- | --- |
| `negative-interval` | error | 校准后 egress 真实时间早于 ingress |
| `timeline-inversion` | error | 同队列同方向按 `seq` 排序后真实时间回退 |
| `clock-jump` | error | 段内 `hw−sw` 偏移相对段中位数基线偏离超阈值 |
| `conflicting-timestamps` | error | 同包同方向多条记录时间戳冲突 |
| `zero-interval` / `implausible-interval` | warn | 区间为 0 或超出合理上限 |
| `raw-monotonicity-break` | warn | 原始 HW 区间为负，但分段校准后为正（重载纪元错位被修复） |
| `timestamp-domain-disagreement` | warn | HW 与 SW 区间符号不一致 |
| `timestamp-offset-drift` | warn | 包内 `hw−sw` 偏移变化超过容差 |
| `duplicate-timestamp` | warn | 不同事件映射到完全相同的真实纳秒 |
| `duplicate-event` | info | 同方向重复且时间戳一致的记录 |
| `clock-source-switch` | info/warn | 重载时间源切换边界（含跨段大跳变） |
| `switch-offset-shift` / `switch-offset-drift` | warn | 交换机↔PHC 固定偏移失效 |
| `calibration-missing` / `calibration-insufficient-samples` / `calibration-residual` | warn | 校准数据不足或残差过大 |
| `packet-loss` / `missing-egress` / `missing-ingress` | warn | 丢包或方向缺失 |
| `loss-record-conflict` / `orphan-loss` | warn | 丢包记录与事件关联冲突/无匹配 |
| `queue-mismatch` / `seq-mismatch` | warn | 同包事件队列或序号不一致 |
| `input-out-of-order` | info | 输入数组顺序与 `seq` 不一致（已自动重排） |

校准/处置动作代码：`recalibrate-clock-after-reload`、`collect-calibration-samples`、
`recalibrate-phc`、`recalibrate-switch-offset`、`reanchor-clock-segment`、
`inspect-duplicate-timestamps`、`inspect-timestamping-source`、
`inspect-timeline-order`、`check-queue-loss`、`reconcile-loss-records`。动作按
`code + target` 去重，带 `high/medium/low` 优先级与关联目标。

## 编程用法

```js
import { readFile } from 'node:fs/promises';
import { analyzeCapture, formatReport, serializeResult } from './src/index.js';

const input = JSON.parse(await readFile('examples/sample-capture.json', 'utf8'));
const result = analyzeCapture(input);

console.log(formatReport(result));          // 中文文本报告
console.log(serializeResult(result));      // JSON 字符串，BigInt -> 十进制 ns 字符串
console.log(result.ok);                    // 无 error 级异常时为 true
```

## 如何对接真实 SO_TIMESTAMPING 数据（仅导出，不抓取）

1. 在自己的采集程序中启用 `SO_TIMESTAMPING` 的
   `SOF_TIMESTAMPING_SOFTWARE | SOF_TIMESTAMPING_RAW_HARDWARE` 以及
   `SOF_TIMESTAMPING_RX_HARDWARE` / `SOF_TIMESTAMPING_TX_HARDWARE`，解码
   `SCM_TIMESTAMPING` cmsg：`ts[0]` 为软件时间戳，`ts[2]` 为 NIC PHC 原始硬件时间戳；
   将 `tv_sec * 1e9 + tv_nsec` 转成十进制纳秒字符串。
2. 用包标识（五元组 + IP ID / 序列号，或采集管线的 correlation id）把同一包的
   RX(ingress) 与 TX(egress) 事件关联为 `packetId`/`seq`/`queue`。
3. 从 `phc_ctl`、`clock_gettime`、`phc2sys`/`ptp4l` 日志或交换机时间同步遥测中提取
   `{ref, phc}` 与 `{switchTs, phc}` 校准样本；驱动重载（`dmesg`/ethtool 驱动重置）
   记录为 `reloads`。
4. 丢包来自网卡队列丢弃计数、`ethtool -S`、交换机丢包计数或采集缺口，整理为
   `losses`。
5. 把上述记录写成本 README 定义的 JSON，再用本工具离线校验。本仓库不包含任何抓包
   或 socket 代码。

## 目录结构

```text
src/time.js                BigInt 纳秒原语、中位数、时长格式化
src/errors.js              ValidationError 与错误格式化
src/schema.js              输入校验/归一化（events 流与 packets bundle）
src/calibration.js         重载分段、最小二乘漂移拟合、交换机偏移估计
src/analyze.js             分组、真实区间/偏移、单调性/重复/跳变/丢包、异常与动作
src/report.js              中文文本报告与 JSON 安全序列化
src/index.js               公共导出
bin/so-ts-check.js         命令行入口
examples/build-sample.mjs  确定性合成场景生成器
examples/sample-capture.json 生成的示例输入（提交入仓）
test/                      node:test 套件（time / calibration / analyze / cli）
```

## 测试

```bash
node --test
```

覆盖：纳秒解析与格式化、线性拟合恢复偏移/漂移、重载分段映射、交换机中位数偏移与
段间跳变、完整合成场景（48 事件 / 24 包）下的区间精度、跨重载修复、时钟跳变归因、
重复时间戳分组、队列逆序、丢包/孤儿记录、重复事件、乱序不变性、动作集合、JSON
序列化确定性、输入校验与 CLI 退出码。测试不依赖网络与第三方包。
