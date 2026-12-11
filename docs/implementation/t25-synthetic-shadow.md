# T25 合成 fresh-rebuild / shadow（synthetic=true）

在仓库根目录运行 `npm run evidence:shadow`。命令无路径参数，每次在 `artifacts/euler-t25-*/` 排他创建一份合成工作区；终端最后输出 `report`、`receipt` 和收据摘要。保留整个目录供 T26 按原身份重开：搬移或复制 SQLite 文件不能替代交接。没有 `euler shadow` 或 `euler migrate` 产品入口。

## 重建与隔离

`fixtures/t25-shadow.json` 的固定 selector 在合成 catalog 的只读事务中冻结。两个 JSONL carrier 独立按 manifest 的字节范围读取，先验证原始记录 hash，再将选中的正文归档到准备库。原始记录、归档 ACK、scope 和拒绝原因各自可追溯。旧 `active`、verification、notes 和 summary 仅做负例；不从路径或旧 universe 推导项目。

一份准备库的 `schema_meta.app_id` 绑定 snapshot/policy；`queueRebuildCapture` 在同一 Store 事务内核对原件、ACK、range，并将 envelope 写入唯一 capture job。不增加 schema 版本或表。重复原件复用 job；同一原件不同内容被拒绝。正常 fixture 选中三条，其中两条同文异源；仅一条决定经独立 `source.search` / `source.expand`、晋升和投影成为可查的准备数据。17 条匹配原件另作截断负例：实际返回 16 条时不得签发完整验证。

`mc/`、`live/`、`source/`、`staging/`、`evidence/` 分开。初始化排他创建文件；重开在可写 SQLite open 前核对目录链、原文件身份与 sidecar。Windows 开库期间固定目录链与 DB 名称；POSIX 要求当前用户独占的私有根并在加锁打开 `preparation.json` 时启用 `O_NOFOLLOW | O_NONBLOCK`。准备库正常运行仅允许规定的 SQLite 表族发生写入。合成请求的回复不进入 capture 队列。所有 `?immutable=1` 只读复核均持独占静止锁，与运行中的 harness writer 互斥。

## 读收据

本工作区在干净代码提交 `6ca515dcae9e7176bbe570d859a9434472a16d46` 上生成的 Windows 合成收据为 `artifacts/euler-t25-H9rZBa/evidence/receipt.json`，`storeId=a05b07e8-68de-4c30-b4c2-963b65b8a834`，规范 JSON 摘要为 `e6609e00ade2013cbea1794fd93c703707a80b2866f168c616dda7a085783764`（1 条合格记录、11 条拒绝记录，含 `bad-hash` 原始字节 `hash-mismatch` 隔离收据）。同目录 `report.json` 有 12 对观测、18 个故障/对照收据与全部 sidecar 摘要；同库重跑新增 canonical event、job、batch 均为 0。另一次执行会生成新的准备库身份（如后续文档提交推进了 `HEAD`，按该次重跑结果核验 `verifyShadowReport`）。

- `evidence/snapshot.json`：选择集、源目录计数、映射依据、原始定位与拒绝项（含缺失、`hash-mismatch`、未映射 scope、错 owner 与重复项）。
- `evidence/receipt.json`：`t25-synthetic-shadow@1`、`storeId`、scope、DB 文件身份和摘要、carrier、job、可用的 head 与拒绝项。`consumePreparation` 接受已验 receipt 及其固定摘要，只读核对原准备库与 carrier，不重新提取，不颁发 owner token。
- `evidence/report.json`：fixture、实现版本（含脏工作区输入摘要）、环境、受封 sidecar（`snapshot.json`、`initial-tables.json`、`canonical-before-replay.json`）、重跑新增 job/event/batch、表变化、逐对分类，以及各臂原件位置和摘要。`verifyShadowReport` 用固定位置的原材料、准备库、请求账本、受封 sidecar 和独立接收日志复算。
- `evidence/pairs/`：每臂独立 session、run、冻结 payload、请求账本快照及本地接收字节。单页查询 `byteBudget=4096` 与整包 `contextLimit=4096` 分开；紧整包可在冻结前停下，`32000` 才用于支持的整包对照。未检索、空返、未冻结、冻结未发送和实际送达分别记录；答案及有效原文展开另判。
- `evidence/faults.json`：10 个子进程 SIGKILL 检查点及重开前后状态，另有幂等、来源/绑定冲突、损坏、别名、位置与截断对照。`started` 后的 `unknown-sent` 保留原尝试，不以自动重发换取“完成”。

`syntheticMechanism: pass` 表示 harness 检出了预设正反例，不表示每一对都是 PASS。`regression` 负控保留 FAIL，缺发送或答案证据保留 INCONCLUSIVE；`legacy defect` 只描述合成控制策略。`realProviderEvidence: evidence-gap`，`externalDispatches: 0`。**synthetic=true：不生成真实 MC 基线，不封存 cutover 阈值，不授权 live owner。真实对照、阈值封存和 canary 属于 T27。**
