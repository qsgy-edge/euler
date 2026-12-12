# Provider/cache 测量

## 运行入口

```powershell
npm run evidence:provider
npm run evidence:provider -- --repetitions 1 --output artifacts/provider-local
```

默认启动本机 loopback HTTP fixture，不调用外部模型。输出目录必须尚不存在，默认在 `artifacts/provider-<timestamp>/`。`receipt.json` 汇总样本、费用依据、分位数、检查与证据缺口；`observations.jsonl` 在每次 transport 结算时同步追加。三平台 CI 运行同一合成入口并上传产物。

已有明确授权的测试配置、[宿主绑定](#host-binding)与预算时，可运行：

```powershell
npm run evidence:provider -- --scenario real --transport-config C:\test\route.json --pricing C:\test\pricing.json --repetitions 3 --output artifacts/provider-measured
```

`--pricing` 可省略，费用记为 `unknown`。未提供 route 配置的 real 模式产生零发送 `evidence-gap` receipt。配置格式复用 `configuredTransport`，例如：

```json
{
  "provider": "test-provider",
  "model": "test-model",
  "baseUrl": "https://provider.example/v1",
  "authNamespace": "authorized-synthetic-test",
  "credentialEnv": "EULER_TEST_KEY",
  "authorization": "synthetic-test-only",
  "contextWindow": 32000,
  "maxTokens": 1024,
  "budget": {
    "version": "probe-budget@1",
    "contextLimit": 32000,
    "outputReserve": 1024,
    "safetyMargin": 128,
    "maxModelAttempts": 40,
    "maxToolCalls": 30,
    "maxTotalTokens": 1000000,
    "wallClockMs": 120000,
    "toolTimeoutMs": 2000
  }
}
```

这些数值是配置示例，实际调用使用 owner 批准的值。凭据只从指定环境变量解析，不写入测量产物。real 模式先执行既有 transport、ledger、admission、context 和 Historian 前置测试；其命令、退出码、耗时和输出摘要保存在 `prerequisites.json`。失败不发送模型请求。

预算约束整组测量：新 run 只获得扣除前序消耗后的 attempt、tool、token 和 wall-clock 额度。消耗由 Core 账本与 `AgentRun.chargedTokens()` 提供，包含 Core-owned 检索工具；换样本不重置总预算。`Ctrl+C` 取消当前 run，保留已发请求的结果或 unknown。命令退出即停止，不安装后台进程。

## Host binding

所有通过配置文件启用的 HTTP 请求（含回环）都要求可信宿主在进程启动前另行提供 `EULER_PROVIDER_BINDING`。一个进程只接受一条绑定。前台、capture、Historian、显式续办和测量入口沿用同一规则；各自的预算、能力和合成数据限制仍生效。无配置的内建回环 fixture 不依赖宿主凭据。

首次由 owner 在可信来源核对凭据所属域和固定路由，在宿主侧独立保存下列 JSON。示例对应上面的测试路由，尖括号部分须替换。不要把绑定放进项目、会话或路由 JSON，也不要在启动时根据当前路由或密钥自动重算。

```json
{
  "provider": "test-provider",
  "model": "test-model",
  "baseUrl": "https://provider.example/v1",
  "authNamespace": "authorized-synthetic-test",
  "credentialEnv": "EULER_TEST_KEY",
  "credentialSha256": "<已确认凭据原值 UTF-8 字节的 64 位小写十六进制 SHA-256>"
}
```

例如在 PowerShell 7 中，由可信启动环境加载已确认的记录：`$env:EULER_PROVIDER_BINDING = Get-Content -Raw -LiteralPath 'C:\host\provider-binding.json'`。密钥仍只通过指定环境变量提供。轮换须重新确认、更新绑定并重启；指纹只校验与确认时的一致性，不能自行证明首次归属。绑定不授予流量或预算。

加载配置和装配时核对路由、凭据域与指纹。发送登记前再核对请求身份、正文模型、启动绑定与实际 Bearer 值。缺绑定、错配或进程内换绑时该请求不出站，不登记 attempt，也不产生 `unknown-sent`。受信任的是宿主启动环境；能同时替换启动绑定和凭据的宿主不在此机制的保证范围内。

## 固定 workload 与请求证据

`fixtures/t23-provider-workload.json` 固定两次顺序 `controlled.echo` 和最终 `T23-OK`，每轮依次运行：

1. `initial`：该轮的首次调用。
2. `repeat`：相同合成输入，另建 run。
3. `p3-change`：首次请求只改变动态尾部，P0/P1 保持相同；这是独立 run 的配对，不声称跨 run 复用逻辑 epoch。
4. `fresh-window`：两个完整工具回合后显式换窗，观测恢复 baseline、window、epoch 和 assembly。

每轮每条件正常产生三个 HTTP attempt；默认三轮。loopback fixture 分 `fixture-off` 和 `fixture-on`，仅服务端返回的 cached token 数量不同，另保留独立 `receiver.jsonl`。真实配置使用 `provider-managed`：现有协议没有 cache on/off 或清空缓存控制，因此 `coldState=unknown`，`initial/repeat` 是调用顺序，不是已证实的冷/热缓存状态。

每个样本保留：

- 实际 HTTP payload、Core neutral request、冻结 assembly 与 durable attempt、完整 run/window/epoch 事件；
- P0/P1 的正文、UTF-8 bytes/hash，以及实际 HTTP JSON 的连续稳定前缀；Core namespace `prefixHash` 与 wire prefix hash 分列；
- 归档与 SQLite 的合成 source snapshot、原始引用和输出；
- 首个可判定完整输出的 hash、时间及正确性，全部失败与未执行样本数；
- 实现 commit、dirty 标记、相关源码逐文件 hash、fixture/config digest、系统环境及证据文件 hash。

同一 epoch 的实际 wire prefix 必须逐字节一致；每个已观察的发送按唯一 attempt ID、assembly identity、payload hash 和字节长度与复制后的 SQLite 逐项核对，并从独立 receiver 的实际 bytes 复算。HTTP transport 不跟随重定向、不隐式重试；断流保留 `unknown-sent`，测量不盲目补发。首个失败停止后续样本，已有失败不会从统计中删除。

## 指标与费用

- `totalMs`：持久发送批准返回后，到完整响应校验结束的单调时钟耗时；不含前置测试与后续 Core/tool 执行。
- `firstByteMs`：首次收到 HTTP body bytes；未收到为 `unknown`。
- `ttftMs=unsupported`：现有请求为 `stream:false`，不能把首字节或完整响应耗时当作首 token 时间。
- `input/output/cacheRead`：只读取有限非负整数的 `prompt_tokens`、`completion_tokens`、`prompt_tokens_details.cached_tokens`。合法响应未提供字段为 `unsupported`，非法字段或未获得可解析 usage 为 `unknown`；cacheRead 不得超过 input。cacheWrite 未适配，记 `unsupported`。
- 返回型号只保存有界字段的 hash。远端正文、额外 role/instructions 字段不成为配置或权限。

费用表格式：

```json
{
  "schema": "provider-pricing@1",
  "provider": "test-provider",
  "model": "test-model",
  "currency": "USD",
  "inputPerMillion": 2,
  "outputPerMillion": 6,
  "cacheReadPerMillion": 0.5,
  "inputAccounting": "includes-cache-read-no-separate-write",
  "source": "https://provider.example/pricing",
  "asOf": "2026-01-01"
}
```

provider/model 必须匹配实际配置。该记账口径要求 input 包含 cache read，且没有另计的 cache write 费用；不适用的 provider 不使用这张表。费用为 `((input-cacheRead)×inputRate + cacheRead×cacheRate + output×outputRate)/1e6`。依据是注明来源和日期的 operator price schedule，不冒充 provider 账单；缺 usage/价格时费用保持 unknown，不能使用 Model 的零成本默认值。

统计按请求 route/provider/model/auth namespace、返回型号 hash、cache condition 与 workload condition 分组，所有发送（含失败）计算 nearest-rank p50/p95/p99，逐项列样本数、缺失 usage 数、token 合计及已知费用小计。一个 workload 内出现多个返回型号时，不把其整段完成耗时归入单一型号。少于 20 个 workload 样本明确标记尾部分位数证据不足。

## 验收范围

`provider-measurement.test.ts` 从落盘 payload、neutral request、ledger 与文件 digest 独立复算，覆盖费用算例、前置失败零发送、整组预算、错误/断流，以及 fixture cache on/off 下的 scope 和 capability 拒绝。`model-transport.test.ts` 覆盖真实本机 HTTP 边界、usage 缺失/非法字段和无隐藏重试。已有 context/Historian/ledger 测试继续负责对应 Core 生命周期。

默认命令另在 `identity/` 保存八组本机 HTTP/Core 配对：动态尾部与同 epoch、相同前缀的新窗口、provider/model/route/auth namespace 与固定能力绑定、AGENTS 更新和任务结束释放 Skill、后台 Historian 生成/未选用/选用、紧急指令失效、SQLite COMMIT 失败零新增发送，以及底层 ledger 的 schema/order 和同 assembly 重试。`identityEvidence` 与 workload 分列计数，`networkCount` 为两组之和。

AgentRun 的 route 和固定工具集合在构造时绑定；namespace/内置 schema 集合变更按不同 run 比较。底层 ledger 用固定、已归档的合成输入验独立 schema/order 序列化及 attempt ordinal：完整收到 503 后可显式重试同一 assembly，断流 unknown 后拒绝再发。它不声称 AgentRun 支持任意工具热重绑或同 assembly 自动重试，也不为此添加插件机制。

`syntheticPassed` 判定固定 loopback workload 与本地 identity 检查。`provider-cache@v1` 的总体 verdict 保留 `evidence-gap`：真实 provider/cache/成本时延、cache 控制和冷缓存重置、真实中断/重试及真实 namespace/lifecycle 配对需要对应路由的实际 receipt。现有 AgentRun 不提供动态 schema/order 重绑，报告明确列为 unavailable。

本入口仅使用新建合成 sandbox，不读取 MC、真实用户数据或更改 credential/owner；不产生 D7.5 的 MC control baseline 和 T27 cutover 阈值。首次组合验收仍由 T24 汇合。
