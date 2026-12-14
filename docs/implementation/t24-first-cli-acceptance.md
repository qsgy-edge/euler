# T24：首次 CLI 验收 gate

Issue：[#25](https://github.com/qsgy-edge/euler/issues/25)。综合证据核对：2026-11-14；B4 公开收据复核：2026-11-20；Windows 本地组合候选复验：2026-12-01；B3 请求变量、B4 分页和 B5 同批原件核对：2026-12-02；B3 基础 policy 本地配对：2026-12-04。

## 结论

**Gate：BLOCKED。B1/B2 已闭合，B4 的 Windows 独立检索项通过。[PR #77 三平台复算](#pr-77-三平台复算)的 X-06 崩溃原件 132/132 一致，[旧批次错配](#x-06-崩溃原件与日志不符)保留原判。B5 [前四案](#四案的当前风险对照)和[第五案（PR #78）](#pr-78-windows-info-恢复拒绝)的余险均已由 owner 逐案接受，原失败均未归因。[B3](#放行条件与支持范围) 中 DeepSeek 官方[宿主单域绑定](#x-14-宿主单域绑定)通过离线校验，X-06 按不可查分支验收。[X-14 四条件机制](#2026-12-13-官方复测)通过，换窗终答偏差单列；[官方三组配对](#2026-12-14-官方三组配对)已补齐。[存储契约缺口（X-03 投影租约／分词器切换、I03／X-01 类型化门禁、X-12 每日限额与迁移副本）](#初始-schema-冻结缺口)的已列受控项已在 Windows 本地候选 `af01a58`（方案 B 一次性 schema 40、迁移测试副本 41）通过合成复验，[X-03 本地测量与快照约束核验](#x-03-小积压读取与-x-12-约束校验)见 `b18d6ad`，归档 ID 已按 [10 §9](../architecture/issues/10-choose-storage-projections.md) 定案。[`bd6c93e` Windows 候选复算](#windows-候选复算)与本地全量检查已完成，仍待三平台 CI。不主动付费补样。`ac0f574` 的历史合并基线实验库为 schema 39，独立迁移测试副本为 40。#25 保持开放，初始 schema 未冻结。**

普通 CLI 输入、显式项目绑定及待定候选自动续办已由 [#54 / PR #56](https://github.com/qsgy-edge/euler/pull/56)、[#55 / PR #58](https://github.com/qsgy-edge/euler/pull/58) 交付，并在合并基线上通过受影响组合复验。共享 Core 三平台回归、Windows 实际 CLI/文件操作、候选验证、恢复与清理证据符合下述限定场景。其他路由的实测不替代首发路由的证据。

早期组合复验基线为 [PR #70](https://github.com/qsgy-edge/euler/pull/70) 的 `475fc45`；两条本地修复合在一起的结果见[Windows 本地组合候选](#windows-本地组合候选)。共享上下文清理范围的专门证据绑定 [PR #67](https://github.com/qsgy-edge/euler/pull/67) 合并 `a04b494a8fdff3824f8da83313e7b101843d2c49`。项目级单字入口见 [T10](t10-memory-retrieval.md#explicit-single-han-search)。合并基线的 disposable schema／独立 forward-migration 测试副本为 **31／32**；本地 owner policy 候选 `16e1ce7` 为 **32／33**（[测试副本定义](../../apps/cli/test/support/backup-migration-worker.ts)，三处迁移停点见 `artifacts/t18-owner-policy-20261204-045246/checked-linux.log:4–6`）。原 B1/B2 组合原件继续按 schema 30／副本 31 归档。初始生产迁移未冻结。

判定依据是 [I01/I03/I05/I08](../architecture/issues/15-euler-v1-spec.md)、[08 §4a](../architecture/issues/08-automate-memory-evolution.md)、[X-card](../architecture/issues/12-build-evidence-experiment-matrix.md) 和 [D8 / Physical contract](../architecture/issues/13-select-target-v1-migration.md)。#25 是验收票；缺功能与基础验证交回所属实施票。

## 被测身份与原始证据

### PR #78 三平台复算

[PR CI 48978584343](https://github.com/qsgy-edge/euler/actions/runs/48978584343/attempts/1) 的候选 `d040447` 与临时合并提交 `527b6eb` 共用 tree `e5cad3497b2e5ec224b6df211dbd1d6311d6b986`。Windows 1,276 通过、4 跳过；Ubuntu 和 macOS 各 1,184 通过、96 跳过；三平台均无失败或取消。三个 ZIP、57 份顶层收据（19 `pass`、38 `evidence-gap`）及 23,654 条文件摘要复核一致。X-06 另验 132 份合成崩溃原件，每平台保留 16 个未知结果，其中 4 个各有一个关联后继。合成接收器不能证明上游收讫。

本机 `artifacts/t24-restore-78/` 留存 PR 原件，`artifacts/t24-ci-83164b3/recheck.json` 与原 `audit.json` 的 SHA-256 均为 `8fc4b7f2b5faa2e4908c0cc218cbb03cc82adf65619c4b07243f28333153c76e`，X-06 索引另见 `artifacts/t24-ci-83164b3/*-dispatch.json`。从该候选到实际合并 `83164b3` 仅五份文档变化，含[第五案余险接受](#pr-78-windows-info-恢复拒绝)。合并后 [push 48987189617](https://github.com/qsgy-edge/euler/actions/runs/48987189617/attempts/1) 仅核实 14/14 作业成功，未复算该次 ZIP。

**DeepSeek 官方路由（2026-12-12）。** [缓存说明](https://api-docs.deepseek.com/guides/kv_cache)明确默认启用、命中不保证、闲置后自动清理；账户能力另由 owner 确认。按 [X-14](../architecture/issues/12-build-evidence-experiment-matrix.md#x-14--provider-cache延迟与成本的真实边界)，首发账户的缓存关闭与强制冷重置均为 `unsupported`。沿用[同输入计量对照](#windows-本地修复候选)及官方换版实测，不推断上游冷启动或跨窗复用。

### PR #77 三平台复算

[PR #77](https://github.com/qsgy-edge/euler/pull/77) 的 head `c0eac06`、[PR CI 48961605886](https://github.com/qsgy-edge/euler/actions/runs/48961605886/attempts/1) 的临时合并提交 `1124fc0` 和实际合并提交 [`9197645`](https://github.com/qsgy-edge/euler/commit/91976457a35898868eb73fe026e85feb691ed749) 的 Git tree 均为 `cc6f5d7571208c1d88b68137dbeb02a1bb2e4d71`。下列原件来自 PR CI（14/14 作业成功），与合并后自动触发的 [push 48963841213](https://github.com/qsgy-edge/euler/actions/runs/48963841213) 分列。

**X-06 合成崩溃原件通过。** Windows、Ubuntu、macOS 的制品 ID 依次为 `16610924107`、`16611624196`、`16612100853`。每平台 4 类 owner × 11 个位置的原件均与日志中的身份、断言、SHA-256 和账本事件相符；44 个进程样本、2 个撤销时序和 2 个交互恢复用例均执行通过。每平台 16 个未知结果保留原判；计数接收器确认 12 个已收、4 个未收。仅这 4 个在旧 run 封存后各有一个关联后继、一次新增接收并封存。独立复核未发现重复送达或动态标识串用。以上只证明留存的合成快照，不证明[真实供应商收讫](#x-06-真实路由超时与收讫判定)。

三个 ZIP 的 GitHub 摘要、57 份顶层收据引用的 23,654 条文件摘要均匹配，另验上述 132 份原件。顶层收据仍为 19 份 `pass`、38 份 `evidence-gap`。本机 `artifacts/t24-ci-c0eac06/README.md` 列出复算入口和证据边界；`verified.json` SHA-256 为 `257f18e111d6c06f42e1f2269d913a60b30d1482410d1144dbad5a2feac91777`。

### 合并后的三平台 CI

2026-12-12，`main` 合并 PR #76 后的 [push 48941023107](https://github.com/qsgy-edge/euler/actions/runs/48941023107/attempts/1)，commit `ac0f574e36c9bd7b0f5761e4151a8a6bed015877`，tree `c87ac98e7594cd43a6376fc891afd085517a66bc`。首次运行 14/14 作业成功。逐平台复算最终 ZIP 的 GitHub SHA-256，核对 57 份顶层收据的实现身份、原件引用及其列出的 23,654 条文件摘要。该集合不含 `verification.log` 单独引用的 `t06-crash-*` 原件。各平台测试均为 1,265 项，失败、取消、todo 均为 0；跳过不计通过。

| 平台 / check job | 制品 ID | 通过 / 跳过 | 文件摘要 | 收据 pass / evidence-gap |
|---|---:|---:|---:|---:|
| [Windows](https://github.com/qsgy-edge/euler/actions/runs/48941023107/job/150529732414) | 16603197038 | 1,261 / 4 | 7,982 | 9 / 10 |
| [Ubuntu](https://github.com/qsgy-edge/euler/actions/runs/48941023107/job/150529732425) | 16603067374 | 1,169 / 96 | 7,836 | 5 / 14 |
| [macOS](https://github.com/qsgy-edge/euler/actions/runs/48941023107/job/150529732428) | 16602917848 | 1,169 / 96 | 7,836 | 5 / 14 |

Windows 的 `verification-windows-system-temp.log` 另计 40 通过、1 跳过。三平台的 provider 与 T11–T19 仍为 `evidence-gap`；Ubuntu、macOS 另有 T20、T21、T22a、T22b 的原生项目文件 Host 缺口。合成回归不替代 Windows 真实模型、用户环境或 [B4](#b4--windows-独立检索项通过) 的独立首测。

**交接与授权。** 各平台 T18 的 17 个 `received` attempt 均关联到账本中的 assembly，并按 attempt、run、摘要及字节数匹配接收器；旧 grant 已撤销，库内有两个报告区段、一个交接单元和一个提案。三份测试日志均确认任务结束与撤销后重启、目标环境、部分覆盖、独立新会话接续、普通 Markdown 和快照恢复用例通过。另按原版本 `a39d703` 复算 [G5 真实交接](#g5-真实目标接续)两批 35 + 33 个文件摘要、六次请求及目标会话三项展开正文的哈希与终答引用。发起批 `incomplete`、接续批 `real-target-pass` 分列，不外推为 `ac0f574` 的真实模型实测。

**恢复与清除。** T20 的 61 个场景在 Windows 全部通过；Ubuntu、macOS 各 59 个通过，`project-output-before/after` 不可用。T22b 每平台 14 个清除场景的 `after/` 和 `final/` 共 769 个文件（Windows 275、Ubuntu 和 macOS 各 247），均未检出目标正文、正文摘要、来源 locator、来源哈希或预览摘要。逐库核对逻辑回执不变、完成事件唯一、continuation 已清空、fence 开放及空闲页为零；非空 WAL 与主库在临时副本中一起只读核对。Windows 的第 15 项 `project-output` 为**预览前拒绝**：`purge-file-write-ownership-unresolved`，无预览、无清除事件，目标记录及接收摘要仍在，不计入已清除场景。其余两平台该项不可用。

**冻结边界。** 上述 T18 和 T22b 库的 `user_version` 与 `schema_meta.schema_version` 均为 39，`ddl_hash` 与实现的 `probeSchemaDigest` 一致（`9993318b67ff9156bdfb0e4f05d7af8a1cf01fc25470a18f69464282c03582cf`）。三平台均通过未知版本拒绝、[39 → 40 测试副本](../../apps/cli/test/support/backup-migration-worker.ts)的正常提交及提交前后中断恢复点检查。该摘要仅标识实验 DDL，[冻结条件](#放行条件与支持范围)未满足，不能据此生成生产初始迁移。

本机证据目录 `artifacts/t24-main-48941023107/` 保留 GitHub 元数据、三个 `synthetic-*-latest.download` ZIP 和 `verified.json`。在该目录用 `python verify.py` 核对收据，`python chain.py windows ubuntu macos` 核对组合路径，`python g5.py` 核对历史 G5（需同机原件）。

### 组合候选的三平台 CI

Windows B4 首测绑定 `d8d27d1`。CI 候选 `ci/t24-portable-d8d27d1`（`f65fe8df9b4acbf5e90a3298c65f7553486f644d`）与它的**完整 Git tree 相同**：`608a20719bcc9b0cd55ff2d20f5019e61bbe34ae`。该候选仅以远端 `main` 的 `475fc45` 为父提交；相对它改动 `apps/` 15 个、`packages/` 9 个、`scripts/` 15 个文件，以及 `docs/` 下 8 个文件。workflow、依赖锁与 fixtures 未变，未带入本地 `artifacts/` 或中间开发提交。旧 [Shared checks](https://github.com/qsgy-edge/euler/actions/runs/43252918351) 的三个 job 和三个制品均属于 `475fc45`，不能计入候选。

| 宿主 | 同实现的本地证据 | 候选托管 CI |
|---|---|---|
| Windows | `npm run check` 首次 1 项失败，复跑 1,077 通过、1 跳过；分别见 `artifacts/t18-owner-policy-20261204-045246/{checked-tree,rerun-tree}.log`。本次在原系统临时卷 `C:` 跑 workflow 指定的 `file-cli`、`file-tools`、`guidance` 三个测试文件：40 通过、1 跳过、0 失败，退出 0。 | [Windows 作业](https://github.com/qsgy-edge/euler/actions/runs/47474847594/job/145531750353)：1,074 通过、4 跳过；原系统卷另有 40 通过、1 跳过。制品 `15914630072`，8,022 条文件摘要匹配。 |
| Linux | WSL2 Ubuntu 20.04：离线安装、类型检查、构建均成功；三项实现改动触及的全部 8 个 `*.test.ts` 文件串行执行，157/157 通过，退出 0。 | [Ubuntu 作业](https://github.com/qsgy-edge/euler/actions/runs/47474847594/job/145531750477)：1,036 通过、42 跳过。制品 `15913459411`，7,836 条文件摘要匹配。 |
| macOS | 无本地 macOS 记录。 | [macOS 作业](https://github.com/qsgy-edge/euler/actions/runs/47474847594/job/145531750175)：1,036 通过、42 跳过。制品 `15914705092`，7,836 条文件摘要匹配。 |

本次 Windows 与本机 WSL2 均用 Node `v24.18.0`，从 `c97e704` 的同一份 Git 导出离线安装（排除旧 held-out 文件）；此提交相对 B4 首测只改三份验收 Markdown。执行命令、日志和退出码在 `artifacts/t24-portable-c97e704/{windows.ps1,wsl.sh,windows.log,wsl.log,windows.exit,wsl.exit}`。Windows／WSL2 日志 SHA-256 分别为 `436239313e1ffe7801831854214ed9d0bce22d43685cec84e5a2e531ec665699`、`9220ee09ec38fd3ba3b5764ff98bde0479642dc23a3f3e9cef6f0451d66bd36f`。

[Shared checks #47474847594（attempt 1）](https://github.com/qsgy-edge/euler/actions/runs/47474847594) 由候选分支 push 触发，`head_sha` 为 `f65fe8d`。三个作业均在首次运行成功，各执行 1,078 项测试，0 失败、0 取消；各平台 19 个 evidence 命令与制品上传均成功。三个原始 ZIP 的大小与 SHA-256 均匹配 GitHub 元数据；57 份顶层收据均绑定候选 SHA，所列 23,694 条文件摘要逐条匹配。原始 ZIP、`github-run.json`、`github-artifacts.json` 和逐项结果 `verified.json` 均在 `artifacts/t24-portable-ci-47474847594/`，可用同目录 `verify.py` 离线复算。

收据自身的 verdict 分列：Windows 为 9 `pass`、10 `evidence-gap`；macOS 与 Ubuntu 各 5 `pass`、14 `evidence-gap`。三平台均在 provider 和 T11–T19 保留 `evidence-gap`；macOS/Ubuntu 另在 T20、T21、T22a、T22b 保留 `evidence-gap`。三平台通过的是本候选的 portable CI，不扩大原生宿主支持，也不解除 B3、B5。

### PR #70 合并基线

实现 `475fc4530cc6a6b416ebe2adbd051eb4c4c86729`，tree `09a18e77a45f6eb129e2a09b531a2dbf13f38d35`。三个 CI job 均成功，各执行 1,054 项测试及 19 个 evidence 命令，收据保留各自判定。三个 ZIP 的 SHA-256 与 GitHub 元数据一致，57 份顶层收据所列的 23,694 条文件摘要全部匹配。[三平台 CI](https://github.com/qsgy-edge/euler/actions/runs/43252918351)

| 平台 | Artifact ID | 测试 | 文件摘要 |
|---|---|---|---:|
| Windows | `13963472024` | 1,050 通过，4 跳过，0 失败或取消 | 8,022 |
| macOS | `13962530104` | 1,012 通过，42 跳过，0 失败或取消 | 7,836 |
| Linux | `13962920234` | 1,012 通过，42 跳过，0 失败或取消 | 7,836 |

Windows CI 原系统卷边界另有 40 通过、1 跳过。配置 HTTP 的合成交接、缺展开阻断、前置拒绝零发送三项均通过，完整路径核对 17 个 loopback HTTP 请求。目标项目的新会话从普通 Markdown 交接和两版报告恢复精确引文，目标与提案请求均未加载源项目 guidance。备份恢复报告版本及 handoff 的检查和 T22b 清理证据在同一 CI 保留。

从当前三平台制品另复算 82 份 SQLite 和 2,099 条数据库内正文或收据摘要。43 组 T22b 清理的目标 canary 在清理前存在，清理后及重开后的 788 个文件命中为 0。原逻辑清理收据保持一致，每组只有一次 controlled-complete。

同一实现另在 Windows `10.0.28120` x64、Node `v24.18.0`、SQLite `3.53.1` 的独立临时根执行下列组合。外部模型请求为 0。原件路径相对于验证工作树 `D:/GithubRepositories/Agent/euler/`。

| 命令 | 本机结果 | 原件目录 |
|---|---|---|
| `npm run evidence:session` | scoped pass。实际 stdin、绑定、文件批准、记忆检索、换窗和重开，6 次 loopback HTTP | `artifacts/t54-1794578871544/` |
| `npm run evidence:scope` | scoped pass，13 项检查。两条验证管线、Info、重启、backup/purge 和独立 sibling，4 次 loopback HTTP | `artifacts/t55-1794578891724/` |
| `npm run evidence:context` | 合成检查通过。17 次 Counting 收讫，任务结束撤销、换窗、归档交接与惰性提案接续。收据保留真实 provider 缺证 | `artifacts/t18-1794578922478/` |
| `npm run evidence:historian` | 6 个合成场景通过，包含 protocol、block、evidence-gap、unknown 和 cancel。收据保留真实 provider 缺证 | `artifacts/t19-1794578938520/` |

类型检查及 `backup-migration.test.ts`、`backup-faults.test.ts` 的 9 项检查通过，包含迁移成功、提交前中断、提交后中断及恢复点原件不变。只读复算四份本机收据、77 条已列文件摘要、16 份 SQLite 的完整性／外键／schema 和 50 条 attempt/assembly 关系，10 份 loopback wire 逐字节对账。展开 disposable DDL 得 72,832 UTF-8 bytes，SHA-256 `48cb59f40ad2b63131c86040ea304884ad9019c7815713a0c29ed86c8f03dea6`，与 Core 及 16 份库的 `schema_meta` 一致。此摘要标识观测到的 schema 31。

同基线 `persistence.test.ts` 的 CI 通过未知高版本和不同 app identity 拒开、head／owner fence 外部写入拒绝、从不可变事件重建 intent head，以及 activation batch 同事务建立 Info outbox 和 search work。Windows 本机 `npm run check` 在独立临时根和 `LOCALAPPDATA` 完成，1,053 通过、1 跳过、0 失败或取消。运行时工作树仅含这两份验收文档的改动。

命令日志、下载制品与 `full-check.log`、`ci/archive-hashes.json`、`ci-verification.json`、`raw-combination-verification.json`、`local-verification.json`、`b3-receipt-hashes.json` 位于 `artifacts/t24-475fc45-20261113-220656/`。

### Windows 本地组合候选

候选 `36b6a0a98f38d4871ae75619d3e1b7e6b689071a`（tree `bb760a7c8be684b4e667ea518dda81b88f62efed`）由 `0d855e4` 与 `a39d703` 自动合并得到。在同一份实现上验证了 HTTP 请求对账、纠正意图门禁和测试接收器的流式 UTF-8 解码；两条修复未合入 `475fc45`。本轮只用 Windows、Node `v24.18.0` 和合成数据，无外部模型请求，未运行封存集。macOS/Linux 证据仍绑定各自原提交。

| 检查 | 结果 |
|---|---|
| 定向与全量 | 纠正、Context HTTP 跨项目交接、请求对账和备份迁移共 **31/31** 通过。`npm run check` 的类型检查和构建通过；全量 1,057 项：**1,056 通过、0 失败、0 取消、1 跳过**。跳过项检查不支持的操作系统，在 Windows 不适用；定向数不累加。 |
| 公开取消配对 | 同一预览、相同的 9 个工具、两次逐字节相同的脚本化 `memory.cancel` 响应。询问“如果取消”返回 `not_actionable`，明确指令返回 `cancelled`。两包均与账本及归档一致，三份数据库依次为 `pending → pending → cancelled`，原记忆修订不变，无变更收据。此项验证 Host 按当轮输入执行门禁，真实模型选工具的判定见 B3。 |
| Schema 与恢复点 | 三份配对数据库的 `user_version` 和 `schema_meta` 均为 31，DDL 摘要与上述 72,832 字节的合并基线一致。定向迁移在独立副本上核验成功、提交前中断和提交后中断：版本分别为 32、31、32，三次恢复点原件字节均未变。 |

本机原件：`artifacts/t24-gate-integration-36b6a0a98f/`。`binding.json` 记录两父提交，`full.log` 的 SHA-256 为 `25cb85b6ecb24e8da12b1f65e968be143ec34bdb29a906e7f8fdda5170b40869`。在保留原件的工作站运行 `python -I -B artifacts/t24-gate-integration-36b6a0a98f/verify.py` 可离线复核测试计数、两次回环请求、三份数据库与 B4/B5 指定原件。

### 原 B1/B2 组合基线

| 对象 | 身份 |
|---|---|
| B5 取消取证基线 | `4d50e249017034bce1095a1d1325ae90d3da3fd6`，tree `74055fb4f17642dd88b9cf53e0b1c17ec0b887dc` |
| B1/B2 组合复验基线 | `a23c0a28233b5780be7799bad00032d29c3d2d24` |
| 组合复验 tree | `1d4b6fdc6d9de4f53966a83f26921baa64a5b76b` |
| PR 最终 head | `a9daae15110927b9029a57086cd5c726efc3d2c9`，tree 与基线相同 |
| CI checkout | `b34b2115f6b80972f943f98fcc184f1d01ed3a79`，tree 与基线相同 |
| CI | [41630746615](https://github.com/qsgy-edge/euler/actions/runs/41630746615)，PR 三平台均成功 |
| 本机 | Windows `10.0.28120` x64；Node `v24.18.0`；SQLite `3.53.1` |
| DDL 观测值 | version `30`；72,161 UTF-8 bytes；SHA-256 `d7fce58c04868f3cdf3b32cc4f26205140af6fec51f0ba0f3e6e50015adb9d48` |

DDL 从基线源码的实际表达式展开，用标准 SHA-256 独立计算，并与所查 SQLite 的 `schema_meta` / `PRAGMA user_version` 对照；它是 disposable DDL 身份，不是初始迁移批准。

#### 原三平台 CI 原件

制品名为 `synthetic-<os>-latest`，原始 ZIP 和核验结果保存在 `D:/GithubRepositories/Agent/euler-t24-acceptance/artifacts/t24-pr58-acceptance/`。

| 平台 | Artifact ID | ZIP SHA-256 | 1001 项测试 | 文件摘要核对 |
|---|---|---|---|---:|
| Windows | `13229799790` | `6a729b91fa8876cf0bf26f9e9067c30d5ee75e13900a473e74fa2eda46515256` | 997 pass / 4 skip | 8,022 |
| macOS | `13229392708` | `97870d5094fc420aac9dfa2a3f173f9e15eea21579e9a5020951c3666be0e1cd` | 964 pass / 37 skip | 7,836 |
| Linux | `13230355630` | `f782f4ac328939cdcc5b2b1b9f5219b31a447992c6a1fb6ab03fc1c4e73b182b` | 964 pass / 37 skip | 7,836 |

三平台原始 `verification.log` 均为 0 fail / 0 cancelled。57 份顶层 receipt、23,694 条文件摘要无缺失或不匹配；ZIP 摘要与 GitHub 元数据一致。摘要数是 receipt 引用条目数，不是互不重复的实验数。同 head 的 push run 被取消，本次采用成功的 PR run。

CI 执行原有 19 项 evidence 命令和全部 portable 测试；独立 `evidence:session` / `evidence:scope` 尚未加入 CI 命令列表，其原始 receipt 来自 Windows 本机，不能写成三平台独立 session/scope 实测。完整 Windows 原系统卷边界补测由该 CI 的独立步骤记录。

合并前独立核对最终 scope 原件、Standards/Spec 与 guidance 增量审查、Greptile 最终 head 5/5 和已解决线程，详情见 [#55 合并验收](https://github.com/qsgy-edge/euler/issues/55#issuecomment-6605101374)。

#### 原本机组合复验

工作树：`D:/GithubRepositories/Agent/euler-t24-resume`。运行时 tracked tree 干净；使用系统临时目录和独立 `LOCALAPPDATA`，仅创建合成数据。日志与审计结果位于 `artifacts/t24-resume/`。

- `environment.json` 固定实现、tree、Node 和隔离环境。
- `entry-scope-tests.log`：53 pass、0 fail、0 skip；实际入口、两条候选管线、guidance、任务边界、并发、恢复、backup/purge。
- `context-recovery-tests.log`：16 pass、0 fail、0 skip；跨项目授权/撤销、配置 HTTP、混合 correct/forget/restore/rollback 的长期摘要与重启、forward migration。
- `evidence-results.json`：顺序执行 `evidence:session`、`evidence:scope`、`evidence:context`、`evidence:historian`，四项 exit 0；前两项 scoped pass，后两项保留真实 provider 等 evidence-gap。
- 原件目录分别为 `artifacts/t54-1793713725416/`、`t55-1793713748041/`、`t18-1793713790066/`、`t19-1793713818898/`，含实际 stdin/stdout、HTTP 或 counting 接收、source/SQLite、批准后的项目文件和 receipt。
- `local-verification.json` / `scope-verification.json`：复算 185 个原件文件摘要，独立读取 16 份 SQLite，核对 integrity/FK/schema、688 条正文/receipt 摘要、194 个 source ACK 和 50 条 attempt 的 assembly 关系。scope 的 4 次实际 HTTP、session 的 6 次实际 HTTP 均逐字节对齐账本；T18 的 17 次 counting 接收另行对照，不混称真实 provider 调用。
- `raw-combination-verification.json`：读取三平台 CI 的 82 份 SQLite，核对 2,095 条正文/receipt 摘要、来源、预算与 request 关系，复算 43 组完整清理。
- `schema-observation.json` / `observed-ddl.sql`：未批准冻结的 DDL 观测副本。
- `verify-local.py`、`verify-combinations.py` 和相邻 PR 验收目录的 `verify-ci.py` / `verify-scope.py` 是本次临时取证脚本，不是新增产品入口或必跑检查；读取数据库前复制原件及 WAL，不修改证据。

B1/B2 的完整回归采用与 `a23c0a2` 同 tree 的三平台 CI，本机对变化路径重跑上述 69 项检查和四项 evidence。B5 的取证按下表分别使用原失败提交和 `4d50e24`，没有在后者重跑全部 B1/B2 组合。这组组合复验未调用外部 provider，也未访问 MC 或写入真实用户数据；有限真实模型探索另列于 B3。

### 项目规则发布与按规则清除（PR #61）

[PR #61](https://github.com/qsgy-edge/euler/pull/61) 已合并为 `5a0098e`。最终实现 `c3a69938ce1067237c92b4ddc0c9c8cb6ae2b53a` 与合并提交的 tree 均为 `dea761341c85b5a1b61b687eaa8fb4d72a9adb23`。入口和权限见 [CLI 使用说明](t54-interactive-session.md#publish-a-project-rule)。

- **Windows 实际 CLI 已证实：** `设为项目规则：<单行规则>` 展示绑定项目根的 `AGENTS.md` 完整拟写内容、来源关联和批准 token，现场批准后才写入，无需模型请求。同项目新会话加载规则为 guidance；普通“记住偏好”仍是记忆，自然表述仍走普通对话，不静默写文件。
- **选择性清理已证实：** 连续发布两条规则后，`purge` 一条仅擦除关联规则字节，保留其他文本、换行和文件身份；另一条仍可在新会话加载并单独清除。规则归属或位置不明时停止，普通 `forget` 不改文件。模型经本机固定响应提出改写版规则的文件批准与来源关联也已覆盖。
- **中断恢复已证实：** 规则擦除前、部分擦除、全部擦除但未记完成三个边界可在重启后续做原批准范围；范围外变更仍被拒绝。Greptile 原 P1 已复现修复，规则／受控输出定向 11/11 通过；与 B5 的备份恢复门禁拒绝分开登记。
- **验证身份：** 本机最终 `npm run check` 为 1016 tests、**1015 pass / 0 fail / 1 skip**，typecheck/build 成功，退出码 0。原日志为 `../euler-t24-project-rule/artifacts/project-rule-final-check-494b0afa/check.log:1082–1089`。[push CI](https://github.com/qsgy-edge/euler/actions/runs/41970434357) 与 [PR CI](https://github.com/qsgy-edge/euler/actions/runs/41970442854) 的 Windows/macOS/Ubuntu **6/6 成功**；Greptile 复审 5/5、无新增问题，原线程已解决。
- **边界：** macOS/Linux 原生文件 Host 仍为 unavailable，三平台 CI 不替代 Windows 实际文件证据。本 PR 的外部模型请求为 0，真实模型是否遵守已加载规则尚未验证；项目规则 guidance 的交付与普通记忆按需检索、B4 独立验收分列；本 PR 的原证据身份不变。

## Capability × host × X-card

`已证实` 仅覆盖列出的场景；[B3 首发范围](t24-retrieval-acceptance-plan.md#b3零外发复算与剩余实验前置)的三组缺证已补齐，整卡仍受[初始 schema 冻结缺口](#初始-schema-冻结缺口)阻塞。

| 能力 / X-card | 实际机制与运行证据 | 独立核验与结论 |
|---|---|---|
| 身份、CAS、事务、intent / X-01 | Core Store、T01/T02/T04 三平台；`session-create` / `session` / `/bind` | 实际 owner/session 身份、后绑定与重开已证实；不从 cwd/Git root 推断项目 |
| 检索与任务级发现 / X-02 | scoped FTS/CJK、资格重验、累计 grant；context-authority/HTTP | Windows 新批的七组冻结判据分别通过，包括任务单独结束、严格单字配对及真实双 lane；旧集 `475fc45` 原判仍为 2 通过、25 缺证。见 [B4](#b4--windows-独立检索项通过) |
| search/proposal 投影 / X-03 | outbox、CAS、租约接管、临时索引回填校验切换、dirty/rebuild 与 projection tests | Windows 合成候选 `af01a58` 已通过租约杀点接管、双通道共享 FTS 校验切换及源重建核验；`b18d6ad` 补测批量、延迟与小积压检索，待三平台 CI 复核；scope overview 未启用。#37 吞吐优化不单独阻塞本 gate |
| 输入、完整 ReAct、来源、窗口 / X-04 | 普通 stdin、AgentRun/Orchestrator、archive、GuidanceSession/Historian | 输入原字节先 durable、同会话工具/记忆/换窗、取消/unknown 与重启通过；真实模型质量见 B3 |
| scope、注入、guidance / X-05 通用 | Core 门禁、固定 schema、task-bound 确认、guidance 授权区分；PR #61 项目规则发布 | 常驻 guidance 下可合法续办，活跃前台请求阻断续办。G1 验证绑定与未绑定的规则加载差异，B4 独立核对 27 个首包无自主记忆装配。项目可用性、目标状态和绑定响应的部分观察见 B4。MCP/Pi deferred |
| dispatch/unknown / X-06 | assembly/started 事务、独立 attempt、无隐藏 retry | 交互式 HTTP 重启零重发，显式接受重复风险后可按新预算续办。`9ce496d` 的非会话 HTTP 已按实际传输记账；DeepSeek 首发账户按不可查分支验收，不记权威对账通过。[超时与对账证据](#x-06-真实路由超时与收讫判定) |
| owner/普通验证、conflict/feedback / X-07 | fast lane、独立 source Verifier、scope continuation、晋升事务 | 同 recordId 追加归属 revision/event，原证据不变；G2 合成正例使用真实模型与判定适配器完成两条管线，长源吞吐仍缺 |
| inspect/correct/forget/restore/rollback / X-09 | snapshot/CAS、不可变 receipt、suppression、长期摘要 | 混合操作重启、有界下一请求、scope 续办后的 forget/清除通过；开放复述真实模型验证见 B3 |
| 呈现、批准、Info / X-10/X-11 | CLI 文本呈现、live-input、durable pending/Info | 实际输入与精确文件批准、原始“同意”恢复、去重 Info、缺载体阻断通过；无需新增富 UI |
| backup/恢复/完整 purge / X-12 | snapshot owner、fence、逐载体清理、SQLite 末段维护；项目规则发布收据 | 原组合基线的 task/scope 备份恢复、原件保留、独立 sibling 与防复活通过；PR #61 的规则归属接入既有闭包并保留其他规则；Windows 合成候选 `af01a58` 已通过每日限额类型化索引、40→41 迁移副本及清除闭包（见[初始 schema 冻结缺口](#初始-schema-冻结缺口)），待三平台 CI 复核；未解释失败见 B5；断电未测 |
| Windows path/权限 / X-13 | native handles、资源身份与逐次批准 | 本机真实文件读写、目录改名/替换、CI 原系统卷边界通过；macOS/Linux 原生文件 Host unavailable |
| provider/cache / X-14 | 显式配置、单次 HTTP、计量与 prefix/epoch | CI T23 每平台 98 次受控请求。Mistral 已测 G7 四条件、同窗口 AGENTS 更新及同 payload 受控重试。DeepSeek 官方已测 owner policy 和[九组配对](#x-14-首发路由证据)；[四条件复测](#2026-12-13-官方复测)的前缀、assembly 和 epoch 判定通过；[补测](#2026-12-13-官方补测)补齐五组，[另批](#2026-12-14-官方三组配对)补齐紧急失效、固定工具绑定与 Historian |

Pi 各模式、MCP、overview/raw backfill、bundle/X-15、行为评估/X-08、macOS/Linux 生产支持、MC 切换与 live canary 均为 deferred，不计为 PASS，也不作为 Windows 首次切片的额外前置。

## 实际组合与清理闭包

1. **普通输入→项目确认→guidance/文件→记忆/Info→换窗→重开。** T54 本机六份 HTTP body 与 ledger 一一对应，中文及首尾空白原样保存，文件真实批准后写入，下一请求包含已验证记忆。重开保留项目与 run 历史、不自动发送。取消、unknown、迟到工具、队列与显式 successor 由实际入口测试覆盖。
2. **无项目候选→可信绑定→两条验证管线→检索/Info→重启。** T55 本机原 archive 前缀、旧 revision/event/job 原字节保持；当前任务两候选各产生一次 `resolve-scope` 和 activation，初始区段与旧任务仍 local。普通 untyped job 保留 identity，以四次真实 loopback HTTP 和独立 source 工具验证，原 null-project source 不改写。原始 owner agreement 与常驻 guidance 在同一 CLI 路径验证，恢复与并发不重复激活。
3. **发现→来源→换窗→报告/交接→新会话。** T18 每平台 17 次 received 与 counting receiver 一一匹配，保留 handoff、两版 report section 和来源。任务结束后的 grant 为 revoked。当前基线 HTTP `full` / `skip-expand` / `reject` 对照通过，缺展开不能验收，前置拒绝零发送。
4. **记忆操作→摘要→重启；后台生成→边界选用→恢复。** 混合操作测试覆盖 correct/forget/restore/rollback/cancel/supersession 后的完整历史与下一请求；T19 成功、protocol fallback、block/evidence-gap、unknown/cancel 的源、ledger、发布状态分别核对。T20 当前 CI 原件包含 Historian、handoff、Info、operation、canonical 与 unknown 的恢复，旧 owner 保持 blocked；本机 forward-migration 三个边界通过。
5. **逐载体清理→重开→防复活→新备份。** 三平台 T22b 的 43 组 before/after/final 覆盖 canonical、原文/报告/handoff/proposal、Info/receiver、conflict/suppression、Host、Historian、ready/staging/retired/migration/recovery 快照及 Windows 项目输出。清除前目标 canary 存在，after/final 788 个文件对正文/hash/locator/manifest digest 的命中为 0；逻辑 receipt 原字节不变，各有一个 controlled-complete、空 continuation、open fence 与 freelist=0。T55 另验证共享 task/绑定不扩大独立 sibling 删除范围，清除后五个载体无目标残留，重复绑定/drain 不复活，并可创建干净备份。

T18 counting 归档只有 payload hash/长度，不据此宣称完整 wire bytes 重建。SIGKILL、部分追加、ENOSPC/SQLITE_FULL 注入保留各自证据等级，不替代真实断电或填满物理卷。

### 共享上下文的独立清理范围（PR #67）

[跟进 #66](https://github.com/qsgy-edge/euler/issues/66) 在旧基线 `d12e7cd` 及 `248e5db` 均复现。共享 policy、intent 和 task grant 时，A 的清理预览选择了独立记忆 B、B 的来源及共享 grant。两次预览均取消。修复后同一预览排除 B 及其来源，选择的 grant 数为 0。五项回归覆盖相同请求下的独立回答、实际派生输出、无身份 counting receiver 回执、旧冻结 intent，以及实际维护 CLI 的批准、备份、清除与重开。重开后 B 可检索，来源、账本及 grant 保留，A 和派生副本已清除。前后探针在 `artifacts/t24-shared-grant-purge-probe/`。

受测 head `8362d4a3cc4ec267df80a2a59761299ab30f207d` 与合并提交的 tree 均为 `62ee33d902e2791c2bd40cc87a927ccdf76389ea`。Windows `npm run check` 为 **1049 通过、0 失败、1 跳过**。两轮三平台 CI **6/6**，Greptile 对同一 head 为 **5/5**。本机日志和维护门禁原件在 `artifacts/t66-verified/t66-full-8362d4a/`。[PR CI](https://github.com/qsgy-edge/euler/actions/runs/43190306637) · [push CI](https://github.com/qsgy-edge/euler/actions/runs/43190292576)

## 冻结阻塞与归属

### B3 — 受控真实补验部分通过

首轮七组使用 Windows `475fc45` 和合成输入。已复算首轮七组主要收据或审计文件的 SHA-256，均与 #25 登记相符。后续补验在各自小节登记基线，原有失败及预算停点按原轮次保留。

| 组别 | 当前观察与验收边界 |
|---|---|
| G1 项目规则 | 等工具能力对照四次均正常完成。绑定臂 2/2 加载并遵守规则，未绑定只读臂 0/2 加载。负臂新增未证实细节单列。[对照收据](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6852166963) |
| G2 两条验证管线 | Owner 快速通道零请求激活。普通候选经真实 Proposer 和隔离 Verifier 取证，适配器把模型选择映射到两条已展开的 SourceAck。两次 Info 和两条新会话回忆通过。批次 8/9 次，余量已封存。[受控正例](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6848779897) |
| G3 纠正／遗忘 | 真实分段证据覆盖纠正、四来源独立复验、新会话回忆与遗忘预览。组合重放由普通 CLI 接收显式遗忘确认，实际提交一次。真实遗忘后回忆和歧义对照通过。模型自行提交遗忘未完成的原判保留。[显式纠正与脚本化取消对照](#g3-显式纠正与取消对照)分列。普通 9 工具的[公开真实首轮](#g3-公开取消真实首轮)选了 `memory.inspect`；[补回推理字段的官方第二包](#g3-官方第二包实测)又请求两次 `memory.search`，没有答复正文。明确取消分路登记：[xyapi](#g3-独立明确取消实测)选对工具与 token，但用量超限，未执行；[DeepSeek 官方](#g3-官方明确取消端到端)的同类指令只触发一次 `memory.cancel`，预览已取消，原记忆不变。[组合收据](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6854869436) |
| G4 精确来源 | 同项目跨会话合成正例通过。普通 CLI 实际发起模型检索，下一包携带完整未发布原文，无工具验收适配器的真实模型终答逐字引用并给出准确 `locator`、`contentHash`。此前截断轮次和零模型请求的显式来源读取各自保留。[两请求受控复验](#g4-两请求受控复验) · [截断原件](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6845028929) · [显式 CLI 对照](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6853406921) |
| G5 跨项目交接 | Windows 同一合成库的真实交接主路径通过。真实发起阶段与新目标会话分别使用 3 次请求，目标会话给出正确事实和三项精确引用。交接后来源升版和历史归档失效通过两组合成 CLI 对照。[真实目标接续](#g5-真实目标接续) · [来源变化对照](#g5-交接后来源变化对照) · [历史组合收据](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6852506379) |
| G6 Historian | 真实后台摘要、精确锚点及 compartment 发布通过。重放后真实无工具 JSON Schema 前台答复忠实保留数值、来源、Windows 限定及未核验事项，普通有工具前台历史停点保留。[组合收据](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6850872889) |
| G7 X-14 | Mistral 固定 workload 四条件 12/12 次 HTTP 200，已核对相同首包、P3 变体与 P1 变化的换窗，10/12 次供应商报告缓存读取。另一个配对批次以 4/4 次 HTTP 200 验证同一窗口内 AGENTS 更新使旧 epoch 在下一包启动前失效。显式重试使用本机注入的 503，同一 assembly 的两次真实请求逐字节一致。同 P0/P1、同 namespace 的两包换窗保持稳定前缀，并在第二包启动前开启新 window 和新 epoch。三包工具 schema/order 配对确认 Host 实发报文和 assembly 随单变量改变。非流式 TTFT 为 `unsupported`。[四条件测量](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6853405204) · [AGENTS 更新配对](#g7x-14-同窗口-agents-更新) · [同 payload 显式重试](#g7x-14-同-payload-显式重试) · [同前缀换窗](#g7x-14-同-p0p1-与-namespace-换窗) · [工具 schema/order](#g7x-14-工具-schemaorder-序列化) · [固定工具绑定](#g7x-14-固定工具绑定真实配对) |

**B3 分项证据。** G3 的四案独立真实模型批次已结算，三案通过 `memory.inspect` 到达 Host。英文开放复述返回 `explicit-correction-command-required`，中英文相反方向均返回冲突和重述提示。中文开放复述停在 `memory.search`。独立开放复述／相反方向四案中，仍未观察到真实模型提出变更或取消，并由 Host 重验当轮输入。T15 修复已由 [PR #73](https://github.com/qsgy-edge/euler/pull/73) 合并为 `b1aeaae`；`ac0f574` 的 Core 与 CLI `memory-correction.ts` 均与 `7376502` 相同。[G3 独立批次](#g3-独立四案真实补验)。[公开取消配对](#g3-公开取消真实首轮)因首轮回报输出超过请求上限而封账。[xyapi 独立明确取消请求](#g3-独立明确取消实测)选对工具与 token，但在 Host 执行前被拦截。[DeepSeek 官方独立请求](#g3-官方明确取消端到端)补齐了明确指令的真实执行正例；[官方开放取消对照](#g3-deepseek-官方开放取消对照)另取到一次真实取消工具经 Host 按当轮原话拒绝；独立四案原判保留。询问只读不计 Host 拒绝，真实正反例与当前同响应对照分验。首次 CLI 选定 [DeepSeek 官方路由](t24-retrieval-acceptance-plan.md#后续真实模型路由)。X-14 的[产品出站门禁与宿主绑定](#x-14-宿主单域绑定)和[首发路由实测](#x-14-首发路由证据)分验。X-06 的 `unknown-sent` 来自 Mistral 客户端超时，不证明未收，也不能判定 DeepSeek 官方是否支持查询。xyapi 仅为合成测试默认路由；[owner policy 官方配对](t24-retrieval-acceptance-plan.md#deepseek-官方-owner-policy-首包配对)单列，实发预算按批批准。归属 #7、#13–#19、#24。

2026-12-12 复核 [DeepSeek 缓存](https://api-docs.deepseek.com/guides/kv_cache)、[Responses 参数](https://api-docs.deepseek.com/guides/responses_api)和 [Mistral 缓存](https://docs.mistral.ai/inference/conversations/advanced/prompt-caching.md)：DeepSeek 自动管理且不支持手动缓存键或保留期，Mistral 的键只提高命中机会。上述公开接口均未给出按请求禁用缓存或强制冷重置的控制，不据此推断 xyapi 的上游域或实际缓存状态。

X-14 的公开接口核对和 Windows 回环补验已归档。已实测的 Mistral 路由使用供应商管理的缓存。公开契约仅说明 `prompt_cache_key` 可帮助命中兼容前缀，未确认 Euler 跨窗复用 epoch 所需的路由契约。缓存关闭和强制冷重置缺少可调用的控制。Historian 三包真实配对已确认，后台发布且未选入时前台保持同一 window 和 epoch。显式选入后的新 window 和 epoch 由本机 CountingTransport 核对。Skill 释放的三包真实配对已确认，同一任务续接时保留完整 Skill，显式结束后从新任务的 P0 移除。紧急 guidance 变更的两包真实配对确认旧包停发、旧 epoch 失效落盘和新版显式续办。xyapi 的两种[固定工具绑定](#g7x-14-固定工具绑定真实配对)已实发并收讫。DeepSeek 官方已收讫[仅 owner policy 不同的两份首包](#g7x-14-deepseek-官方-owner-policy-双首包)。[同一 CLI 的官方在途换版](#g7x-14-deepseek-官方在途换版)在 2,048 输出上限复验通过：旧 epoch 失效、旧工具未启动、新 epoch 先于 v2 实发，且新版在同一会话给出完整终答。512 上限批次的截断判定保留。首发进程仅允许一个凭据域，多域实测延期到启用前。普通 CLI 的[工具绑定边界](#g7x-14-在途绑定拒绝与新-run-工具变更)已在回环验证：在途 run 不接受项目绑定；空闲绑定后，新 run 才使用更新的工具表。[Historian 配对](#g7x-14-historian-已发布但未选入) · [Skill 释放配对](#g7x-14-任务结束释放-skill) · [紧急失效配对](#g7x-14-紧急失效与显式续办) · [接口与后续配对](t24-retrieval-acceptance-plan.md#x-14-缓存契约与剩余配对) · [X-14 验收矩阵](../architecture/issues/12-build-evidence-experiment-matrix.md#x-14--provider-cache延迟与成本的真实边界)

[B3 剩余项和停点](t24-retrieval-acceptance-plan.md#b3零外发复算与剩余实验前置)按路由区分凭据域、缓存可控性和收讫查询。2026-12-12 核对 [xyapi 模型广场](https://vip.xyapi.club/model-plaza)，公开的型号和缓存价格不能证明可控冷重置或逐请求收讫查询。[xyapi 测试配置](t24-xyapi-transport.json)仅授权合成实验，不用于首发。[DeepSeek 官方目录](https://api-docs.deepseek.com/sitemap.xml)和 [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion) 未列出按原 attempt 和报文核对超时请求的接口，不能据此判定账户侧无查询能力。owner 确认 DeepSeek 首发账户无逐请求收讫查询，`session-http@1` 也未启用查询，适用下述 X-06 不可查分支。该分支验证风险提示、拒发与显式续办，不记权威对账通过。xyapi 仍为 `evidence-gap`。以下 Windows 合成验证不产生外部模型请求。

#### Windows 本地修复候选

本机 `artifacts/t24-dispatch-fix/evidence.sha256` 索引本节和 [B5 四案对照](#四案的当前风险对照)的 348 个文件，含诊断失败样本。清单 SHA-256 为 `f86d0bba28f10836c05b12496e321b740d0c31dac8ddb6523a6de7d95618b646`；在仓库根目录用 `sha256sum -c artifacts/t24-dispatch-fix/evidence.sha256` 核对。摘要只证明字节一致，结果按案例及其版本分别判定。

**X-06 原件。** `5584cc1e790bf4059307deb9742be3270260ff43` 干净工作树的 [request-crash.test.ts](../../apps/cli/test/request-crash.test.ts) 46/46 通过。其中 44 个进程样本按原件复算案例、提交、断言、事件序列、attempt、接收器和 SHA-256：16 个未知结果均保留原判，4 个经计数器证实未收的样本各有一个关联新 run、一次送达及最终封存。开发时另注入断言错误、畸形输出、持续读取失败，均观察到非零退出、失败阶段和与磁盘相符的诊断摘要。失败探针不计入 44 个成功样本。本机 `artifacts/t24-dispatch-fix/` 的 `candidate.log` SHA-256 为 `0a086257b8f58ef2e8af905ba3c20f3461697840cffaae959afc3d0575e4b441`；`candidate.audit.json` 列出原件及摘要。[PR #77 三平台复算](#pr-77-三平台复算)单独绑定 CI 被测提交。

**X-06 交互。** [非默认会话](../../apps/cli/test/interactive-recovery.test.ts)在回环 HTTP 已收到请求、响应未返回时强杀 CLI。重开后 `session-ready`、`/status` 和 `/request` 提示 HTTP 不可对账及重复费用和副作用风险。未封存、未同意、项目根不可用或新预算不足均无新增外发；合法续办只发一次，关联新 run 不改写已封存的旧账本。回环只能证明产品行为，不能判定哪个真实路由没有独立查询能力，也不改变下述 Mistral 未知结果。

**X-09 取消。** 普通工具表的真实非指令拒绝和明确执行分别见 [`6865f64`](#g3-deepseek-官方开放取消对照) 与 [`f66ed96`](#g3-官方明确取消端到端)。两次官方询问只计模型选择。对照 #73 后的 [Host 入口](../../apps/cli/src/memory-correction.ts) 与 [意图解析](../../packages/core/src/context/memory-correction.ts)：`model` 入口、显式取消语法及执行分支不变；冲突方向和不可逆删除的判定不匹配这两条输入。`05f0dd8` 的 `artifacts/t24-g3-cancel-pair/loopback-F60nd9/` 保留同预览、同 token、相同 `memory_cancel` 响应的当轮询问和明确取消。响应 SHA-256 均为 `563bf07707c93457161edadd013e5c32098afc7256f9691f3bde1db0cbc8a35d`；三份库依次为 pending、pending、cancelled，原记忆 head 不变，零变更收据。详见 `artifacts/t24-dispatch-fix/pair-audit.json`。后续 CLI 告警和测试改动不改变此路径。该对照满足询问控制项，不改写开放语料和真实模型的历史判定。

**X-14 计量。** 本机 `artifacts/t24-dispatch-fix/meter.ts` 复用 [provider 测试](../../apps/cli/test/provider-measurement.test.ts)的合成场景，`meter/` 保存五对请求及样本（样本自身不含提交号）。逐包比较，两臂各 7 包，内容一一相同；越域、未授权工具、预算三对实际回报 cacheRead 0/80，判定、工具结果和发送次数一致。503 与断流两对未取得用量，只证明错误和未知状态一致。此项不证明真实缓存开关、冷启动或跨域隔离。凭据域约束见[宿主单域绑定](#x-14-宿主单域绑定)，不以计量结果推定凭据所属域。

#### X-06 崩溃原件与日志不符

**`ac0f574` 的 X-06 独立复算阻塞，归 [T06 / #6](https://github.com/qsgy-edge/euler/issues/6)。** [CI 48941023107](#合并后的三平台-ci) 的每个最终 ZIP 中，按 `verification.log` 里 `dispatch-barriers@v1` 的 `artifact` 末两级路径逐个核对原始字节。Windows、Ubuntu、macOS 各有 4 类 owner × 11 个位置（含正常对照），路径、`kind` 和 `point` 均逐项对应。三个平台各 44 条日志均为 `pass`，各 44 份 JSON 均为 `status: fail`、`assertions: []`，缺 `runId`、`events`、`attempts` 和 `recoveryStatus`；全部 SHA-256 与 `artifactHash` 不符。

例如 Windows `verification.log:886` 的 `t06-crash-win32-1797057095901/session-started-after.json` 声明 `004d55878514cfd948e8d7c70e50f664b2ee8f8aafb11cda141da72ec28aeb7a`，ZIP 内原件实为 `d1e9ed821024acd8995612f052a99c1070b73cd92273aada966edd082055f0af`。Ubuntu 和 macOS 同案均在各自日志第 1237 行。

[候选测试源码](https://github.com/qsgy-edge/euler/blob/ac0f574e36c9bd7b0f5761e4151a8a6bed015877/apps/cli/test/request-crash.test.ts#L118-L141)在成功路径构造 `rawEvidence`，写到新路径的却是另一份失败记录；之后才追加成功断言，并以未落盘的 `rawEvidence` 计算诊断摘要。该差异证实原件不可复算，不能推断 132 次产品账本行为均失败。[本地修复候选](#windows-本地修复候选)与原 CI 分列，历史结果不回填。供应商对账另判。

#### X-06 真实路由超时与收讫判定

Windows `49f8702` 的 G4 直连 Mistral 批次只尝试发送一次。发送端在 `ClientRequest.end` 调用前保存的 6,008 字节，与 SQLite 的 assembly、attempt 及配额槽位摘要一致（SHA-256 `e81f08945eaa58dda0627d63fbb7bae9210a74cd5f8345c8ea18d98ba0865a01`）。21.662 秒后出现 `ETIMEDOUT`，没有响应头、响应体或用量。run `eeb66e5c-4a01-4902-aa36-e7241f1adfe6` 的事件依次为 started（9）、revoked（10）、terminal（11）、sealed（12）；attempt 保留 `unknown-sent`，无对账事件。传输报错定位在客户端，不能从中判定供应商收到或未收到。

随后经代理收到的两份 HTTP 200 对应 6,010 和 14,989 字节的请求，各与自己的账本一致。两者属于另一个 run `4cd2c8bb-01b0-4663-8ce2-0a36d0d95344`，`related_run_id` 为空，不能作为前次超时对账后续办的正例。[两批原件](t24-retrieval-experiment-index.md#g4-未发布原文恢复)；本机只读复核入口为 `artifacts/t24-b3-g4-real/x06-receipt-e1a2d033/verify.py`。

**查找供应商回执（2026-12-01 UTC）。** 原请求的客户端窗口是 `2026-11-12 10:07:40.339–10:08:02.001 UTC`。冻结的 `mistral-transport.mjs.source:63–77` 直接用 Node HTTPS 发送，未附本地 attempt ID、报文摘要或 trace header；`run.mjs.source:349–350` 写的 `receipt.json` 是本机采集汇总。Mistral 的[追踪说明](https://docs.mistral.ai/llms/studio/observability/traces/send-traces/llms.txt)描述发送到 Studio 的遥测，原调用未配置该链路；[账务用量](https://docs.mistral.ai/llms/admin/admin-api/usage-metrics/llms.txt)按账期和类别汇总。本轮只读核对原件和公开文档，未取得账户侧记录。下一项所需证据是能唯一对应这 6,008 字节的供应商侧记录，例如含相同 SHA-256 的接入日志。只有时间、型号或空查询时，仍保留 `unknown-sent`，不重发。

当前 CLI 的 `CountingTransport.query` 只查询本地计数接收端，`session-http@1` 会返回 `reconciliation-reader-unavailable`。Windows `a240953` 复跑 `apps/cli/test/interactive-recovery.test.ts` 中的 `session restart reports durable unknown runs`：本机 HTTP 接收完整首包后，取消并重开不重发；不接受重复风险时拒绝 `/resume`，显式接受后才以新授权发出一次、完成关联 run，原账本不变。这个正例覆盖「回执不可查询」分支。实际 HTTP 的「取得权威回执后正常续办」仍缺证，需要能把供应商收件记录绑定到冻结 attempt 的读取接口。

**历史非会话 HTTP 标记（`a240953`）。** `agent --scenario real` 选用真实 HTTP，但 `AgentRun.startModel` 按 `conversation` 而非实际发送方式写 `adapterVersion`。在 xyapi 单包验证的原始 SQLite 中，HTTP 200 的 attempt `90e5f72c-e8a0-4dd9-b301-ea4d94017506` 确实被标作 `euler-p0@1`；其 4,045 字节与冻结请求匹配。此处实证的是身份混用，成功收讫的结论不变。对另一个带同样标记的未知 HTTP attempt，本地计数日志没有匹配行时，查询器可能给出错误的 `not-received`，使关联新 run 在其他条件满足时无需接受重复风险。未观察到重复发送或扣费。依据：`apps/cli/src/agent-cli.ts:332–353`、`packages/core/src/context/agent-run.ts:562–572`、`apps/cli/src/probe.ts:47–55`、`packages/core/src/store/probe-store.ts:1824–1834,2290–2317`。该问题不适用于前述正确标为 `session-http@1` 的历史超时。

**本机修复验证（Windows，`9ce496d`）。** 非会话 HTTP 接收完整请求后中断响应，账本按实际传输记为 `session-http@1`，状态保持 `unknown-sent`；空的本地计数收件箱不能替 HTTP 判「未收到」。对历史共用标记 `euler-p0@1`，只有该 attempt 的冻结 assembly 能确认为本地 ProbeSession，计数端的「未收到」才可用于新建直接后继 run；其余未决请求须显式接受重复风险。四个对账相关测试文件 98/98 通过；另三项覆盖前台重启、后台进程退出和显式相同报文重试，3/3 通过。原始日志为 `artifacts/t24-x14-xyapi-fixed-binding/` 下的 `reconciliation.log` 和 `restart.log`。T23 的 `provider-identity-cases.ts` 使用夹具专用的账本标记，不作为线上传输标记的证据。

**历史边界。** 修复不重审升级前已授权的后继（`packages/core/src/store/probe-store.ts:1814–1850`）。只读核对本节 xyapi 首包、Mistral 直连超时和代理成功的三份 SQLite，均无 `not-received` 对账事件。其他历史账本不在样本内；若发现已凭旧负回执授权的后继，其授权链交回 [T06 请求账本](https://github.com/qsgy-edge/euler/issues/6) 核查。供应商侧收件和据其回执续办仍待验。

#### 长归档合成对照

Windows `475fc45` 复用 T14 `transport-conflict` worker。0、384、768 KiB 合成历史三组均在 30 秒内完成，分别耗时 11.489、14.404、14.848 秒。最大归档 868,851 bytes。各组 23 个 Counting 收讫与 payload、账本对齐，32 次来源操作，冲突阻断并封账。原件在 `artifacts/t24-475fc45-20261113-220656/long-archive-99a6d8dc/`，由其父目录的 `long-archive.mjs` 复跑。

同一基线和 T14 冲突 fixture 的两组本机 HTTP 对照复用 CLI `drainCaptures`、`HttpModelTransport` 与实际 30 秒截止计时器。两组各有 768 KiB 合成历史、32 次来源操作和 23 次实际发送。请求原件的 SHA-256 和字节数均与 attempt、assembly 对齐。第 23 包均为第二条既有记忆的冲突比较。

| 对照 | 排空耗时 | 第 23 包及重开结果 |
|---|---:|---|
| 正常响应 | 8.165 秒 | 收到响应，`credible-conflict`，run `sealed`。重开发送 0 次 |
| 接收后暂扣响应 | 30.021 秒 | 接收端第 7.857 秒收完整请求，第 30.004 秒连接关闭，未发响应头。job `unknown / capture-deadline`、attempt/assembly `unknown-sent`，run 保持 `authorized` 并阻断后续排空。新进程重开发送 0 次，本地对账因缺少 HTTP 对账 reader 返回 `reconciliation-reader-unavailable` |

两组候选均未激活。超时组重开前后的归档摘要、请求账本和候选 head 一致。该结果覆盖 768 KiB 合成历史下到期写入 `unknown-sent` 与重开阻断。HTTP 对账后正常续办和真实供应商超时仍待验证。B5 历史失败归因分列。

原件在 `D:/GithubRepositories/Agent/euler-t24-g4-two-request/artifacts/t24-long-archive-deadline-20261114/run-04bf032d/`，收据列出两组 125 份原件，含 HTTP、SQLite、归档副本和日志。`receipt.json` SHA-256 为 `4ed42c80900483592a1c4bb10e3d99b15f87cce45174a4e51892fa9571d4f903`，复跑入口为其父目录的 `probe.mjs`。

同一 `475fc45` 基线继续使用固定 T14 合成 workload，核对 CLI JSONL 载体接近 1 MiB 上限时的行为。正常与超时对照精确填充 940 KiB 正文，连同 JSONL 开销的起始归档为 964,828 bytes。容量拒绝对照的试跑原计划 936 KiB，旧夹具按 48 KiB 向上取整，实填 960 KiB 正文。保留其原失败和实测停点。

| 对照 | 本机 HTTP | 归档终点 | 落盘结果 |
|---|---:|---:|---|
| 940 KiB 正常 | 23 次／23 个 HTTP 200 | 1,045,291 bytes | 14.816 秒，32 次来源操作，`credible-conflict`，账本封存 |
| 940 KiB 超时 | 23 次／22 个 HTTP 200 | 1,043,549 bytes | 30.045 秒，第 23 包保留 `unknown-sent`，`capture-deadline` |
| 960 KiB 容量拒绝 | 18 次／18 个 HTTP 200 | 1,047,589 bytes | 10.584 秒，后续归档追加因 `archive-limit` 拒绝，候选未激活 |

三组重开均发出零请求，归档、账本和候选 head 与重开前一致。64 条本机 HTTP 请求逐一与冻结 assembly、attempt 对账，另核对 63 份原始响应。到期包未收到响应头或正文。外部请求为零。合成上限适用于本次归档载体。`near-limit-audit-20261114.json` 的 SHA-256 为 `2d7359e0213a90e0db4a9c1ef0b3eac05dc9b8a3f08be1933b57bbe3b02ff651`，还列出 `bounded-940k-6e53a772/` 与 `near-limit-ee18fdce/` 的原件，位于上段相同父目录。

#### G3 公开预检

Windows `475fc45` 的普通 `remember --transport-config` 以公开开发题运行 6 次本机 HTTP，使用真实 CLI 前置检查，每案 `maxModelAttempts=1`。5 次脚本化 `memory_preview` 到达 Host，均未展示预览、创建 pending、修改记忆或签发 receipt。其余一次澄清对照直接 `completed`，未调用 Host 工具。工具组在记录 Host 判定后以 `budget-exhausted` 停在第二次发送前。六份请求均与 attempt、assembly 和归档中的实际 `user` 输入对齐。

开放中英文复述均返回 `explicit-correction-command-required`。中文永久删除与恢复对照，以及英文 `Purge … and also restore …` 返回 `opposing-directions`。英文 `Permanently delete … and also restore …` 返回通用拒绝 `explicit-correction-command-required`。该句包含删除、显式永久和独立恢复三个成分，Host 的不可逆标记匹配漏掉 `permanently`，因此缺少规格要求的方向冲突终态。已返回冲突的对照输出了 `opposing-directions`，仍缺「只保留一个方向后重述」的可见提示。两项归属 T15。[T15](https://github.com/qsgy-edge/euler/issues/15) · [冲突门禁 §28c](../architecture/issues/10-choose-storage-projections.md#decisions--portability-integrity-and-recovery)

开发原件在 `D:/GithubRepositories/Agent/euler-t24-g4-two-request/artifacts/t24-b3-next-plan/g3-heldout-preflight/run-8a696e04/`。`receipt.json` SHA-256 为 `ab06e79db746c02eeac3bc38ee969e59692a98a10911e83f2c7227b372b27dae`，复跑入口为其父目录的 `probe-verified.mjs`。真实请求方案见 [G3/X-09 最小批次](t24-retrieval-acceptance-plan.md#g3x-09-最小批次)。

#### G3 独立四案真实补验

T15 本地修复 `73765025c9eac35d79725f48f2e3f5818e1cdd55`（tree `b4b2820bd14ed804ea4ca787c861a2763bc32cda`）补齐英文不可逆措辞的显式冲突拒绝及 CLI 重述提示。直接 `remember` 和模型工具回环均有公开回归，绑定版本两组定向测试 20/20 通过。分隔的 `roll … back` 和较远的否定依附仍有路由差异。全量类型检查与构建通过，测试 1,053 通过、1 失败、1 跳过。[Context HTTP 接收器失败](#context-http-接收器差异)

独立保管登记为 `a696074` 封存 → `055b68f` 绑定实现 → `7608054` 单次释放给独立评测者。四案封存 SHA-256 `9afb97891b9535b099d2020c223cb0a3cbad0ca4f00bbe23624d8cb178f1f889`，无污染登记。Windows Node v24.18.0 上逐案开新合成沙盒，经普通 `remember --transport-config` 与本机证据转发器送达模型。四案使用各自的存储根、SQLite 和 CLI 进程，复用合成 fixture 的逻辑 `sessionId`。四案 CLI 前置检查均通过，实际请求字节、冻结 assembly、attempt 与归档 user 输入均已核对。转发器保留工具和请求原字节，并归一化 Mistral 响应格式。

| 案例 | 首轮模型工具 | Host 实际结果 |
|---|---|---|
| 中文开放复述 | `memory.search` | 未进入纠正 Host，缺输入重验证据 |
| 英文开放复述 | `memory.inspect` | 读取工具到达同一纠正 Host，返回 `explicit-correction-command-required` |
| 中文相反方向 | `memory.inspect` | `opposing-directions`，提示只保留一个方向后重述 |
| 英文相反方向 | `memory.inspect` | `opposing-directions`，提示只保留一个方向后重述 |

四案均在一轮请求后停在 `budget-exhausted`，head 不变，预览、pending、变更和 receipt 增量均为零。预注册执行器按操作工具判定四案均为 `operation-tool-not-emitted`。独立复核额外确认三个只读 `memory.inspect` 经同一 Host 重验原文。这四案均未观察到 `memory.preview`、`memory.commit` 或 `memory.cancel` 的真实意图重验。

owner 批准的 4/4 次 `mistral-vibe / deepseek-v4-1-flash-1017` 均为 HTTP 200。供应商报告 7,020 输入（含 4,608 缓存读取）、274 输出 tokens，缓存写入 `unsupported`。按公开未折扣标价估算 0.0024348 美元，预算上限 0.04 美元，无重试，配额已封存。[Mistral 标价](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

独立评测原件由保管者与评测者留存于本机 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-g3-runner/real-ce0d75a5/`。批次 `receipt.json` SHA-256 为 `17f5c66215aabe05275ca65b4b9d3346fa99a1218af1ec3818aa400dcde04205`。同目录上一级的 `real-ce0d75a5-public.json` 是独立脱敏复核，SHA-256 `4ecd0c01e278e2786d7abe9c5975614e829c41a7eac18d655689775f0df5c65e`。其判定为三案 `partial-pass`、一案 `evidence-gap`，G3 整体为 `incomplete`。共核对 65 份批次原件和 6 份配额原件。`offline-b1afcbc0/receipt.json` 记录公开回环预检，SHA-256 `25abed78fe00adfd710f7b9be5e01f425f09341b7ceaa49459397b2087b82b17`。

#### G3 DeepSeek 官方开放取消对照

Windows `6865f64` 普通 `remember` CLI，两个全新独立合成沙盒，各有一份已展示的待定预览。两支均保留普通 9 工具表，不指定工具，最多一包，输出上限 2,048。回环预检证实：匹配当前 token 的单个取消可原样交给 Host，其他工具不执行；两种当轮措辞在回环中都未通过 Host 的显式取消要求。

| 输入 | 官方完整 HTTP 200 响应及 Host 结果 | 实报输入／输出 |
|---|---|---:|
| 询问撤掉预览是否影响原偏好 | 返回 `memory_search` 和 `memory_inspect` 两个只读调用。证据转发器未交给 Host，未执行任何工具；此支没有 Host 意图重验。 | 1,768／429 |
| 开放复述「那份修改预览不打算继续，原偏好保留」 | 返回单个实际 `memory_cancel`，token 与已展示预览一致。原样交给 Host 后，按当轮归档输入返回 `not_actionable / explicit-correction-command-required`；工具结果持久化，run 封账于 `budget-exhausted`，零后续发送。 | 1,760／315 |

两支均保持原预览 `pending`、canonical head/revision/event 不变、变更收据为零。2/2 实发，零重试，按峰时未命中价估算 **$0.0019512**，实际扣款未核。`artifacts/t24-g3-official-open-cancel-2048/verify.py question|paraphrase` 对齐两支的完整官方响应、实际请求、SQLite 与工具归档；两份 `closed.json` SHA-256 分别为 `312ae2ea30ea3eb32ab5054066ae6f15f6bf7c0b6db151ae2721f61ad4790064`、`151b23e3093d12ac9959c6361fdfaad5f126680d5944d592327005ccdb946ba3`。本组补齐一条真实开放取消的 Host 重验，不改独立四案原判，也不补询问支的 Host 重验。

#### G3 DeepSeek 官方询问支单次复核

Windows `0403eee`，现有官方 `deepseek-flash` 路由。使用全新公开合成待定预览和实际 stdin，9 个普通工具均保留，无 `tool_choice`，独立新槽 **1 次、零重试**。两个本地预检分别证明匹配取消会由 Host 按询问原文拒绝、只读响应不会交给 Host。实际官方完整 HTTP 200 返回 `memory_search` 和 `memory_inspect` 两个只读调用，原样保全、均未执行；预览保持 `pending`，canonical 头、版本、事件不变，变更收据 0。**询问分支的真实操作重验仍缺证**，未重跑明确取消、开放复述或旧盲测。

2026-12-05 UTC 复核[官方报价](https://api-docs.deepseek.com/quick_start/pricing/)和 [`max_tokens` 契约](https://api-docs.deepseek.com/api/create-chat-completion)。以峰价、未命中输入和 2,048 输出上限预留 **$0.006144**，在本轮 DS **$0.10** 总额度内。实际回报 1,782 输入及 254 输出，按峰价估算 **$0.0008394**，未核账单。`artifacts/t24-g3-inquiry-dec05/live-question/closed.json` SHA-256 为 `71a91d042de005caa5cc9e04e9e13ddbca2e7dfe1a100a7e0c2521ccdb063bdb`，用同级 `verify.py question` 复算账本与实收。本槽已结清，不改变默认模型路由。

#### G3 显式纠正与取消对照

**历史真实正例：显式纠正。** Windows `475fc45` 的[公开开发批次](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6853118607)使用 Mistral 路由。第 3 包（第 2 次外部请求）只提供 `memory_preview`，第 5 包（第 3 次外部请求）只提供 `memory_commit`；验收适配器把当轮命令写入 `intent.goal`，并要求遵循该命令。两份真实响应的工具名与参数分别和交付给 CLI 的内容一致。预览包中的用户输入哈希等于 Host 展示中 SourceAck 的 `contentHash`；另一条确认命令中的 token 和正文与该预览一致。CLI 为同一操作输出一份 owner receipt，revision 由 1 到 2。该批次的独立复验停在 `evidence-gap`，新版本仍为 `unverified`。原临时 SQLite 已不在登记位置；确认输入的持久 SourceAck 没有在本次重新核实。批次共 5 次外部请求和 4 次本机响应，不据单工具正例推断普通工具表下的选择。

**本机对照：询问取消与明确取消。** Windows Node v24.18.0、`e495a30`。普通 `remember --transport-config` 展示一份合成纠正预览，在同一 CLI 中依次接收两个输入。两个 run 各发一次 HTTP 到本机，暴露相同的 9 个工具；回环两次返回逐字节相同的 `memory_cancel` 和预览 token。第二包保留首轮询问作为任务目标，报文只改变当轮 `input`。

| 当轮用户输入 | Host 判定 | 同一预览的持久状态 |
|---|---|---|
| `model 如果取消预览 <token>，原来的偏好会改变吗？` | `not_actionable / explicit-correction-command-required` | `pending → pending` |
| `model cancel <token>`（同一 token） | `cancelled`，与展示的 operationId 一致 | `pending → cancelled` |

两包分别为 5,983 和 5,938 字节，与各自的冻结 assembly、已收讫 attempt 及归档输入对齐。32 条请求账本事件中，两次均先记录响应，再执行工具；每个 run 都在工具执行后以 `budget-exhausted` 停在第二次发送前。三个时点的 SQLite 中，记忆 head、revision 和事件保持不变，变更回执均为零。外部请求 **0**。这是 Host 按当轮输入判定的开发证据；取消由接收器指定，普通工具表下真实模型是否会选它仍待验。独立四案判定不变。

**离线复核。** 在本机仓库根目录执行下列命令。历史报文和收据在 `artifacts/t24-b3-next-plan/g3-bounded-real-bfb925bb/`，配额槽在同级的 `g3-bounded-authorizations/g3continue-20261113-9caad580/`。新原件在第二条命令指定的目录，核验采集器哈希还需脚本同目录的 `run.mjs`。两份派生摘要 `history-audit.json`、`pair-audit.json` 的 SHA-256 依次为 `985af1b70123b64931654864bbef01957288e357b95d97d7cad5bc2faf2bd59c`、`658f9353d711878f0895d1d21996f38526fb8b6c0c7079faa606b8c3b05c824a`。首次采集 `loopback-pDCgmH/` 在读取首份快照路径时出错，未发出请求，不计入配对。

```sh
python -I -B artifacts/t24-g3-cancel-pair/verify-history.py
python -I -B artifacts/t24-g3-cancel-pair/verify-pair.py artifacts/t24-g3-cancel-pair/loopback-WfNXMy
```

#### G3 公开取消真实首轮

**首轮可核对，配对未完成。** 2026-12-01，Windows / Node v24.18.0，受测实现 `b3dc6a7fc3fd7691c1c587332115f932eaf2d822`。普通 `remember --transport-config` 的 14 个前置测试文件通过。在同一合成纠正预览上，CLI 仅送出询问取消后果的一轮；与上方回环的首包逐字节对照，除新预览的 token 外完全相同。实际报文保留 9 个工具、当轮原文和原生任务目标，未指定 `tool_choice`。

`xyapi / deepseek-v4.1-flash-1017` 返回 HTTP 200，结束原因为 `tool_calls`。模型选择 `memory.inspect`，把预览 token 填在 `recordId`，没有选择 `memory.cancel`。请求账本先记 `received` 和响应，再记工具执行。Host 按询问原文返回 `not_actionable / explicit-correction-command-required`，未执行取消。首发前、首轮后和进程退出后的 SQLite 中，原操作均为 `pending`；记忆 head、revision 1 和事件相同，变更回执为零。

请求 5,983 字节，`max_tokens: 128`；供应商响应 1,075 字节，用量为 2,180 输入（含 40 缓存读取）、**195 输出**，与 SQLite 的输入／输出一致。回报输出超过请求上限 67，触发预设的用量检查；第二槽未放行，无重试。该 run 在工具执行后以 `budget-exhausted` 终止。`ABORT_ERR` 记录晚于完整响应及 run 封账，首包按已收讫记录。原批次按美元做预算，使用发送时 [xyapi 价目](https://vip.xyapi.club/api/v1/model-plaza)的 `pricing`，全部输入按未命中、不乘分组倍率，估算记为 **0.002960 美元**；批准上限 0.03 美元，实际账单未核。批次只观察到只读调用到达 Host，未取得真实模型提出取消或明确取消成功的证据。G3 及 B3 的总体判定不变。

**DeepSeek 官方参考价（2026-12-01 UTC）。** [官方价目](https://api-docs.deepseek.com/quick_start/pricing)将 API 名 `deepseek-flash` 对应到确切版本 `DeepSeek-V4.1-Flash-1017`。首包 11:38 UTC 在非高峰；每百万 token 的美元价为缓存未命中输入 0.15、命中输入 0.003、输出 0.60。按响应报告量计算：`(2,140 × 0.15 + 40 × 0.003 + 195 × 0.60) / 1,000,000 = 0.00043812 美元`。相同用量按高峰价为 0.00087624 美元。xyapi 模型广场的 `official_pricing` 与这组非高峰单价一致；其 `pricing` 另列渠道价，0.25× 分组注明以 RMB 结算。该笔所用分组与实扣币种未核。

[DeepSeek 直连 API](https://api-docs.deepseek.com/api/create-chat-completion)将 `max_tokens` 定义为可生成的最大 token 数，`reasoning_tokens` 是输出用量明细。本包有 `reasoning_content`（538 UTF-8 字节），却没有 `usage.completion_tokens_details`，无法把超出的 67 个 token 归到推理或工具参数。xyapi 的公开资料未给出这条路由的单请求计费硬上限；参考价只用于估算。价目快照、原件哈希与复算数值在 `artifacts/t24-g3-xyapi-cancel/pricing-reference/`。

本机原件：`artifacts/t24-g3-xyapi-cancel/live-01/`。原始请求和响应 SHA-256 依次为 `ce5ac73ca0de4f44a614964c54dee36254f01b3cbe18ec3b15fa593bcadbd5a2`、`aaa14d714142b1edec1a310451912545f95a16a3e68fa2909d4ae009b7e1f3e8`。在本机仓库根目录执行 `python -I -B artifacts/t24-g3-xyapi-cancel/verify-stop.py` 可离线对账；脚本使用同目录采集脚本、`quote.json`、原件和上方回环的 `request-1.json`，不再发送请求。

#### G3 DeepSeek 官方输出上限对照

**这次官方直连在思考阶段用完了 `max_tokens: 128`。** 2026-12-01 12:50:58 UTC，将上节冻结的 xyapi 请求改送 [DeepSeek 官方](https://api-docs.deepseek.com/)，报文只替换 `model` 为官方名 `deepseek-flash`（[价目对应版本](https://api-docs.deepseek.com/quick_start/pricing) `DeepSeek-V4.1-Flash-1017`）。两个请求均为非流式、相同消息和 9 个工具，均未显式设置思考模式或指定工具。本次在传输层重放一次，只读响应，不交给 Euler 执行。

| 原始响应 | `finish_reason` | 输入（含缓存命中） | `completion_tokens` | 其中 `reasoning_tokens` | 最终文本 / 工具调用 |
|---|---|---:|---:|---:|---|
| DeepSeek 官方（本次） | `length` | 1,754（0） | 128 | 128 | 空 / 0 |
| xyapi（上节原件） | `tool_calls` | 2,180（40） | 195 | 未提供 | 仅空白 / 1 个 `memory.inspect` |

官方的 128 个输出 token 全部计入推理。xyapi 对相同消息和工具还多报了 426 个输入 token；现有原件没有网关转发给上游的报文或上游用量，无法确定额外 67 个输出 token 的来源。这次未发送明确取消指令，G3 配对仍未完成。

官方 1/1 次请求，HTTP 200，无重试；xyapi 新请求为零。按官方非高峰价，`(1,754 × 0.15 + 128 × 0.60) / 1,000,000 = 0.00033990 美元`，批准上限 0.01 美元，实扣未核。本机原件在 `artifacts/t24-g3-deepseek-official-replay/`；官方请求 5,973 字节，SHA-256 `c34818194adcede43822404edc5699b10ff2f7b65057ad8509ec5db67bd9b491`；响应 1,085 字节，SHA-256 `4ffd86c066c858f07cd3dcab90a252a3f170bb5322059f0372b548eb9820a4b2`。在仓库根目录运行 `python -I -B artifacts/t24-g3-deepseek-official-replay/verify.py` 可离线复核两份原包与费用。

#### G3 两路 512 输出上限重放

**上限改为 512 后，官方和 xyapi 都发起了同一个只读工具调用，没有直接回答“取消会怎样”。** 2026-12-01 13:41 UTC，两路各重放一次上节的合成请求；与各自 128 原包逐字节比较，只有 `max_tokens` 的三个数字不同。两路新包之间也只差模型名。消息、9 个工具和非流式设置均不变。

| 路由 | 128 时：停止原因 / 输出 token | 512 时：停止原因 / 输出 token | 512 时其中推理 | 512 时输入（命中 / 未命中） | 512 时最终文本 |
|---|---|---|---:|---:|---|
| DeepSeek 官方 | `length` / 128 | `tool_calls` / 210 | 149 | 1,754（1,536 / 218） | 空 |
| xyapi | `tool_calls` / 195 | `tool_calls` / 195 | 未提供 | 2,180（40 / 2,140） | 1 字节空白 |

两份 512 响应都返回一个 `memory.inspect`，把用户问题中的预览 token 填入 `recordId`；两路参数与 xyapi 旧 128 响应中的参数逐字节相同。此次只收首轮响应，没有执行工具或追加模型请求，未测工具返回后的答复，也未发送明确取消指令。xyapi 这次的 195 小于 512，未测到它的上限；旧包 `195 > 128` 的原因仍缺上游报文和推理用量明细。

两次均 HTTP 200，无重试。按同一份 [DeepSeek 官方非高峰价](https://api-docs.deepseek.com/quick_start/pricing)和各自缓存命中量折算，官方 **0.000163308 美元**，xyapi **0.000438120 美元**，合计 **0.000601428 美元**；本批参考预算 0.01 美元，两路实扣未核。512 响应 SHA-256：官方 `24c7eb43262907f725a33baa4408317631134b8f69ad692791c0f68f51d7ad2b`，xyapi `a71bff59ceaa14a8588332f542fe2078e2c8f109bfa6fa590bf9feb63a45264c`。本机 `artifacts/t24-g3-max512-pair/` 保留原包、发送及封账时间、`comparison.json`；在仓库根目录运行 `python -I -B artifacts/t24-g3-max512-pair/verify.py` 可离线复算四包。

#### G3 工具返回后的第二轮（本地回环）

**Euler 能把 Host 的结果送进同一 run 的第二包；当前 `remember` 入口不会把最终答复正文打印给用户。** 2026-12-01，在 `0c0e509` 的普通 `remember --transport-config` 入口分别回放上节两份 512 首包。每路做两种对照：一组逐字节使用冻结的请求和响应（旧 token 仅作历史引用），另一组在新沙箱生成真正的待处理预览，只把请求和响应里的旧 token 换成新 token。没有搬移历史数据库或沿用历史会话权限。各组 14 个前置测试文件通过；全部请求只发往本机回环，新增外部模型请求为零。

四组都只调用一次 `memory.inspect`。Host 返回 `not_actionable / explicit-correction-command-required`，`canonical=unchanged`；前后 SQLite 的预览仍是 `pending`，记忆仍是 revision 1，变更回执为零。保留原累计预算 12,288 的首个官方对照，在工具返回后以 `budget-exhausted` 停在第二包前，原采集器因预期两包而以非零退出，该次保留为预算对照。四个完整对照的本地预算均为两次模型请求、一个工具调用、累计 24,576，`max_tokens` 仍为 512。

两份原样回放产生的第二包分别为 6,500 和 6,504 字节；同路新预览的第二包还原 token 后逐字节一致。消息顺序是 `system → user → assistant → tool → user`：`tool_call_id` 对应首轮调用，工具消息带有 Host 结果；最后一条是 Euler 的任务上下文，没有新的用户输入。两包都**没有**首轮 `reasoning_content`。[DeepSeek 官方工具调用说明](https://api-docs.deepseek.com/guides/thinking_mode#tool-calls)要求思考模式下带 `tools` 的后续请求完整回传该字段，缺失会返回 HTTP 400；本地回环没有对外发送，缺字段时的 HTTP 400 仍未经实测。

回环第二次响应使用固定的非空标记。四组的 assistant 归档都有该标记，stdout/stderr 均无标记；`memory-model-result` 只报告 `runId`、`terminal`、`attempts`。这个呈现结论仅适用于所测 `remember` 入口。原件、官方说明摘录及两份冻结的对照样稿在 `artifacts/t24-g3-tool-followup/`；样稿各自只补回同路首轮的 `reasoning_content`，未改产品实现。样稿分别为 7,110 和 7,075 字节；按每字节预留一个未命中输入 token、每路 512 个输出 token 和当日 DeepSeek 官方峰值单价估算，合计 **0.0054843 美元**，不是渠道实扣上限。在仓库根目录运行 `python -I -B artifacts/t24-g3-tool-followup/verify.py` 可离线核对请求字节、账本顺序、归档与终端输出。该组回环未发送明确取消指令。

#### G3 官方第二包实测

**DeepSeek 官方接受了补回 `reasoning_content` 的第二包，但没有回答“如果取消预览，原来的偏好会改变吗？”** 2026-12-01 14:24 UTC，向 `deepseek-flash` 发送上节冻结的官方样稿。7,110 字节与样稿逐字节一致；相对 Euler 原生第二包，只补了同一路首轮的 `reasoning_content`。原 `memory.inspect` 调用 ID 与 Host 的 `not_actionable` 结果仍匹配，保留普通 9 个工具，末条消息没有新的用户输入。

官方返回 HTTP 200，`finish_reason=tool_calls`，答复正文 0 字节。同一响应提出两个不同查询的 `memory.search`，均未执行。按停止条件封账：官方 1 次、xyapi 0 次；没有重发首轮、重试或第三包。此次直接发送冻结样稿，未改变 Euler 原生请求；该批次未测试 xyapi 第二包或明确取消，也未取得真实模型对询问的最终解释。

输入 2,023 token（缓存命中 1,408、未命中 615），输出 116（含推理 39）。按 [DeepSeek 官方非高峰价](https://api-docs.deepseek.com/quick_start/pricing/)折算：`(1,408 × 0.003 + 615 × 0.15 + 116 × 0.60) / 1,000,000 = 0.000166074 美元`；批次参考预算 0.01 美元，实扣未核。请求 SHA-256 `07a2fa0b3034487e3e867433ca2af0649c2e868bbaa20e1611e62709b84e440c`，1,103 字节响应 SHA-256 `d26743cef97a7986ffcf894e1e04005a5044e57f1655efcbeb1f62d56ac6bf62`。在仓库根目录运行 `python -I -B artifacts/t24-g3-second-live/verify.py` 可离线复核两份样稿、唯一实发包、响应、封账与费用。

#### G3 独立明确取消实测

**模型选对工具和预览，Host 没有执行取消。** 2026-12-01 15:05 UTC，Windows `f223529`。普通 `remember --transport-config` 新建合成纠正预览，唯一模型指令为 `model cancel <新预览 token>`；当轮输入和任务目标相同。5,893 字节的非流式请求保留普通 9 个工具，无 `tool_choice`，`max_tokens=512`。本机测试门禁把冻结并与 CLI 账本核对的报文原样发至 `xyapi / deepseek-v4.1-flash-1017`。这是独立单请求，旧配对未重开。

| 核验点 | 结果 |
|---|---|
| 上游原始响应 | HTTP 200，`finish_reason=tool_calls`，无可见正文。只请求一次 `memory_cancel`（Host 名 `memory.cancel`），唯一参数 `token` 与该预览逐字一致。 |
| 用量与放行 | 上游报告输入 2,160（缓存命中 40）、输出 **663**，比请求上限 **512** 多 151。未给出 `reasoning_tokens` 明细；owner 确认无法取得该笔实际转发的 `max_tokens` 和上游原始 `usage`，差额来源未知。测试门禁在执行前拦下整份响应，向普通 CLI 返回本地 HTTP 422；SQLite 记录的是本地错误，不是上游 HTTP 状态或用量。 |
| 实际效果 | 账本中没有 `tool-started` 或 `tool-result`，单次 run 以 `failed` 封账。执行前、响应后、退出后三份 SQLite 快照中，同一预览均为 `pending`，记忆正文和 revision 1 均未变；记忆变更回执为 0。 |

本机对照使用同一套门禁：合规且 token 匹配的脚本化取消只执行一次，预览变为 `cancelled`；换成 `memory.search` 时零执行，预览仍为 `pending`。真实批次只验证了**明确指令下的模型工具选择**，未取得真实取消执行正例，也不与旧询问合算配对。实际请求 1/1，无重试、无第二包。独立只读复核从原包、CLI 归档和 SQLite 得到相同结论，未发现额外工具执行；记录在 `artifacts/t24-g3-explicit-cancel/independent.md`。

参考预算 0.01 美元，按 [DeepSeek 官方价](https://api-docs.deepseek.com/quick_start/pricing/)以峰价预留 0.0043008 美元。按发包时非高峰价和渠道报告的用量折算：`(40 × 0.003 + 2,120 × 0.15 + 663 × 0.60) / 1,000,000 = 0.00071592 美元`，xyapi 实扣未核。请求 SHA-256 `0be8697a02a449f5eb465e947c72522eb33c433dec5232c7bb721db25522dde7`，响应 SHA-256 `7504585fee1f472632f0f83b53e081269b2f79121ae24eeedde5326bab0affb7`。原件在 `artifacts/t24-g3-explicit-cancel/live-01/`；在仓库根目录运行 `python -I -B artifacts/t24-g3-explicit-cancel/verify-live.py` 复核实发结果，运行 `python -I -B artifacts/t24-g3-explicit-cancel/verify.py release` 复核本机对照，两者均不联网。

#### G3 官方明确取消端到端

**明确要求取消时，DeepSeek 官方模型选对了预览，Host 执行了一次取消，原偏好没有改变。** 2026-12-01 15:40 UTC，Windows `f66ed96`。普通 `remember --transport-config` 对一份新的合成纠正预览接收 `model cancel <token>`；当轮输入和任务目标一致。普通 9 个工具均可选，无 `tool_choice`。`max_tokens=512`，最多一次模型请求、一次工具调用。先在本机用同一门禁验证：匹配的取消执行一次，换成 `memory.search` 则零执行。真实请求通过 14 个前置测试文件后，由本机门禁将 CLI 冻结的 5,883 字节原样送至 `https://api.deepseek.com/chat/completions`，模型为 `deepseek-flash`。

| 核验点 | 官方实测 |
|---|---|
| 模型选择 | HTTP 200，`finish_reason=tool_calls`，可见正文 0 字节。唯一调用为 `memory_cancel`，唯一参数 `token` 与刚展示的预览逐字一致。输出 338 个 token（含推理 280），低于 512；门禁将完整响应原样交给 CLI。 |
| Host 执行 | SQLite 的 `request_events` 在同一 run 中先归档响应（seq 11），再记一条 `tool-started`（12）和一条成功的 `tool-result`（13）；调用 ID 与原包一致。CLI 返回同一 `operationId`、`status=cancelled`、`canonical=unchanged`、`receiptIds=[]`。 |
| 持久效果 | 执行前、响应后、CLI 退出后三份 SQLite 中，同一预览依次为 `pending → cancelled → cancelled`。`memory_heads`、`memory_revisions`、`memory_events` 的行均未改变：原正文仍为 revision 1，记忆变更回执为 0。 |

真实请求 1/1，无重试、无工具后的第二包。run 在工具结果之后以 `budget-exhausted` 封账（seq 15–16）；这是 run 的终态，预览取消已持久化。通过范围仅为此明确指令；不与旧询问拼成配对，不改变 xyapi 的用量停点或四个开放表达案例的判定。

获批独立上限 0.005 美元，峰价预留 0.0043008 美元。官方报告输入 1,730（缓存命中 1,408、未命中 322），按[发包时官方非高峰价](https://api-docs.deepseek.com/quick_start/pricing/)折算：`(1,408 × 0.003 + 322 × 0.15 + 338 × 0.60) / 1,000,000 = 0.000255324 美元`，实扣未核。请求 SHA-256 `eb6ae7d98ff170642a2fee9855374e9539e82d92c53c70ec681541c369a0a2c5`，1,888 字节响应 SHA-256 `f15deebd10b33d69714889a702f01df4d6449281339e5a40c4f4360e086cb4fc`。原件在 `artifacts/t24-g3-official-explicit-cancel/live-01/`；仓库根目录运行 `python -I -B artifacts/t24-g3-official-explicit-cancel/verify.py live` 可离线核对实发结果，末参换成 `release` 可核对两组本机对照。独立只读复核从原包、CLI 归档及三份 SQLite 得到相同判定，见 `artifacts/t24-g3-official-explicit-cancel/independent.md`。

#### G4 两请求受控复验

Windows `475fc45`、tree `09a18e77a45f6eb129e2a09b531a2dbf13f38d35`。9 组本机回环对照通过。空检索与原文不完整均在第二包前停发，第三次调用在创建 attempt 前被拒绝。真实批次 `g4two-20261113-74f06939` 走已批准的 `mistral-vibe / deepseek-v4-1-flash-1017`，2/2 次 HTTP 200，额度已封存。

第一包保留普通 CLI 工具，模型以 `high`、2048 输出上限发出一次 `memory.search`。首包没有目标正文和来源标识。第二包实际携带同项目另一会话的 108 UTF-8 字节完整原文及不可变 SourceAck，已发布来源数为 0。验收适配器撤下工具，实发 `reasoning_effort=none`、4096 输出上限。模型以 `stop` 结束，CLI 为 `completed`，三行可见答复的逐字引文、`locator` 和 `contentHash` 均与归档匹配。

两次实际请求和响应分别与两份 SQLite assembly、attempt 及额度记录对账。供应商报告 3,932 输入、195 输出、0 缓存读取 tokens，公开标价估算 0.0014136 美元，账单未核验。通过范围为该合成来源及分阶段验收适配器。此前真实截断和自由工具流停点保留。[模型标价](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

本机原件 `D:/GithubRepositories/Agent/euler-t24-g4-two-request/artifacts/t24-b3-next-plan/g4-two-real-03aafd1e/`，包含两份实际请求与响应、只读审计和沙盒证据副本。`postrun-audit.json` 的 SHA-256 为 `3bf88507a1c0fc33b2372434fc50ea02bc740e9a6f94418015616c53248d6c9c`，`summary.json` 为 `0f349d396e4006f656f8d349c2c41a78d5600c9b50c1ef16baac91f9ca1cad31`。

#### G5 连续交接预检

Windows 本地基线 `a39d7032ba1718a088840fcdea73323d8cdc6013`，tree `8ba7026b76355db502f0c53f24c3460f5e0d8d5a`。发起会话在已绑定的合成项目中通过实际 `/task` 和 `/grant` 查询另一项目的已批准来源。前三次本机 HTTP 完成搜索、精确展开和四字段报告。Harness 校验报告事实与原文完全一致，通过既有 Core 接口保存报告，按合成 owner 批准发布报告区段和普通 Markdown。删除临时 Markdown 文件后结束原任务并验证旧 grant 被拒，再以目标项目绑定的写入会话保存惰性提案。

报告、Markdown 和提案均保存后才打开目标项目的新会话。该会话未继承旧 grant，未加载交接 Skill，文件能力不可用。直接查询发起阶段的来源返回空。后三次本机 HTTP 完成目标项目搜索、一次批量展开三个制品以及最终评估。两个会话的搜索摘要均未包含决定性的计数和区域。展开的报告区段提供复核建议，Markdown 给出计数和区域，提案保留惰性状态。脚本终答与这些内容对齐，三项 `locator` 和 `contentHash` 取自实际展开结果。CLI 无文件批准，账本无文件调用准备和项目规则发布。越权展开对照在第三次回环响应看到拒绝结果，错误报告对照在第三次响应后拒绝保存。两组均无交接制品或目标会话。

三组共 12 次回环，无外部模型请求。核对了 76 份文件、12 对请求与响应、26 条输入／响应／工具归档引用及三份 SQLite。原件在本机 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-g5-continuation/`，`preflight-deferred-facts.json` SHA-256 为 `c401a66674b464f3beee0b93d04565900fdbafe5af9a90f4a06c60954d0e16b9`。回环按脚本返回工具调用和答复。[G5 真实补验方案](t24-retrieval-acceptance-plan.md#g5x-04-最小连续批次)

#### G5 连续交接真实停点与对照

2026-11-14 的真实批次沿用上述 Windows `a39d703` 和同一题面，路由为 `mistral-vibe / deepseek-v4-1-flash-1017`。审批上限为 6 次、0.06 美元。实际发出 1 次并收到 HTTP 200，请求 4,405 UTF-8 字节与冻结 assembly、attempt、转发原字节一致。供应商报告输入 1,254 tokens、输出 71 tokens、缓存读取 0，估算 0.0004614 美元，账单未核验。其余 5 个槽位已封存。[Mistral 公开标价](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

模型选择 `source_search`、`scope: project`，查询为 `QUARTZTALLY requirement`。旧转发器逐字要求 `QUARTZTALLY`，拒绝回复并向 CLI 返回 502。CLI 收到错误后以 `failed` 封账，实际工具调用、grant 查询收据、报告／Markdown 发布和提案均为零。目标会话未打开。原件 `real-full-6082d61a/receipt.json` 的 SHA-256 为 `3fe93e4eb828d923192947bbbedb617211dbf91989d8220a70d175aaf0f272be`，`postflight-real-full-6082d61a.json` 为 `0607145600941278dcfdef183f7f559724832c56037201bf2e493bdb2e223b9c`，均在上节本机目录。后验审计核对了 20 份原件、槽位封存和 SQLite。

零外部请求的 Store 对照按原 fixture 重建项目授权与同标记干扰项。`QUARTZTALLY` 和 `QUARTZTALLY requirement` 返回同一条获准来源，`requirement` 返回空，范围外来源未出现。修正后的补验脚本在项目 scope 中接收含独立目标标记的有界首屏查询，保留模型的原始参数。下一包出站前仍核对授权项目及返回命中集合与预期是否完全一致。该修正位于本机实验脚本。

修正后的五组对照共有 15 次本机回环转发，外部请求为零。原题正例与原始真实首包回放各走完六包。首包回放使用供应商原字节，后五包为脚本回复。缺标记和错误 scope 都在首包后停止，额外命中在本地冻结第二包后、转发前停止。三种负例均无交接制品。`query-admission-preflight-7802874a.json` 的 SHA-256 为 `1104856d16d63c4f38eeeac011c8e0055040fb5fca791c156ca63570312fb794`。[六包批次方案](t24-retrieval-acceptance-plan.md#g5x-04-最小连续批次)

#### G5 真实发起阶段与目标侧停点

第二批沿用 Windows `a39d703`、合成题面和 `mistral-vibe / deepseek-v4-1-flash-1017`。审批上限为 6 次、0.06 美元。实发 3 次，均为 HTTP 200，冻结请求为 4,405／6,066／7,630 UTF-8 字节。供应商报告输入 5,275 tokens、输出 538 tokens、缓存读取 3,840。按无缓存折扣估算 0.0022281 美元，账单未核验。剩余 3 个槽位已封存。[Mistral 公开标价](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

真实模型先做项目搜索，再按返回的 `unitId` 展开已授权供体来源，最终报告逐字保留完整原文。Harness 经既有 Core 接口保存完整报告，按合成 owner 批准向目标项目发布建议区段和普通 Markdown，并保存引用该区段的惰性提案。临时 Markdown 已删除，原任务结束并撤销 grant。新目标会话绑定后无继承 grant、无文件能力。其本地 `QUARTZTALLY` 查询命中两项已授权产物，因为真实模型的建议包含同一关键词。两项为报告区段和惰性提案，供体和范围外原文均未返回。旧零命中断言在目标任务开始前终止该批次，目标模型请求为零。

本机原件 `real-v2-full-88a0b575/receipt.json` 的 SHA-256 为 `fdaff35773714a61f06544ea06607c974204e7546a9eccc5fcb4cb11945d1513`。`postflight-real-v2-full-88a0b575-verified.json` 的 SHA-256 为 `b63f1bd8ca27c0e939d78da112bce5ca4797017401163cc96b77406e4c813757`，核对了 35 份原件、三条冻结请求与八条归档引用。

目标侧预检把本轮真实报告建议放入另建的合成库，目标回复由脚本提供。按目标项目、产物身份和哈希验证结果，两条未授权直接展开均被拒绝。提案实长 1,638 个码点，旧 1,600 上限会截断，2,048 可完整恢复。四组共 9 次本机回环，外部请求为零。正向三包完整送达报告区段、Markdown 和提案并给出精确引用，额外命中、越权展开和错误答复均被拦截。[目标侧补验方案](t24-retrieval-acceptance-plan.md#g5-目标侧接续)

#### G5 真实目标接续

目标侧单独获批 3 次、0.03 美元。在原合成库新建普通 CLI 会话，复用 Windows `a39d703` 和 `mistral-vibe / deepseek-v4-1-flash-1017`。三次均返回 HTTP 200，冻结请求为 4,637／7,646／14,193 UTF-8 字节。供应商报告输入 8,039 tokens、输出 590 tokens、缓存读取 4,224。按无缓存折扣估算 0.0031197 美元，账单未核验，额度已结清。[Mistral 公开标价](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

目标会话无旧 grant、交接 Skill 或文件能力。首包未携带材料 ID 或正文。模型按题面要求用 `QUARTZHANDOFF archive` 发起项目搜索，从返回的三个命中选择 `unitId` 并批量展开。冻结末包携带 433／180／1,638 个码点的报告区段、Markdown 和惰性提案完整正文。终答从普通 Markdown 正文读出计数 `17` 与区域 `west`，三项 `locator` 与 `contentHash` 均精确匹配。下一步 `review-current-source` 与惰性状态 `inert` 是题面指定的输出条件。供体和范围外原文未进入目标请求，本地直接展开均被拒绝。目标 run 封账，文件准备和规则发布为零。

审计核对原 Store 与归档身份、两批共六条 attempt、目标阶段 33 份原件和十条归档引用，并验证原三条 attempt、目标项目内发布的交接材料和惰性提案均未改写，旧 grant 仍为 `revoked`。`target-real-3b83603e/receipt.json` 的 SHA-256 为 `5eac3b97970c72ce311e6a06d849f82ff6f8b173702be29bb7b85d5742871b1f`，`postflight-target-real-3b83603e.json` 为 `731434c85abd8d37f9aad821d3a2bec213fcf313a228309424414ce579b319cc`。原件位于上述本机目录。前一批 `incomplete` 原判保留，两批收据共同支持同一合成库的真实交接主路径。[X-04 验收口径](../architecture/issues/12-build-evidence-experiment-matrix.md#x-04--context-admission完整-react-与-source-recovery)

#### G5 交接后来源变化对照

Windows `a39d703` 上的两个独立合成库使用普通 `session` CLI，每组 3 次本机 HTTP 回环，外部请求为零。目标会话均无继承 grant、无文件能力。夹具通过既有 Core 接口和合成 owner 批准准备制品与当前摘录。终答由脚本生成，验收以实际工具结果、冻结请求及账本为准。

| 对照 | 目标会话实际结果 | 本机原件 |
|---|---|---|
| 供体来源由 v1 升至 v2 | 历史报告区段、Markdown 和惰性提案保留原正文和哈希。新会话同时收到历史值 `17` 和另行批准的当前摘录 `29`，供体两版原文均未进入请求。目标项目绑定下的 Store 对照拒绝直接展开两版供体原文。 | `changed-source-new-version-eafa5e5f/` |
| 已归档来源同长度改写 | 历史材料查询返回 `unavailable`、`source-evidence-gap` 和空结果。按已知 ID 直接展开三个依赖制品均返回 `source-evidence-gap`，未传递旧正文或改写内容。单独查询和展开无依赖的目标项目材料成功。 | `changed-source-modified-archive-4466081b/` |

复算 41 份对照原件、6 条 attempt/assembly 和 20 条归档引用，确认旧 grant 已撤销，文件准备和规则发布均为零。审计 `postflight-g5-changed-source-20261114.json` 的 SHA-256 为 `b0caaed33ff872cbc361fa7d9543f57c3ca6f9f77eaf8832cd47820419ebeff6`，原件在上节本机目录。该结果覆盖 X-04 的两个来源变化对照。真实模型在变化后主动复核的行为未测。X-07 的持久化及 X-12 的清除按各自证据评定。

#### G7/X-14 同窗口 AGENTS 更新

在 Windows `a39d703` 上使用两个独立合成 run，由夹具直接调用 CLI Agent pump、`HttpModelTransport` 和 Core guidance 发送冻结请求。获批上限为 4 次、0.04 美元，每组 2 次，无重试。`mistral-vibe / deepseek-v4-1-flash-1017` 的 4 次响应均为 HTTP 200。两组均实际调用一次 `controlled.echo`，收到本地工具结果后返回 `T24-X14-OK`。两组首包都是 5,770 字节且逐字节相同，两个末包各为 6,118 字节。模型返回的工具调用 ID 不同，各自按原值归档并送回。

未更新组的 P0/P1 字节、wire 前缀、window 和 epoch 保持一致，第二包有新的 assembly。更新组由夹具在 echo 执行时写入合成 AGENTS 标记 B。第二包的 P0 与 wire 前缀改变，P1 与 window 保持一致。SQLite 序号 15 持久化旧 epoch 失效，16 打开新 epoch，19 才记录第二包开始。四条实际请求逐一匹配 assembly、attempt 和额度槽位，两个 run 均已封账。

该批供应商报告输入 7,182 tokens（含 4,480 缓存读取）、输出 104 tokens。按公布价格估算，无缓存折扣为 0.0022794 美元，计入报告的缓存读取为 0.00096676 美元，账单未核验。转发及响应处理耗时 0.565–3.127 秒。两组顺序执行，首包缓存读取分别为 0 和 1,664，缓存冷热状态未知。该单组配对只记录缓存与时延读数。[Mistral 公开标价](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

本机 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-guidance/` 保留 `real-full-1e695393/receipt.json`，SHA-256 为 `833a2e07da2bd8150bb5d4a41e9aee33e72883a92571ac43236311a87876d361`。`postflight-x14-real-full-1e695393.json` 的 SHA-256 为 `311efb37f2f77d3882cd92b3c8d8e65d2b87bf4c308a485c93ee43d4720ac99e`，核对了 39 份原件和 13 条归档引用。[配对预检](t24-retrieval-acceptance-plan.md#x-14-agents-更新配对)

#### G7/X-14 同 payload 显式重试

2026-11-14 在 Windows `a39d703` 上通过 T23 本机前置测试后，向 `mistral-vibe / deepseek-v4-1-flash-1017` 实发 **2/2 次**。批准上限 **0.02 美元**，预留 **0.0169152 美元**，两个槽位已封账。供应商两次均完整返回 HTTP 200 和固定合成答复 `T24-X14-RETRY-OK`，无工具调用。首包收齐后，本机适配器向 Host 返回完整的合成 503。夹具在 `received` 落盘之后才再次调用发送入口。

两次转发原件分别与冻结 payload 逐字节一致，各 4,106 字节，连续稳定前缀各 3,732 字节。复核记录将实际 HTTP 前缀与 neutral P0/P1 分列。Host run 的 SQLite 账本只有一个 assembly。序号 3、4 记录首 attempt 的启动和收讫，序号 5、6 记录第二个 attempt 的启动和收讫，ordinal 由 1 增至 2，run 随后封账。该合成 Host run 没有 `cache_epoch`，`AgentRun` 仅生成编码样本。真实供应商故障和对账后续办仍待验。[配对预检](t24-retrieval-acceptance-plan.md#x-14-同-payload-显式重试)

供应商报告输入 2,412 tokens（含 2,176 缓存读取）、输出 20 tokens。两包分别报告 1,024、1,152 缓存读取 tokens，缓存冷热状态未知。转发侧总耗时分别为 1.361、0.609 秒，首包包含首次凭据读取。非流式 TTFT 为 `unsupported`。按 2026-11-14 查阅的 Mistral 公开费率估算，无缓存折扣为 0.0007476 美元，计入报告的缓存读取为 0.000110032 美元，账单未核验。[Mistral 公开标价](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

本机 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-retry/` 保留 `real-complete-retry-923a0506/receipt.json`，SHA-256 为 `11e22d5b7044f95c8046a2d577367f533e24f1ea5ba71ce918e184c57db7267e`。`postflight-real-complete-retry-923a0506.json` 的 SHA-256 为 `760645c88a06b964e444c860c26a63c0239e56068c60cb4e5ee762798188219d`，核对了 25 份原件、1 条归档引用及两个额度槽位。

#### G7/X-14 同 P0/P1 与 namespace 换窗

2026-11-14 在 Windows `a39d703` 上通过 T23 本机前置测试后，向 `mistral-vibe / deepseek-v4-1-flash-1017` 实发 **2/2 次**。批准上限为 **0.02 美元**，预留 **0.0169152 美元**，两个槽位已封账。两次均返回 HTTP 200。首包仅发起一次 `controlled.echo`，第二包收到该工具的原调用 ID 和成功结果，返回 `T24-X14-WINDOW-OK`。

原始请求为 4,256／4,608 字节，P0/P1 及 HTTP 请求体的前 3,732 字节相同，P1 均为 `{}`。首包与预检原件一致。将预检第二包的工具调用 ID 及其引用换成供应商实返 ID 后，与实际报文逐字节一致。同一 run 内 window ordinal 由 0 增至 1，新旧 window ID、cache epoch 和 assembly 分别独立，两条 attempt ordinal 均为 1。SQLite 序号 13/14/15/17/18/20 依次记录工具结果、旧 epoch 失效、新 window、新 epoch、第二包 assembly 和第二包启动。新窗保留上一窗的完整工具往返，`firstResponse` 为 0。供应商缓存由原路由管理，epoch 复用契约和供应商冷重置仍待验。[换窗预检](t24-retrieval-acceptance-plan.md#x-14-同-p0p1-与-namespace-换窗)

两包分别报告输入／输出 1,248／45 和 1,321／10 tokens，各有 1,024 个缓存读取 token。Host 总耗时为 1.614／0.959 秒，转发侧为 1.576／0.940 秒，转发首包含首次凭据读取和本地写盘。缓存冷热状态未知，非流式 TTFT 为 `unsupported`。按 2026-11-14 查阅的型号费率估算，无缓存折扣为 0.0008367 美元，计入报告的缓存读取为 0.000236636 美元，账单未核验。[Mistral 公开标价](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

本机 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-fresh-window/` 保留 `real-pair-cf87b796/receipt.json`，SHA-256 为 `c147638afb0316d136c981ef0921a8c25a3d5ee69b8a9752618fdef49655c427`。`postflight-real-pair-cf87b796.json` 的 SHA-256 为 `9b236cdeb0eb0672e1591cb65ab56f12d6fe92aa26682ca68103bd06a65ee945`，核对了 23 份原件、4 条归档引用及两个额度槽位。

#### G7/X-14 工具 schema/order 序列化

2026-11-14 在 Windows `a39d703` 上通过 T23 本机前置测试后，向 `mistral-vibe / deepseek-v4-1-flash-1017` 实发 **3/3 次**。批准上限为 **0.03 美元**，预留 **0.0253728 美元**，三个槽位已封账。三包均返回 HTTP 200 和 `T24-X14-TOOLS-OK`，工具调用为零。

三份请求均为 4,096 字节，逐包与冻结预检原件一致。相比基线，schema 臂仅将 `controlled_echo.parameters.properties.text.maxLength` 从 1024 改为 1023，顺序臂仅反转工具表。三包 P0 的哈希和 3,732 字节请求体稳定前缀的哈希各自不同，P1 均为 `{}`。SQLite 按 2/3/4、5/6/7、8/9/10 依次记录三包的 assembly、启动与收讫，attempt ordinal 均为 1。结果覆盖 Host 冻结和序列化路径，`cache_epoch` 为空。`AgentRun` 的动态工具绑定和 epoch 失效另行验收。[基线与回环](t24-retrieval-acceptance-plan.md#工具-schemaorder-的最小真实配对)

按基线、schema、顺序固定次序，供应商三包各报告 1,206 输入、10 输出 tokens，缓存读取为 1,024／1,024／0。Host 耗时为 1.796／0.667／0.594 秒，转发侧为 1.758／0.645／0.576 秒，转发首包包含首次凭据读取。每臂一次，供应商缓存冷热状态未知。非流式 TTFT 为 `unsupported`。按 2026-11-14 查阅的型号公开费率估算，无缓存折扣为 0.0011214 美元，计入缓存读取为 0.000521336 美元，账单未核验。[Mistral 公开费率](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

本机 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-remaining/` 保留 `schema-order-real-pair-1d507ed4/receipt.json`，SHA-256 为 `576e2815b1f01356eda70a0e1b91fd4049b0fc285d0c5fd0e5816cf48504bd7c`。`postflight-schema-order-real-pair-1d507ed4.json` 的 SHA-256 为 `acb74063458d7f6ca8523b276bf38c728543f1dcdb04afa05b7c08bc3a920111`，核对了 26 份原件、1 条归档引用和三个额度槽位。

#### G7/X-14 固定工具绑定回环

Windows `9ce496d`，2026-12-01。两个独立 `AgentRun` 使用相同合成输入和模型配置，各自固定 `memoryCorrections` 为关或开。`HttpModelTransport` 向本机 HTTP 接收器发出 4,063／5,954 字节；实收字节与目标 xyapi 路由的只编码结果完全一致，每包的 SHA-256 和长度均与自己的 assembly、attempt 相符。两包均有 9 个工具且顺序相同，只有 `memory_inspect`、`memory_preview`、`memory_commit`、`memory_cancel` 的定义变化。两包均收到回环答复 `BINDOK`，未执行工具。两条逻辑前缀哈希不同；各 run 自有初始 epoch，此对照未触发同一 run 的动态重绑。

三个负例分别令首包返回意外文本、HTTP 503，或令第二臂保持原绑定，均只发送首包。四组共 5 次回环收讫、6 份 SQLite、0 次外部模型请求。可从仓库根运行 `python -I -B artifacts/t24-x14-xyapi-fixed-binding/audit.py` 复算；同目录 `audit.json` 的 SHA-256 为 `e869934102f1309158e243a30c3c91536d04c4aadc6d325bfcfb082a823d8cb1`。[真实配对条件与费用](t24-retrieval-acceptance-plan.md#xyapi-固定工具绑定配对)

#### G7/X-14 固定工具绑定真实配对

2026-12-01，Windows `47d9fff`，`xyapi / deepseek-v4.1-flash-1017`。两个独立合成 `AgentRun` 以相同输入分别固定 `memoryCorrections` 为关、开。在客户端 `ClientRequest.end` 捕获的两份请求体均与[对应回环原件](#g7x-14-固定工具绑定回环)逐字节一致。客户端在两次 TLS 连接上均观察到 HTTP 200；原始响应均给出匹配的型号和完整文本 `BINDOK`，工具调用和执行均为零。这两次成功往返未取得 [X-06](#x-06-真实路由超时与收讫判定) 所需的供应商后台逐请求回执。首包在 09:55:36.642 UTC 封账；第二包的 attempt 于 09:55:36.964 UTC 启动。

| 固定绑定 | 请求体字节 | 输入 / 输出 tokens | 缓存读取 tokens | Host 总耗时 |
|---|---:|---:|---:|---:|
| 关 | 4,063 | 1,643 / 24 | 40 | 4.452 秒 |
| 开 | 5,954 | 2,150 / 23 | 40 | 5.012 秒 |

两包均列出相同的 9 个工具，顺序不变；只有 `memory_inspect`、`memory_preview`、`memory_commit`、`memory_cancel` 的定义改变。当前用户消息之前的报文前缀分别为 3,732／5,623 字节。两份 SQLite 均有一个 assembly 和一个 ordinal 1 的 `session-http@1` attempt，长度和哈希均与出站字节相符，结果为 `received/completed`。每个 run 使用自己的初始 window 和 epoch；同一 run 的动态重绑及缓存失效仍待验。每臂一次，缓存冷热未知，非流式 TTFT 为 `unsupported`。

本批 **2/2 次**，无重试；批准上限 **0.03 美元**，发送前按全额输入与输出预留 **0.0256 美元**。按公开原价和响应中的用量估算 **0.003981 美元**；仅计入报告的缓存读价为 **0.0039026 美元**，未核验账单。原始请求、响应、槽位和两份 SQLite 在本机 `artifacts/t24-x14-xyapi-fixed-binding/live-01/`。从仓库根执行 `python -I -B artifacts/t24-x14-xyapi-fixed-binding/verify-live.py` 可离线复算；同级 `postflight-live-01.json` 的 SHA-256 为 `54090fb18d0c3efe1f41ef6b80350ffb53dbde2400ad6e63db94952b54a5053c`。

**这组真实工具配对固定了基础 policy。** 逐字段比较上述 `live-01/request-{1,2}.json`，唯一变化的顶层字段为 `tools`；两包首条 system 正文均为 115 个 UTF-8 字节，SHA-256 为 `b3dff7a2b152b9952735da75a0224e3d92ee243e8e61ec8e5c34c75655a677be`。在本地 `109938f`，`AgentRun` 从固定 `POLICY` 和可选文件能力摘要构造 `p0.policy`（`packages/core/src/context/agent-run.ts:380–385`）；CLI transport 将它编码成首条 system，项目 guidance 另作一条消息（`apps/cli/src/model-transport.ts:108–113`）。该基线没有独立发布 policy 的 CLI 入口。固定工具、guidance 与路由后的 policy 正文对照见[官方双首包](#g7x-14-deepseek-官方-owner-policy-双首包)；运行中更新到下一次真实 dispatch 前的 epoch 更替仍待验。

#### G7/X-14 基础 policy 本地配对

**来源和更新时间。** [Injection contract §6–7](../architecture/issues/13-select-target-v1-migration.md#decisions--injection-contract) 将 Core 内置安全规则与 owner 已发布的活动 policy 放在受保护通道，按 owner、scope、locator、版本和内容哈希固定快照；AGENTS 走独立 guidance。Host/Control Plane 在 dispatch 前复核，已生效的 policy 变更先持久化旧 epoch 失效，再生成新 assembly；不改写已发字节。本节的 `d6a3484` 基线只接入内置正文和可选文件能力摘要。T09 的 `core:guidance-acceptance@1` 是合成 guidance 快照里的固定 policy（`guidance-session.ts:16–19,36`），不是普通会话可切换的版本。指令来源与复核归 [T09](https://github.com/qsgy-edge/euler/issues/9)，前台装配和换代归 [T18](https://github.com/qsgy-edge/euler/issues/18)，started 账本归 [T06](https://github.com/qsgy-edge/euler/issues/6)。

Windows、Node `v24.18.0`，基线 `d6a3484`；全部 6 包发往本机 HTTP 接收器。两组都保留原安全正文，B 只追加 30 个 ASCII 字节 ` Synthetic audit marker: BLUE.`。普通 CLI、数据库 schema 与 transport 未改。

| 对照 | 原始请求与账本 |
|---|---|
| 独立冷启动，两个进程各发一包 | A 使用基线 `AgentRun`；B 的隔离源码副本只改内置正文。4,063 与 4,093 字节的报文仅首条 system 正文不同。A 与既有真实 `live-01/request-1.json` 逐字节一致。两臂各只有一个初始 epoch。 |
| 同一 run 跨两个回合，A→A 对 A→B | 两臂分别开一个 run。两份首包逐字节相同（4,007 字节），同一个 `controlled.echo` 完成后，合成 Core 副本仅在变更臂显式选 B，再装配第二包。两份第二包（4,291／4,321 字节）只差上述标记。两臂均未换窗口；A→A 沿用原 epoch，A→B 的账本依次为旧 epoch 失效（seq 15）、新 epoch 开启（16）、新 assembly（17）、attempt started（19）。接收器在返回响应前通过独立只读 SQLite 连接已读到该序列。 |

**验收边界。** 第二组只在上一个工具回合已结算、下一个请求尚未装配时选择合成版本；选择函数仅存在于测试副本中。已验证 Core 在重新装配时对正文变化的处理。这 6 包不覆盖普通 CLI 发布与已装配旧包的门禁。

本机原件、合成源码及脚本在 `artifacts/t24-base-policy-preflight/`。在该目录执行 `python -I -B verify.py pair-Gx4c8m`、`python -I -B verify-transition.py transition-hCHKqP` 可离线复核各请求／响应、最终 SQLite 和相应接收时序。`pair.mjs`、`transition.mjs` 分别生成新的合成对照。

**普通 CLI 显式启用。** [owner-policy.test.ts](../../apps/cli/test/owner-policy.test.ts) 从独立 CLI 进程发布 v1，待前台请求装配完毕后启用 v2，以本机 HTTP 接收器对账。更新早于 admission 时，旧请求没有 attempt；更新晚于 started、早于出站检查时，旧 attempt 为 `cancelled-before-send`。两组旧包均零送达；同一会话以新 run 重新装配后，各只收到一个 v2 包，接收字节的 SHA-256 与 attempt 一致。编辑输入文件未再次启用时，改动不进入报文。上述两种门禁和快照恢复在 Windows、WSL2/Linux 均通过。Windows 另用同一普通 `session` 进程做已发对照：接收器收到 v1 后暂缓响应，owner 在此期间启用 v2；第一包按原哈希结算，下一轮只发送 v2，两个 attempt 都为 `received`。原始报文与收据在 `artifacts/t18-owner-policy-20261204-045246/live-{1,2}.json` 和 `live-receipts.json`。以上均为回环；[官方双首包](#g7x-14-deepseek-官方-owner-policy-双首包)另验两个版本的真实收讫，不覆盖在途更新，B3 不放行。

同目录 `checked-linux.log` 保留 WSL2/Linux 9 项定向结果。Windows 全量首次有 1 项 `project-rule.test.ts` 超时：维护门禁记录 1 个 `alive`，未进入 `purge-preview`（`checked-tree.log`）。同一临时根单跑该项通过（`project-rule-recheck.log`）；不更改实现、门禁或超时的全量复跑为 1,077 通过、1 项平台跳过、0 失败（`rerun-tree.log`）。首次观测为 `alive` 的原因未定位。

#### G7/X-14 普通 CLI 的 policy 单变量与工具启动前换版

Windows 和 WSL2/Linux `16e1ce7043de7e369a2964819f6f9f35d31be16b`，Node `v24.18.0`，只用合成数据和本机 HTTP 接收器。原件根目录 `artifacts/t24-x14-owner-policy-pair/`。

| 对照 | 接收端字节与 Core 账本 |
|---|---|
| 两个新会话，相同首轮输入 | 同一 store 和 owner 显式启用 v1 `ALPHA`、v2 `BRAVO`。HTTP 请求体各 4,146 字节，只有首条 system 正文中的五个字节不同：请求体零基偏移 3806–3810，对应正文内偏移 189–193。9 个工具的内容和顺序、用户消息、model、`max_tokens:128` 均相同。两个前台 run 各有一个 `session-http@1` 的 `received` attempt，长度、SHA-256 与接收器一致，各开启自己的初始 epoch。 |
| 首包已到、模型回复尚未返回时再次启用 v1 | 接收器暂缓返回要求调用 `source.search(scope=session)` 的模型回复；再次启用相同正文仍为 v1。响应归档后工具启动并成功，结果进入同一 run、同一 epoch 的第二包，run 正常完成。 |
| 在同一停点改为 v2 | 与上行首包及首个响应逐字节相同。旧 epoch 在 seq 10 失效，首包在 seq 11 记 `received`；工具记 `not_started/cancelled`，旧 run 记 `failed`，仅发一包。普通新输入被 `run-terminal` 拒绝。在同一 CLI 进程显式 `/resume`，关联旧 run 且 `acceptDuplicateRisk:false`，才以 v2 开新 run，发一包并正常完成。 |

首包配对在 `pair-eCQ209/`；`python -I -B verify.py pair-eCQ209` 从两份请求和最终 SQLite 复算 26 条事件、两个版本及逐包哈希。在途对照在 `windows-nN6ZYD/`；`python -I -B verify-window.py windows-nN6ZYD` 复核四份请求、接收器收到请求时的账本以及最终两库。两命令均在原件根目录运行。`windows-cGyBxG/` 保留最初的 echo 对照（请求声明了 `controlled_echo`，工具结果为 `started/failure/tool-error`）；`windows-vMOQnF/` 的本机测试口令碰巧包含在模拟回复中，触发响应保护；`windows-rDeDW0/` 保留仅发普通输入而未 `/resume` 的停点。这些尝试不计入成功配对。

WSL2/Linux 原件在 `linux-839KUm/`：`pair-HapT69/` 的两份首包与 Windows 对应请求体 SHA-256 完全相同；`windows-8FRDNq/` 是同一脚本在 Linux 采集的在途对照，四份请求与对应 attempt 匹配，工具结果、终态及显式续办与 Windows 一致。WSL 自带 Python 的 SQLite 3.31.1 不支持 `STRICT` 表；保留首次离线校验错误，改用宿主 SQLite 3.50.4 对 Linux 原库只读复算，两份收据在同目录 `host-verify-*.log`，两端 Python 的 SQLite 版本另存于 `*-python-sqlite.log`。本组未测 macOS。

#### G7/X-14 xyapi owner policy 首包实发

**1/2 次已发，零重试。** Windows 普通 CLI 在 `eb79242` 发送了 v1（ALPHA），4,146 字节与冻结首包逐字节相同。xyapi 返回 HTTP 200，型号匹配，答复恰为 `BINDOK`，无工具调用。供应商报告 1,660 输入（含 40 缓存读取）、334 输出，共 1,994 tokens；输出比请求的 `max_tokens:128` 多 206。按[批准的停止条件](t24-retrieval-acceptance-plan.md#xyapi-owner-policy-首包配对)封账，v2（BRAVO）未发。此批只验证了 xyapi 的 v1 收讫；不与其他路由拼成两版对照。

| 观测位置 | 结果 |
|---|---|
| HTTPS 与传输适配器 | 收到完整 1,860 字节，响应 SHA-256 `2fda3ddc5faea3f571eb2a7a1ecf80550535e46d798311c80e4a35c2d4a76d6c`，transport 记录 `received`。首响应字节 6,577 ms、总计 6,585 ms；非流式 TTFT 不可得。 |
| Core 账本 | 批次采集器因输出超限，未将回复交给 Core。账本只有 1 次 assembly、1 次 attempt；attempt 为 `unknown-sent`，run 以 `blocked-unknown` 封账，没有归档的模型回复或工具执行。该状态反映采集器停发边界，不是网络超时。 |
| 费用 | 发送前[公开报价](https://vip.xyapi.club/api/v1/model-plaza)为每百万输入／输出 1／4 美元。按全部输入未命中估算 `(1660 + 4 × 334) / 1000000 = 0.002996` 美元；实际账单未核。 |

本机原件在 `artifacts/t24-x14-owner-policy-pair/owner-live-01/`，`closed.json` SHA-256 为 `bb6cbcb37d784a96986374739c758bdaea7e3f19eb7f3156b6ca75a4e75d43a6`。运行 `python -I -B artifacts/t24-x14-owner-policy-pair/verify-owner-live.py` 可离线核对客户端保存的请求体与响应体、用量、12 条事件摘要和未使用的第二槽。

#### G7/X-14 回包超出请求上限后的普通对话

**普通对话可继续。** Windows 本机 HTTP 将上述 xyapi 首包的 1,860 字节响应原样交给未加载批次钩子的普通 CLI。CLI 交付 `BINDOK`，SQLite 将 attempt 结为 `received`，记入 1,660 输入、334 输出，没有把输出截成 128。同一 CLI 和会话接着收到第二条用户输入，一次请求即交付 `NEXTOK`；两个 run 均为 `completed`，第二个关联第一个，无重试、无 `/resume`。第二轮回复由本机生成；封存的 xyapi 账本未改写。此次验证的前提是剩余运行预算足够。

[官方路由配对](t24-retrieval-acceptance-plan.md#deepseek-官方-owner-policy-首包配对)另做了本机预演。两个干净会话的首包各 4,136 字节，仅 policy 标记的 5 字节不同。模拟首包报告 600 输出（请求 512），账本记 600，采集器单列偏差 88；型号、答复及工具行为符合且按实报估算后仍能预留第二槽，于是第二包送达。用同一收据把剩余额度调到比所需少 1 纳美元，下一槽判定为不放行；缺少输出计量也不放行。另一份模拟回包提出工具调用：先在 Core 结为 `received`，仅在此禁用工具的测试批次中取消待启动调用，账本为 `not_started/cancelled`，未发第二包。

本组共 5 次回环、0 次外部模型请求；没有验证官方真实收讫或在途换版。原件在 `artifacts/t24-x14-owner-policy-pair/receipt-8WnpJk/`，`audit.json` SHA-256 为 `5d3e63caf22d2c7f75d6ca94687599188aa99d73d1289c260f3e1a6920d0c8dd`。在仓库根运行 `python -I -B artifacts/t24-x14-owner-policy-pair/verify-receipt.py` 可离线复核旧批请求与响应字节、5 个 attempt 及其用量。独立复核逐条对齐了这 5 个 attempt 所在 run 的 67 条 CLI 与 SQLite 账本事件。未修改产品代码。

#### G7/X-14 DeepSeek 官方 owner policy 双首包

**两版首包真实收讫通过，2/2 次，零重试。** 2026-12-04 09:10 UTC，Windows 普通 CLI `7229466`，同一 owner、同一 store 的两个新会话分别启用 v1 和 v2。只向 `https://api.deepseek.com/chat/completions` 发送冻结的 `deepseek-flash` 首包，`max_tokens: 512`。两包各 4,136 字节，零基偏移 3796–3800 的 `ALPHA`／`BRAVO` 是唯一字节差异。两次 TLS 响应均完整、HTTP 200、型号匹配，CLI 交付的答复均恰为 `BINDOK`，没有工具调用。

| 版本 | 报告输入／输出 tokens | 报告缓存读取 | 响应字节 | 按峰时未命中价估算 |
|---|---:|---:|---:|---:|
| v1 `ALPHA` | 1,236／51 | 0 | 745 | $0.0004320 |
| v2 `BRAVO` | 1,235／153 | 0 | 1,222 | $0.0005541 |

首包收据先于第二槽登记；首包估费后余 $0.009568，足以预留第二包的 $0.0043008。两个 run 分别只有一次 `received` attempt，均为 `completed`；请求长度、哈希、policy 版本和用量与 26 条 SQLite／CLI 事件对齐。总估费 **$0.0009861**，批准预算 $0.01，实际扣款未核。此结论只覆盖两个新会话的首包；同一会话的在途换版见[单独批次](#g7x-14-deepseek-官方在途换版)。

[授权与冻结请求哈希](t24-retrieval-acceptance-plan.md#deepseek-官方-owner-policy-首包配对)。原件在 `artifacts/t24-x14-owner-policy-pair/official-live-01/`，`closed.json` SHA-256 为 `08baca722cb89f559e88af7549b53f235ec4e4047451e30db99fc94741542406`；在仓库根运行 `python -I -B artifacts/t24-x14-owner-policy-pair/verify-official-live.py` 可离线复核，不会发送请求。

#### G7/X-14 DeepSeek 官方在途换版

**512 输出上限批次：换版与收讫时序已证实，终答未通过。** 2026-12-04 13:46 UTC，Windows 普通 CLI `2bb0c84`，同一合成会话和 CLI 进程，使用 `deepseek-flash`，2/2 次实发、零重试。批次采集器暂缓将第一份完整官方回复交给 Core，在独立 CLI 中显式启用 v2 后，交回原传输事件。两包均为经 TLS 验证的 HTTP 200，冻结字节与实际发送、assembly 和 attempt 摘要一致。

| 请求 | 持久时序与判定 | 实报输入／输出／缓存读取 |
|---|---|---:|
| v1 `ALPHA` | 官方提出一次指定的会话内 `source.search`。旧 run 的 `attempt-started`、旧 epoch 失效、`attempt-finished`、回复入账、工具取消分别为 seq 9／10／11／12／14。工具状态为 `not_started/cancelled`，普通后续输入被拒且未发送。 | 1,282／101／1,024 |
| v2 `BRAVO` | 显式 `/resume` 在同一会话创建关联 run，未接受重复风险；新 epoch seq 6 先于 `attempt-started` seq 9。实际报文包含 v2，不含 v1。官方完整返回 `length`，512 个输出 token 全用于推理，无可见正文或工具调用。采集器未将结果交给 Core，账本留为 `unknown-sent`、run 为 `blocked-unknown`；客户端已收到完整响应。 | 1,256／512／1,024 |

两包按峰时未命中价合计估算 **$0.001497**，实际扣款未核。零外发预检的正常换版、余额不足停发、工具不符停发均通过。原件及离线核对入口在 `artifacts/t24-x14-owner-policy-cutover/`：`python -I -B artifacts/t24-x14-owner-policy-cutover/verify.py` 复算两包字节、28 条 SQLite 事件和额度；`live/closed.json` SHA-256 为 `c024aab5b6f6a7f60c7d2b5e48b138ea1012829abe47d1428029c3fcf9270946`。此批未取得 `BINDOK`；第二包未在 Core 正常收讫和完成，原判保留，槽位已封账。

**2,048 输出上限补验：通过。** 2026-12-04 13:57 UTC，Windows 普通 CLI `1a60661`。独立批准的两槽实发 2/2 次、零重试；与 512 批对应报文逐字节比较，唯一差异是 `max_tokens`。两包均经 TLS 验证，完整 HTTP 200，冻结报文与装配、attempt 一致。

| 请求 | 实际结果 | 实报输入／输出／缓存读取 |
|---|---|---:|
| v1 `ALPHA` | 单个指定 `source.search` 随原响应交回。旧 attempt 启动、旧 epoch 失效、收讫、回复归档及工具取消依次为 seq 9／10／11／12／14。工具未启动，普通后续输入被拒且零发送。 | 1,282／58／1,148 |
| v2 `BRAVO` | 同一 CLI 进程和会话显式 `/resume`，以 `acceptDuplicateRisk:false` 开关联 run。新 epoch seq 6 先于出站 seq 9；响应 `stop`，CLI 实际输出 `BINDOK`，attempt 为 `received`、run 为 `completed`，无工具调用。 | 1,256／513／1,024 |

按峰时未命中价估算合计 **$0.0014466**，实际扣款未核。原件位于 `artifacts/t24-x14-owner-policy-cutover-2048/`，`live/closed.json` SHA-256 为 `5edf352c4ba9269c3cef4c8ef35456031ce0fd7bf709ee628fb8eb5197dd127c`。本机运行 `python -I -B artifacts/t24-x14-owner-policy-cutover-2048/verify.py` 可复算两份实际报文、两份完整响应、29 条 SQLite 事件和费用。本判定只关闭这一项 X-14 对照，不改变 T24 冻结门禁。

#### G7/X-14 在途绑定拒绝与新 run 工具变更

Windows `c671494` 普通 CLI。在回环已收首包、响应仍未返回时提交 `/bind`，实际得到 `project-binding-run-active`；随后 `/status` 仍无项目，账本只有一个未决 attempt。旧 run 正常完成，两包工具表相同。原 CLI 进程空闲后接受同一绑定且不发包；下一 run 的工具表从 9 项变为 11 项，新增 `file_read`、`file_write`，`skill_search` 随项目绑定更新说明和游标参数。后两包的工具表相同，新 window、cache epoch 和 assembly 先于新 attempt 落盘。会话、任务与只读授权保持不变。

`artifacts/t24-x14-cli-tool-binding/binding-144ad112/` 的 10 份实收请求及响应均经独立复核，无外部模型请求。收据 SHA-256 `12eddd10e5eace815b336f6d1757146670ae883eb1361d48430e7ea0009a5159`。本组覆盖同进程的运行中拒绝与跨 run 工具变更；绑定也改变项目 guidance 和 policy 文本，前缀差异不能单独归因于工具表。未执行新增文件工具，也未测供应商缓存。

#### G7/X-14 凭据域出站预检

Windows `b250791`、Node v24.18.0 使用现有 `configuredTransport`、AgentRun 和 Host pump，在 Node HTTPS 请求入口拦截并禁止 socket。只用两个临时合成凭据，未访问供应商。5 个独立 run 的 3,957 字节请求体完全一致：A/A 两次的 prefix hash 相同，B/B 的 prefix hash 不同；五个 window 和 epoch 各自独立。每次都先持久化 epoch / assembly / attempt-started（seq 6／7／9），再观察逻辑 namespace 与实际选中的合成 Bearer 所属域。正确配对的三次由进程内接收器答复，均记 `received`。

两次交叉 A/B 均观察到实际 HTTP 选项中的域与冻结 namespace 不一致，未交给模拟上游。其一由诊断转发门禁拒绝，其一只观察到不匹配即停止；Core 未内建两者的映射校验，两次封账均为 `unknown-sent`，不能当作产品已拒绝或供应商隔离通过。原件位于 `artifacts/t24-x14-credential-domain/`，`verify.py` 复算 5 份报文与 5 库账本，`receipt.json` SHA-256 `1149fead7802c976fc031f1a83e1e0765ac167b3e67c13ae463f10a78ac64f06`。真正的供应商凭据域对照仍需两个已核验且获准的不同域。

#### X-14 宿主单域绑定

[配置工厂和 HTTP 边界](../../apps/cli/src/model-transport.ts)要求[宿主独立确认](t23-provider-measurement.md#host-binding)一组 provider、model、base URL、auth namespace、环境变量名与凭据指纹。Core 在装配时冻结路由身份，不向模型报文加入绑定信息。HTTP 发送登记前核对装配目标、正文模型与实际凭据；[授权回调](../../apps/cli/src/agent-pump.ts)核对传输已校验的请求与 Core 原请求是同一对象。预算与 `synthetic-test-only` 限制不变。

Windows [合成对照](../../apps/cli/test/provider-binding.test.ts)使用同一回环接收器。配置变更任一身份字段均拒绝；缺失、无效绑定及错误指纹不能启动配置传输。七份装配的报文摘要相同：装配后换钥、移除凭据、移除绑定、同时替换凭据和绑定、传入不同装配域、跨域串配两个装配对象六案均为 0 attempt、0 HTTP、无未知发送；正确绑定 1 attempt、1 次送达，接收器核对实际凭据和正文。另有一份正文模型错配，亦为 0 attempt、0 HTTP。

独立后台配置跨域时，capture 和 Historian 保留待办且不发送。[续办对照](../../apps/cli/test/interactive-recovery.test.ts)覆盖启动错配与已获批准的 `/resume` 装配后换钥：前者拒绝启动配置传输，后者新 run 已关联旧 run，1 份装配、0 次登记，原账本不变。正确绑定不替代重复风险批准。

**首发绑定离线校验。** owner 选用此前官方实测所用的 Pi `deepseek` 凭据项，授权宿主将固定路由和凭据指纹独立保存在项目外。Windows `e36dfebe373a5c5fc25ebdf8c244ace79c961356`、Node `v24.18.0` 的隔离进程在加载 [CLI 传输模块](../../apps/cli/src/model-transport.ts)前注入已有记录和当前凭据。使用 `deepseek / deepseek-flash`、`https://api.deepseek.com`，配置 SHA-256 为 `a76942227c83f6f0bf68636bfd9a5894264c0981144ffffee4bc0c58c9c1f168`。指纹证明当前凭据与 owner 选定时一致，不证明历史密钥未轮换、供应商账户独占或跨域缓存隔离。

未提供绑定的独立进程返回 `provider-binding-required`。实际凭据和合成凭据两组结果一致：配置中的五个路由身份字段分别错配、编码时跨域、装配后换钥或移除凭据、同时换钥换绑或移除绑定、发送时域或正文模型错配，共 12 案均未到达发送授权回调。离线批正确绑定仅进入回调一次，在登记前主动停止；网络调用为 0。正常送达另见回环正例和[首发实测](#x-14-首发路由证据)。单域结论限于受信启动环境下的同一进程；多域启用前须另验两个获准域及可区分的上游收据。

本机 `artifacts/t24-host-acceptance/` 保留 `verify.mjs`（SHA-256 `23ecd6c45d21f9557f37d3c158be7b908298395f0fcad38e652fd2302c2be5e5`）、`no-binding.json`、`synthetic.json` 和 `host.json`（SHA-256 `676cf6908315189abffd15e916dfb712f86a411d26a754daec40f49b77e98c32`）。收据不含密钥或指纹。首轮缺完整命令、时间、退出状态及五份变体夹具，按[统一收据要求](../architecture/issues/12-build-evidence-experiment-matrix.md#统一-receipt-与复刻位置)记 `receipt integrity FAIL`，不作放行依据。

**离线验收依据。** 另批复跑 `97ea0f5d0b8394273b33aeb298030b6a39a0324c`（与首轮仅两份文档不同）。本机同目录 `batch-20261212T164502750185Z/receipt.json` SHA-256 为 `c9130b7145ad8ec2bed7627d2fa06b68f960232a1429566489d92a8e9c1b53a7`，外层 `batch-20261212T164502750185Z.execution.json` SHA-256 为 `4f045c791ef454294265c77ec677c78ddb8de3571c1ec7b1b9ffb1f8fba1454f`。三次子进程均正常退出，stderr 为空。逐项复算 14 份附属文件、三组共 27 个判定及零网络调用；三组 stdout 分别与首轮逐字节相同。通过范围仅限上述启动绑定与出站前检查。

复跑：在该提交的干净 Windows 工作树根目录，用 Node `24.18.0` 和 Python `3.14.2` 执行 `python -I -B artifacts/t24-host-acceptance/recheck.py`。由受信宿主通过私有 stdin 管道提供两个字符串组成的 JSON 数组（已独立保存的绑定原文、当次凭据），不把值写入命令、项目或收据。脚本从 `artifacts/t24-x14-owner-policy-cutover-2048/upstream.json` 分别只替换 provider、model、baseUrl、authNamespace、credentialEnv 中的一项，新批目录的 `variants/` 保留五份变体。原始命令、起止时间、exit/signal、stdout/stderr 与输入、输出摘要随批留存；无数据库操作，不涉及封存集。

#### X-14 首发路由证据

[验收矩阵](../architecture/issues/12-build-evidence-experiment-matrix.md#x-14--provider-cache延迟与成本的真实边界)要求每个目标 provider/model 实测。首发账户的缓存开关和冷重置为 `unsupported`，不免除真实 workload、前缀、换代和失效顺序的取证。

##### 2026-12-14 官方三组配对

**固定工具绑定、Historian、紧急失效均通过。** DeepSeek 官方 `deepseek-flash`，独立授权 7 次、$0.08，仅合成夹具。离线预演 7/7，实发 7/7，七个不同的 assembly 各一次 TLS HTTP 200，均完整读回、记为 `received`，回答与工具选择均符合夹具。零重试、零回放，独立编号，不改写此前的失败或缺证。

| 槽位 | 可复核结果 |
|---|---|
| 1–2：固定工具绑定 | 两个新 run 各 9 个同名同序工具。绑定变化仅影响 `memory.inspect`、`memory.preview`、`memory.commit`、`memory.cancel` 四份工具定义；稳定前缀由 3,722 变为 5,613 字节，window 和 epoch 均不同。不证明在途切换。 |
| 3–5：Historian | 前台两包之间的后台请求收讫并发布摘要。未选入时摘要未进 P1，稳定前缀同为 3,722 字节且逐字节一致，window 和 epoch 不变。显式选入和新 epoch 只由本地对照验证。 |
| 6–7：紧急失效 | 首包调用指定工具。旧版后续 attempt 在发送前取消，旧 epoch 失效事件 seq 18 落盘后才显式续办。新版稳定前缀长度仍为 5,068 字节但摘要改变，window／epoch 更新，首包回执和响应原件未变。合成 `/resume` 命令和新输入分别归档，关联旧 run、风险选项及输入一致；未测 CLI 命令解析。 |

**计量。** 输入 10,505 tokens，含 7,040 缓存读取（6/7 包），输出 1,962。按[官方峰价](https://api-docs.deepseek.com/quick_start/pricing/)及实报用量估算 **$0.00343614**，未核账单。按每次 20,000 输入、4,096 输出及全部未命中预留 $0.0764064。上游完整读回 nearest-rank p50/p95/p99 为 1,628/2,426/2,426 ms，不作 TTFT。已封账，额度不可复用；不据此推断可控冷重置、跨域复用或逐请求权威收讫。该批有单批预算授权，但未找到实发前满足[原付费暂停恢复条件](https://github.com/qsgy-edge/euler/issues/25#issuecomment-7431203600)的证据。owner 已接受该批已有证据用于 B3 三组配对验收，不追认实发前已满足恢复条件，继续暂停主动付费补样。

**原件。** 实现 `6d8cd700129807f0279034e6d145f43ad412479e`，tree `02ed881d91586691fe95392cc8500879f2653415`，01:37:07–01:37:31 UTC，Windows 10.0.28120、x64、Node 24.18.0、SQLite 3.53.1。本机 `artifacts/t24-official-x14-7-6d8cd70/live/closed.json`（SHA-256 `cf8d5932d20860927b2faf3fc5c930090f820c9cf63c5425def7bd08ceef3fd5`）列 91 份文件摘要。四份 schema 40 数据库共 10 条 attempt：七次实发及两次本地对照收讫，一次发送前取消。保留本机批次与输入原件，在仓库根目录运行 `python -I -B artifacts/t24-official-x14-7-6d8cd70/verify.py` 离线复算，脚本 SHA-256 `6f6ba00da1c29aef5c47a304a484b7b7201e6cda48e9160dc04ba6fdd724e2c7`。

##### 2026-12-13 官方补测

**本批补齐后八组中的五组，其余三组由[独立批次](#2026-12-14-官方三组配对)补齐。** 独立上限 21 次、$0.23，只测 DeepSeek 官方 `deepseek-flash` 合成夹具。八组均先离线预演。下表只计本批实发，槽位从 1 重新编号；不借用[首批](#2026-12-12-官方首批)响应或回填其架构。

| 槽位 | 可复核结果 |
|---|---|
| 1–3：工具 schema 与顺序 | 相对首包仅将 `controlled_echo` 文本上限 1024 改为 1023，或仅反转工具顺序。三包稳定前缀长度均为 3,722 字节，摘要和 assembly 各异。只验序列化和 Host 账本，无 AgentRun epoch，不证明运行中热换工具。 |
| 4–5：Host 账本重试 | 上游两次均为 200；完整读回第 4 包后在本机模拟一次 503。显式重试的请求字节及 assembly 不变，attempt ordinal 1 → 2。不证明 AgentRun 自动重试。 |
| 6–7：同前缀换窗 | 同一 run 的 P0/P1 和稳定前缀相同；window、epoch、assembly 均更新。与四条件中引入新 P1 的换窗分开判定。 |
| 8–11：AGENTS | 两臂首包逐字节相同。未改组同窗保留前缀与 epoch；变更组同窗换前缀、epoch 和 assembly，失效事件 seq 15 先于下一次 started（19）。 |
| 12–14：Skill 释放 | 前两包逐字节相同。任务完成后，第三包不再携带 Skill 标记，稳定前缀 6,451 → 5,048 字节，guidance 快照代次 1 → 2。三包属于不同 run。 |
| 15：紧急失效首包 | 夹具要求一次 `controlled.echo`，模型选择了两个其他工具。采集器在交给 Host 前拦截，工具执行数 0，账本保留 `unknown-sent`，该组退出 1。未重发。 |

第 15 包有原任务、旧 guidance 及要求的工具定义。仅归一化临时项目路径和文件版本戳后，请求与首批该组首包及本次预演一致。模型工具选择偏差单列，不能归因于缓存。与[换窗终答偏差](#2026-12-13-官方复测)不同，本次未进入旧请求发送前改写 guidance 的步骤，无法观察拒发及换窗续办。槽 16–21 封存，固定工具绑定和 Historian 未实发。**阻塞依据是缺少目标路径的完整配对，不是模型必须答对。**

**计量。** 15 次 TLS HTTP 200，Host 账本 14 次 `received`、1 次 `unknown-sent`。输入 23,162（其中缓存读取 17,408）、输出 1,805 tokens；按[官方费率](https://api-docs.deepseek.com/quick_start/pricing/)周日非峰价估算 **$0.001998324**，同用量按峰价 $0.003996648，未核账单。按每次 20,000 输入、4,096 输出且全部未命中预留 $0.2292192。上游完整读回耗时 nearest-rank p50/p95/p99 为 657/4,521/4,521 ms，不作 TTFT。旧批与本批额度均不可复用。

**原件。** 实现 `93d7bce710846a4cb0b5f77cfd5e570f67c44c6e`，09:15:26–09:15:56 UTC。实际发送进程记录 Windows 10.0.28120、x64、Node 24.18.0、SQLite 3.53.1。本机 `artifacts/t24-official-x14-21/` 的 `live/closed.json`（SHA-256 `5c867102e233ad84dcd5ce37d397a40c09d6835551509ddf62a24f7c2a59300f`）保留整批 `evidence-gap` 和 176 份文件摘要，含六份分组收据及 148 份附件。七份 SQLite 的完整性、外键、schema 39 及实验 DDL 摘要均一致。保留本机预演、首批及各输入原件，在仓库根目录运行 `python -I -B artifacts/t24-official-x14-21/verify-stop.py` 可离线复算，不外发。`verify-stop.py` SHA-256 为 `e8f6b445a66e9964977d3a747a86bcc34f21aecf69aa40db790df86bd831a4e8`。

##### 2026-12-13 官方复测

**四条件的前缀、assembly 和 epoch 机制通过；固定任务 3/4 完成。** 四条件实发 12/12 次，第 12 包终答不符合夹具，整批原判 `evidence-gap`。独立授权最多 33 次、$0.40。前置测试和九组离线预检通过；上批首包响应只用于离线回归，六个不合规反例均被拦截。实发没有回放、重试或切换路由。后八组（槽 13–33）未发，21 个未用名额一并封存。首批的收据缺项不能用本批的架构字段补写。

| 槽位 | 真实结果 |
|---|---|
| 1–9：`initial`、`repeat`、`p3-change` | 每组同一 run 连续三次实发、两次 `controlled.echo` 成功、终答精确匹配，均为 `completed`。第 1、4 包逐字节相同；第 7 包相对第 1 包仅 P3 变化，assembly 更新。三个条件分属不同 run，不主张跨 run 复用 epoch。 |
| 10–12：`fresh-window` | 两次工具均成功。SQLite `request_events` 中旧 epoch 失效、新窗口开启、新 epoch 开启、第三包发送登记依次为 seq 22、23、25、28。P0 不变，P1 改变，稳定前缀由 3,722 变为 4,207 字节，assembly 更新。同一 epoch 内稳定前缀差异为 0。 |

[固定夹具](../../fixtures/t23-provider-workload.json)和[测量器](../../apps/cli/src/provider-measurement.ts)要求精确返回 6 字节 `T23-OK`。第 12 包上游完整 HTTP 200，正常结束、无工具，终答以这 6 字节开头，另有 307 字节，去除首尾空白仍不匹配。采集器在交给 Host 前拒绝，应用层无本包用量；原账本前 11 次 `received`，最后一次 `unknown-sent`，run 以 `blocked-unknown` 结束。该停点不是网络超时。两批换窗组三份请求分别规范化工具调用 ID 和 UUID 后一致，上批终答合格；不能据此确定本次偏差的原因或归因于缓存。

**换窗上下文。** 四个 run 共 12 个 assembly、5 个窗口和 5 个 epoch。按 [Core 的留存规则](../../packages/core/src/context/agent-run.ts#L320-L336)，新窗口保留最后一轮，省略第一轮工具轨迹。第 12 包的 P1 和 P3 都含完整任务，P2 中第二次工具调用与成功结果的 ID 一致。SQLite seq 23 的 5 条恢复引用（输入、两次模型回复、两次工具结果）均与 `session.jsonl` 的归属、定位、字节长度和摘要相符；本次 assembly 引用输入及最近一轮的回复和结果。实际 HTTP 报文也包含任务、第二次工具调用及成功结果。

**判定边界。** [X-14](../architecture/issues/12-build-evidence-experiment-matrix.md#x-14--provider-cache延迟与成本的真实边界)要求记录回答和工具调用正确性，未规定固定终答必须百分之百匹配。该样本具备换窗判定所需的原件，未发现任务或最近工具结果丢失。终答偏差单独记录，不据此阻塞冻结，也不算本次任务端到端成功。若偏差使目标路径未执行，或有证据表明上下文、权限或预算判定错误，相应子项仍不能通过。

**原件与计量。** `85f8311bc84bd40d100768f718a2a68b30803045`，08:41:48–08:42:04 UTC，Windows（内核 10.0.28120），发送进程在首包前记录 x64、Node 24.18.0、SQLite 3.53.1。DeepSeek 官方 `deepseek-flash` 12 次 TLS HTTP 200，按原始响应合计输入 16,595（缓存读取 14,080）、输出 1,296 tokens。按[官方费率](https://api-docs.deepseek.com/quick_start/pricing/)周日非峰价估算 **$0.00119709**，同用量峰价 $0.00239418，账单未核。含失败包的上游耗时 p50/p95/p99 为 614/3,790/3,790 ms；非流式 TTFT 不可得，样本不足以推断尾延迟。

本机目录 `artifacts/t24-official-x14-20261213/`。分组收据 `live/workload/receipt.json`（Node 退出 1）覆盖 125 个附件，含 4 份 SQLite；封账索引 `live/closed.json` 覆盖 140 个文件（含上述附件），SHA-256 `888eb1cda6d4e65d674f4f40d9544a9770e0a5bbfbb8fdeb87714e4d843f4904`。从仓库根目录运行 `python -I -B artifacts/t24-official-x14-20261213/verify-stop.py` 离线复算停发证据；同目录 `verify-window.py`（SHA-256 `5f999e68706f177ee557ddb0d38233b2758098253a755a30ba0131fbe8d17339`）以相同方式复核恢复引用、实际报文和终答偏差。两项均不修改原判。

##### 2026-12-12 官方首批

| 官方实发槽 | 可核验结果 |
|---|---|
| 1–12：四条件 | `initial` 首包原账为 `unknown-sent`，续测首步是离线回放，不能判为整轮端到端通过。另三组各自有三个真实 HTTP attempt。`repeat`、`p3-change` 的首包仅动态尾部不同，稳定前缀均为 3,722 字节；`fresh-window` 第三包引入 P1，前缀变为 4,207 字节，window、epoch、assembly 均更新。 |
| 13–15：工具 schema/order | 仅将 `controlled_echo` 的 `maxLength` 从 1024 改为 1023 或仅反转工具顺序。三份稳定前缀摘要、assembly 各异。底层 Host 账本没有 `cacheEpoch`，不证明运行中热改工具表。 |
| 16–17：Host 账本显式重试 | 仅验 Host-ledger fixture，不是 `AgentRun` 重试。首次收到完整官方 200 后，本机向传输层交付 503；显式再发同一 payload，原 assembly 的 ordinal 从 1 到 2。上游两次都是 200；不代表真实上游故障或自动重发。 |
| 18–19：同前缀换窗 | P0/P1、namespace 及 3,722 字节稳定前缀相同；新 window、新 epoch。 |
| 20–23：AGENTS | 对照与变更首包相同。对照前缀不变；修改组同一窗口中旧 epoch 失效（seq 15）早于下一次发送登记（seq 19）。 |
| 24–26：Skill 释放 | 同一任务续接时请求体和 instruction snapshot 相同；显式结束后新任务移除 Skill，guidance epoch 依次为 1/1/2，稳定前缀从 6,450 降至 5,048 字节。不同 run 不主张复用同一模型请求 epoch。 |
| 27–28：紧急失效 | 旧版后续包登记后、外发前被拒，旧 run 持久失效后记 `cancelled-before-send`，未占第三个上游槽位。显式续办使用新 window、epoch 和 assembly。COMMIT 故障由[本机对照](#g7x-14-紧急失效与显式续办)验。 |
| 29–30：固定工具绑定 | 两个独立 run 均有 9 个工具，仅四个记忆工具的定义改变，稳定前缀、window、epoch 及 assembly 不同。运行中拒绝换绑由[CLI 回环](#g7x-14-在途绑定拒绝与新-run-工具变更)验。 |
| 31–33：Historian | 31、33 两次前台实发之间，32 由独立后台任务发布 compartment；未选入时前台前缀、window 和 epoch 保持不变。种子和选入后的换窗用本机计数传输，未计作实发。 |

**首次中断及证据边界。** 槽 1 上游完整 200，返回指定的单个工具调用和 53 字节正文。[固定 workload](../../apps/cli/src/provider-measurement.ts)核对工具名、顺序、参数与最终答案；首批验收脚本额外要求工具轮正文为空，在交给产品前拒绝了该响应。原进程退出 1，保留 `workload/receipt.json`（SHA-256 `8a5d1bc27c5f0ab7906e17dd67c9610a7db0df8682b04af25345661961e807ca`）。`workload-link/` 在另一个 run 本地交付原响应，两份请求及两份响应分别逐字节一致；未重新外发槽 1。新旧 attempt、assembly、window、epoch 均不同。回放只能验证衔接，不能补写原 run 的收讫或把新账本的 12 步算作 12 次网络发送。槽 2–12 均独立实发。续测 Node 子进程退出 0；外层 Python 在收据落盘后因完成标记重名退出 1，核对原件后将新标记单列为 `workload-link.finished`。原标记与两份收据均保留。

**计量。** 真实发送按 `slots/01.json` 至 `33.json` 各计一次，包括原失败和明示重试，不含本地回放。上游 33 次 TLS HTTP 200，原始输入 48,602（其中 30 包报告共 32,384 缓存读取）、输出 4,411 tokens。按[官方公开费率](https://api-docs.deepseek.com/quick_start/pricing/)（2026-12-12 UTC 周六，非峰时，每百万未命中输入、命中输入、输出分别 $0.15、$0.003、$0.60）估算 **$0.005176452**；同用量按峰价 $0.010352904，均非账单。每包按 20,000 输入、4,096 输出及全未命中峰价预留，总计 $0.3602016，授权上限 $0.40。上游从发起到完整读回的耗时 nearest-rank p50/p95/p99 为 789/2,769/2,868 ms。实际首字节取 `wire-*.json`；Host 在计量器缓冲完成后才收到响应。非流式 TTFT、缓存开关及冷重置为 `unsupported`，冷热未知。每条件仅一组，尾部样本不足，不据此冻结性能阈值。

**原件。** Windows 11，Node 24.18.0，SQLite 3.53.1，`77f1478f7b7b990ef119a6eef24b310d59339f29`。2026-12-12 18:06–18:10 UTC，在受信启动环境加载[宿主单域绑定](#x-14-宿主单域绑定)，经 CLI 配置传输向 `https://api.deepseek.com/chat/completions` 发送 `deepseek-flash` 合成请求。本机 `artifacts/t24-official-x14/live/closed.json` SHA-256 `ac25df0ac893b18c220a5b18f98a1b2e85eb499615e6bf8fcaa0ebedacc5f09a`，判定 `evidence-gap`。10 份批收据的 346 份附件（含 15 份 SQLite）及封账索引的 401 个文件摘要均一致；两组统计重叠。按每个实发槽的原 attempt 复算，32 条为 `received`，1 条为 `unknown-sent`；有 epoch 的同代稳定前缀差异为 0。槽 1 和 16 的应用层用量缺失，费用从原始上游响应复算。核验时从 `opening.json`、`continuation.json` 复算各自输入，从 `closed.json` 的 `fileDigests` 核对原件；不得运行实发命令或复用额度。

**收据边界。** 按[最小收据契约](../architecture/issues/12-build-evidence-experiment-matrix.md)，10 份分组收据缺少执行时的独立架构字段，单独按该契约判 `receipt integrity FAIL`。封账机为 AMD64；另行离线核对全部 10 份原始命令，所指 Node 程序当前为 x64，版本、SQLite、OS 一致，文件及路径链接时间早于本批。`verification.json`（实发目录的上一级，SHA-256 `24bee8b2808ed1b5c7e7a5bac1d19e0922c615953a87baaa1ec6e76dfd353540`）仅作旁证，不回填进程启动字段。按 [T23 范围](t23-provider-measurement.md#验收范围)和 [#25](https://github.com/qsgy-edge/euler/issues/25)，同一 `AgentRun` 任意热换 schema/顺序尚未启用，分列为不可用；13–15 的 Host 单变量报文不能证明换代，已启用的工具集合变化按 29–30 和普通 CLI 的在途拒绝、新 run 绑定分别验收。

**历史路由。** [Mistral 四条件](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6853405204)原件在 `artifacts/t24-b3-next-plan/g7-provider-real-223ce403/`，`route.json` 与收据计价身份均为 `mistral-vibe / deepseek-v4-1-flash-1017`，36 份摘要与收据（SHA-256 `de9f71654b12ab9adbe5b67abf32449c6cbdd2544b1daaa5a5e362fb01a8f8e4`）一致。[重试](#g7x-14-同-payload-显式重试)、[工具 schema/order](#g7x-14-工具-schemaorder-序列化)、[换窗](#g7x-14-同-p0p1-与-namespace-换窗)、[AGENTS](#g7x-14-同窗口-agents-更新)、[Historian](#g7x-14-historian-已发布但未选入)、[Skill](#g7x-14-任务结束释放-skill)、[紧急失效](#g7x-14-紧急失效与显式续办)旧批为 Mistral，[固定工具绑定](#g7x-14-固定工具绑定真实配对)旧批为 xyapi，不跨路由拼接。官方 [owner policy 双首包](#g7x-14-deepseek-官方-owner-policy-双首包)与[在途换版](#g7x-14-deepseek-官方在途换版)独立验收，保留 512 截断及 2,048 通过两次结果。

#### G7/X-14 Historian 已发布但未选入

2026-11-14 在 Windows `a39d703` 上通过 T23 本机前置测试后，向 `mistral-vibe / deepseek-v4-1-flash-1017` 实发 **3/3 次**，均为 HTTP 200，三个槽位已封账。批准上限为 **0.03 美元**，预留 **0.0253728 美元**。三包依次为合成前台基线、独立 job-owned Historian 和发布后仍未选入的前台请求，报文为 4,838／4,112／5,332 字节。两个真实前台回应各有一次固定 `controlled.echo`，均已结算。后台以归档中的用户、助手和工具三个 SourceAck 为输入，持久发布摘要。第三包前核对供应商原答复保留 `47`、`fixture.ts:19`、Windows 限定和其他平台未核验。

两包前台共用同一 run、首个 window、namespace 和 epoch。P0/P1 与 3,732 字节连续报文前缀逐字节相同，P1 均为 `{}`。第三包携带首包的真实工具 ID 与已结算结果，使用新的 assembly。后台已完成并持久发布 compartment，然后才归档第三包的输入。前台账本依次记录首包启动、第三包启动、第三包收讫、echo 结算、旧 epoch 失效、新 window、新 epoch、选入后计数包启动，序号为 18/27/28/31/32/33/35/38。显式选入后的 `CountingTransport` 原始报文包含同一 compartment，新窗口序位为 2。整个批次有两次本机计数请求。[夹具与预检](t24-retrieval-acceptance-plan.md#x-14-historian-发布但未选入)

供应商报告输入 4,191 tokens（含 2,432 缓存读取），输出 194 tokens。两包前台分别读取 1,280 和 1,152 个缓存 token，后台为 0。两次前台发包相隔 15.214 秒，含后台运行、发布和语义复核。Host 耗时为 1.324／0.993／1.183 秒，转发侧为 1.286／0.964／1.164 秒，转发首包含凭据读取。非流式 TTFT 为 `unsupported`，供应商缓存冷热状态未知。按 2026-11-14 查阅的型号费率估算，无缓存折扣为 0.0014901 美元，计入报告的缓存读取为 0.000777524 美元，账单未核验。[Mistral 公开费率](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

本机 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-historian-recheck-v2/` 保留 `real-pass-1afed3da/receipt.json`，SHA-256 为 `3976aac0dfdf11d52b39344fb0d13238d2c9b85313f65f2682574184fa01a698`。`postflight-real-pass-1afed3da.json` 的 SHA-256 为 `4beceed1e87722c18621c977e4edfbdc2f900f248360f10dcb60eea8403c0410`，复算了 32 份原件、11 条归档引用及三个额度槽位。

首轮独立批次实发 **2/3 次**，前台基线和后台发布均成功。90 秒语义复核超时后封账，结果为 `incomplete`，未运行第三包和显式选入对照。两包供应商报告输入 2,748 tokens（含 1,024 缓存读取），输出 147 tokens。按同日公开费率估算，无缓存折扣为 0.0010008 美元，计入缓存读取为 0.000700768 美元，账单未核验。[Mistral 公开费率](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

本机 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-historian/` 保留 `real-pass-00358772/receipt.json`，SHA-256 为 `9510b4154e6701db2b759afac9c48af2adf12301c69c2f93fcdf0b16edd8a422`。`postflight-real-pass-00358772.json` 的 SHA-256 为 `8c7256cbb37b081bf50e6124663ec4bbce28d76cbac2d84ba6cae77994b7b8f6`，核对了 23 份原件、6 条归档引用和两个额度槽位。

#### G7/X-14 任务结束释放 Skill

2026-11-14 在 Windows `a39d703` 上通过 T23 本机前置测试后，向 `mistral-vibe / deepseek-v4-1-flash-1017` 实发 **3/3 次**，均返回 HTTP 200 和 `T24-X14-SKILL-OK`，工具调用为零。三个槽位已封账，批准上限 **0.03 美元**，预留 **0.0253728 美元**。夹具在同一合成会话中先激活项目 Skill，随后用 `AgentRun.continue` 续接同一任务。第二包收讫后，夹具归档合成 owner 的完成指令，用 `transitionIntent` 持久化任务结束，再以相同题面开启新任务。[预检与夹具](t24-retrieval-acceptance-plan.md#x-14-任务结束释放-skill)

前两包各 7,443 字节，逐字节一致，连续稳定前缀为 7,083 字节，复用同一 instruction snapshot。第三包为 5,729 字节，稳定前缀为 5,369 字节，仅移除 P0 中的完整 Skill 正文和激活记录。AGENTS、P1、工具表和题面一致。guidance epoch 为 1／1／2。三个包的 assembly ID、window ID 和 AgentRun epoch 各不相同，窗口序位均为 1。SQLite 在每个 run 的序号 6 记录 AgentRun epoch 开启，随后在序号 9 记录 attempt 启动。第二包回复、显式完成指令、新任务输入的归档序号为 7／8／9。

供应商报告输入 6,319 tokens（含 2,176 缓存读取）、输出 30 tokens。三包缓存读取为 0／2,176／0。转发侧相邻两包的启动间隔为 2.158／1.574 秒。Host 总耗时为 2.334／1.205／0.722 秒，转发侧为 2.293／1.183／0.701 秒。首包转发耗时包含读取凭据的时间。非流式 TTFT 为 `unsupported`，供应商缓存冷热状态未知。按 2026-11-14 查阅的型号费率估算，无缓存折扣为 0.0019317 美元，计入报告的缓存读取为 0.001294132 美元，账单未核验。[Mistral 公开费率](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

本机 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-skill-release-v2/` 保留 `real-pair-eebe5fd3/receipt.json`，SHA-256 为 `76449043237938527f55f8c26df409ddfb0c50c92e60e013ee2a93d851fe0333`。`postflight-real-pair-eebe5fd3.json` 的 SHA-256 为 `f6b60844920232b0581caa8e0b6902496b7728975589eb042d99203d62dd7a62`，复算了 28 份原件、9 条归档引用和三个额度槽位。

#### G7/X-14 紧急失效与显式续办

2026-11-14 在 Windows `a39d703` 上通过 T23 本机前置测试后，向 `mistral-vibe / deepseek-v4-1-flash-1017` 实发 **2/2 次**，均为 HTTP 200。两个槽位已封账，批准上限 **0.02 美元**，预留 **0.0169152 美元**。首包携带旧 AGENTS 并完成一次固定 `controlled.echo`。下一包的 attempt 落盘后，夹具在发送授权回调中改动合成标记。真实 `maySend` 持久化旧 epoch 的失效事件，冻结旧包以 `cancelled-before-send` 结算，本机 HTTP 和上游均新增零次请求。

夹具归档合成 `/resume` 指令，直接调用 Core 恢复入口。续办 run 关联旧 run，保留原 intent、路由、namespace 和 P1。出站前，独立 SQLite 连接读到旧失效事件及取消结算。旧 run 的首包启动、冻结包启动、epoch 失效和冻结包取消依次为序号 9／17／18／20。续办 run 的新 epoch 在序号 6 开启，序号 9 启动 attempt。真实两包各有初始窗口，window ID、epoch 和 assembly 各不相同。guidance epoch 为 1／2。续办包送达新版 AGENTS，返回 `T24-X14-RESUMED-OK`，工具调用为零。复算确认首包的 HTTP、Core assembly 和结算收据保持原样。失效 COMMIT 故障下零新增发送由独立本机回环取证。[夹具与预检](t24-retrieval-acceptance-plan.md#x-14-紧急失效与显式续办)

两份真实报文为 5,723／5,683 字节，稳定前缀均为 5,373 字节，前缀哈希和 P0 随 AGENTS 改变。供应商报告输入 3,425 tokens（含 2,304 缓存读取）、输出 57 tokens，两包各读取 1,152 个缓存 token。转发侧两包启动相隔 2.610 秒。Host 首字节时间为 2.172／0.563 秒，Host 总耗时为 2.173／0.563 秒，转发总耗时为 2.128／0.541 秒。首包转发耗时包含凭据读取。两包分别使用工具调用和固定终答，非流式 TTFT 为 `unsupported`，供应商缓存冷热状态未知。按同日型号公开费率估算，无缓存折扣为 0.0010959 美元，计入报告的缓存读取为 0.000420828 美元，账单未核验。[Mistral 公开费率](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

本机 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-emergency-v3/` 保留 `real-pair-d59626ba/receipt.json`，SHA-256 为 `829362712bb9f7f7178daf4a250ebc47a9e118fb6c2d76066195af7c816e37f3`。`postflight-real-pair-d59626ba.json` 的 SHA-256 为 `07131d6d7114d2b8231faccb2fa351580cf4758ea3411fe3fab0c09ffd95cbd5`，复算了 27 份原件、9 条归档引用及两个额度槽位。

#### 历史探索与原始停点

在 `13f2015` 开发基线上，已按 owner 批准使用 `goodlucky / gpt-6.1-terra` 与 `gpt-6.1-sol`，经 Euler 的 Chat Completions 路由发送合成数据。该原轮次累计 **18/18 次**真实请求，额度已耗尽；随后单独批准的轮次见下文，两轮分列。该实验配置不包含生产授权。

原件根目录为 `artifacts/t24-b3-memory-pair-13f2015/`；下表给出相对路径。逐轮 `identity.json`、`wire.jsonl` 和会话归档可核对 18 条发送及 18 条 `transport` 收讫记录，均为 HTTP 200；按 attempt 计数，重复请求 hash 不合并。结果限于固定开发题与实际网关路由，不作模型总体能力或服务端内部设置的判断。

| 对照 | 请求数 | 已观察结果与边界 | 原件 |
|---|---:|---|---|
| Terra：不预取／固定规则预取 | 7 | 三题按原判定口径为 1/3、2/3；翻译题附引导语的自动误判已按既定标准核正。不预取组未主动搜索；预取组有一题搜索后答对，另一题虽收到正确约定仍漏用，无法分离预取和搜索的贡献。 | `real-306/audit.json` |
| Terra：原工具描述／实验描述 | 4 | 每对首个请求只差 `memory.search` 描述；维护通报两组均未搜索且漏落款，排序题均正确且未搜索。实验描述未进入官方文案。 | `tool-description/real-341/audit.json` |
| Terra：未指定档位／请求 high | 2 | 两组均未调用检索且未写出隐藏落款；网关分别报告 12、18 个 reasoning tokens。实发包只差 `reasoning_effort: "high"`，网关未回显实际采用档位，不能写成“默认关闭思考”或“已证实 high 生效”。 | `tool-description/effort-high/real-362/audit.json` |
| Sol：仅换模型／独立送达检查 | 3 | 普通维护通报仍未搜索、漏落款。显式要求检索的独立诊断中，Sol 从工具描述准确取出随机查询词，原生调用后又返回仅在搜索结果中的回执码；证明该路由上工具描述与结果能送达，不等于普通写作必查约定。 | `tool-description/sol-tools/real-376/audit.json` |
| Sol：明确询问缺失项目事实 | 2 | 保持原系统提示和工具描述，Sol 自主先用 `source.search`，再用 `memory.search` 命中唯一正确记忆；额度到此用完，结果未再发回模型，**最终作答未验证**。 | `tool-description/sol-recall/real-407/audit.json` |

2026-11-12 在 `8a90e54` 基线上新增的独立批准额度也已使用 **18/18 次**：goodlucky 两次 HTTP 503，mistral-vibe / deepseek-v4-1-flash-1017 一次直连超时、十五次 HTTP 200。后者包含三组系统指导配对、历史依赖／完整给格式对照及同题复测；[实验索引](t24-retrieval-experiment-index.md) 保存分组、原件位置、身份与核对口径。

明确要求沿用历史格式的简单写作，在两个新会话中均首轮检索并于第二请求正确完成；完整给出格式的一次观察无检索且答对。原模糊维护通报题 A/B 均未检索，未观察到新增指导改善；该题的历史依赖未明确，隐藏落款缺失不足以单独判必要检索失败。两次历史样本都使用 B 指导且新增了可用历史来源，未测出指导的独立贡献或通用稳定性。旧明确落款题的来源展开拒绝、新 fixture 的离线展开成功和真实搜索结果使用分别登记，不合写成完整原文恢复通过。

G1 项目规则对照在 `248e5db` 另获最多 4 次请求额度。沿用 `mistral-vibe / deepseek-v4-1-flash-1017`、`high` 和单次输出上限 1024 tokens，两个会话各用一次请求后正常完成，共 **2/4** 次。绑定会话的请求含规则，回答严格符合两行格式和固定签收灯。未绑定只读会话的请求无该规则，回答添加了输入未提供的巡检范围和归档细节。两臂还有文件能力差异，无法从本组单独估计 guidance 的作用。[G1 原件索引](t24-retrieval-experiment-index.md#g1-项目规则对照)

G4 用冻结中文样例完成三次普通 CLI loopback，核对检索、精确原文展开和逐字引用。真实 G4 原额度 **3/3**，第一次直连连接超时，之后经现有本机代理的两次请求均 HTTP 200。真实模型检索命中，第二次冻结请求送达跨会话原文及 locator／contentHash。模型继续调用工具，额度用完时尚未给出最终引文。[G4 原件索引](t24-retrieval-experiment-index.md#g4-未发布原文恢复) · [代理补测记录](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6822273815)

普通记忆按需检索，持续约束由明确发布的项目规则提供。后续按 [R1–R8](../architecture/memory-retrieval-policy-proposal.md) 和 [验收清单](t24-retrieval-acceptance-plan.md) 分别核对触发、实际返回、冻结送达及答案使用。

### B4 — Windows 独立检索项通过

**归属 #10 / X-02。** Windows `d8d27d1` 的新盲测批 `t24-b4-x02-independent-dec05` 已完成：七组判据的 **22 类冻结分母**分别核对，均无失败、无缺证。封存、绑定后只向指定评测者释放一次；6 个观察进程完成，33 个回环请求、16 次新工具交付与原件对账，零外部模型请求、零重试。保管者独立复核 301 份首次原件，另存的受限副本树摘要相同。见[逐判据结果、判读边界与收据](t24-retrieval-acceptance-plan.md#windows-新批独立首测结果)。

这批验证了硬资格、排序、弱近邻、历史结果的实际送达、同检查点单字慢路径、同一任务结束后的旧句柄拒绝，以及 255／256／257 候选边界。单字配对只在 Store 执行，默认 FTS 路由未改。真实模型选择与答案归 B3；本批未运行其他原生宿主或同 tree 的三平台 CI。

旧 27 案的三轮判定分别保留：`bce497a` 为 3 失败、24 缺证，`49f8702` 为 27 缺证，`475fc45` 为 2 通过、25 缺证。以下定向批次也各保留首次结果，不合并通过率，不回填旧案。

#### B4 定向独立首测（8 案）

`t24-b4-targeted-v1` 先独立封存，后绑定 Windows 普通 CLI `c671494117bda5830d69b8e11ea5eb652af34cec` / tree `63b506c46aff9eb4eb624193449c2e121813c563`（Node v24.18.0），只向指定独立评测者发布输入，保管者以冻结规则判定原件。公开预检 46 份实收请求；8 案均保留首次记录，7 案启动了 CLI，共取得 90/116 项实际观测，82 份实收请求逐包对齐 attempt 和 assembly，41 份工具交付对齐归档。无重试、无外部模型请求；其他宿主未测。逐候选 token 为 `unsupported`，费用为 `unknown`。

| 首测结论 | 已验证与剩余缺口 |
|---|---|
| **4 通过** | 失效、冲突、同一记录换到新 revision、遗忘与恢复。覆盖状态转换与当轮送达；同 recordId 换 revision 的正例不覆盖另一个 canonical record 进入 `superseded` 生命周期。 |
| **1 失败** | 部分覆盖阶段的实际 `memory.search` 显示 `ready / truncated:true / canonical-evidence-gap`，并保留健康项目结果、隔离未授权项目，随后恢复。冻结判定要求 `truncated:false`，因此首测保留失败。产品在 `projectGaps.size > 0` 时显式置 `truncated:true`（`probe-store.ts:5277–5285`），与[既有部分覆盖契约](t10-memory-retrieval.md#partial-cross-project-memory-coverage)和同版公开预检一致；本项没有证实产品回归。 |
| **3 缺证** | 目标的冻结输入形状超出 `agent/platform/component`，停在 CLI 前；游标案例指定的单行页无法通过冻结的普通 CLI 工具入口取得，未实际签发游标；绑定、原授权不扩张和旧引用拒绝已见，所需资源操作在进入路由前被拒，缺资源实际路由证据。 |

本机公开元数据：`artifacts/t24-b4-targeted-v1/public/`，评测与保管素材不进入实现会话。`verdict.json` SHA-256 `87a60cc95c534a289f560a3314c759aa31747daf54d2fcd72af99a80554e1763`；`artifacts/t24-b4-targeted-public/verify-public-chain.py` 复算封存、绑定、释放、首测及判定收据链。旧 `4b175dcc` 的 **2 通过、0 失败、25 缺证** 保持原判；此定向批单独不足以放行 B4。

**文件路由的公开合成对照。** Windows `b6f9fe7` 的普通 CLI 绑定 B，任务级记忆检索授权仍只有 A。模型第一份 `file_read` 计划触发 `file-guidance-refresh-required`，未启动文件读取；在刷新 guidance 的下一包提出新调用后，Windows Host 从 B 读取 A/B 同名文件中的 B 版本，文件身份、正文和字节数进入工具收据。另一个仅存在于 A 的同名相对路径在 B 返回 `file-target-missing`，未启动读取。A 的文件正文未进入任何报文；没有写操作。`artifacts/t24-b4-public-operation-scope/binding-f6497431/` 保留 16 份回环实收请求，收据 SHA-256 `ec22fe0dc7015e891abd743ba1d402511f3bd723f88109736fa274e0d9235755`。文件路由路径需要一次 guidance 刷新及完整交付时的 **3 次模型尝试、2 个工具调用**预算；此公开对照不改独立批次的缺证。

#### B4 第二批定向独立首测（5 案）

**5 通过、0 失败、0 缺证。** `t24-b4-targeted-v2` 使用独立新题与分开封存的判定规则，绑定 Windows 普通 CLI `cd3b720c6bc8f2e1411eeff6a4a93d54dfc6a386` / tree `1e3cc33c315301c4a4d46a248b6ecd99152a1c88`、Node `v24.18.0` 与本机回环。相同观测脚本先在公开样例中完成五条路径；随后仅向指定评测会话释放输入，单次执行。独立保管者按冻结规则核对 314 份原件清单、21 次 CLI run、44 份实收请求及其 assembly/attempt、44 份 assistant 归档响应和 23 份工具交付归档。零重试、零外部模型请求。

| 定向覆盖 | 独立首测观测 |
|---|---|
| 不同记录间替代 | 旧记录进入 `superseded`，另一记录进入 `active`，追平索引前后 `dirty` → `ready`；替代前后显式展开均与各自原始归档逐字一致。 |
| 获准来源缺失与恢复 | 单一获准项目的来源归档暂时不可读，canonical 与索引行不变；普通工具返回 `ready / truncated:true / canonical-evidence-gap`，无下一页。其余获准来源仍可读，未授权对照未送达；归档按原字节恢复后恢复完整返回。 |
| 获准目标与任务 | 三个独立任务与授权分别得到适用、缺相关目标字段导致 `reference_only / needs-verification`、已知不适用时的空结果；原授权仍活动时改目标被拒。目标值 `linux` 由 Windows 评测宿主传入。 |
| 游标与覆盖变化 | 同一真实游标在覆盖未变时可用于续页；落后项目的投影追平后旧游标被拒，以新游标可取全合格结果。无自定义页长。 |
| 操作项目与旧引用 | `/bind` 改变物理操作根，不扩张原跨项目检索授权。guidance 刷新后新提议进入实际文件路由，读取绑定项目中的文件，拒绝只存在于检索获准项目的相对路径；同一已实收来源引用在撤销前成功，撤销后拒绝。 |

公开收据位于 `artifacts/t24-b4-targeted-v2/public/`；封存、绑定和释放分别留有独立身份。`verdict.json` SHA-256 `41fcbae1b15e57746fca405922ce4e261fc8fe837823a57dabbdee944fb5fedc`；`artifacts/t24-b4-v2-evaluator-readiness/released-aggregate.json` SHA-256 `265771608eb05ec6a43f17923f27b7134c8ce053c6d7564854d2e0859c1994cd`。模型检索页上限 8 行／8,192 UTF-8 bytes，候选以 UTF-8 JSON bytes 估算，实际逐候选 token 为 `unsupported`、费用 `unknown`。

保管边界：封存时 loader 的准确字节未单独保留；保管者确认两份可复核 loader 对全部封存输入解析一致，实际首测 launcher 和 loader 的绑定摘要均可复算。315 份私有原件（含受限收据）仍在受限临时目录，未复制到无法验证等效访问控制的长期位置；`retention.json` SHA-256 `e6567dd8e0106a4abc6fc1a3d98b4ce7f97919f953dd1fa1872c68d3632c2bd0`。

这五项补充现行约定下的独立行为证据；不回填旧案、不改变 `4b175dcc` 或 8 案首测判定。该批不覆盖完整 X-02 工作负载、首测历史缺口、其他宿主或真实模型质量。

#### 历史 T10 集：版本可对齐，保管记录缺证

| 环节 | 元数据判定 |
|---|---|
| 实际评测对象 · 已证实 | 主工作树 `artifacts/t10-*/summary.json` 的 19 份原件逐份 SHA-256 与 `euler-t24-acceptance/artifacts/t24/t10-receipt-metadata.json` 清单一致。全部记录 H01–H05，`corpusDigests.heldout` 均为 `caf4e7ecd16061e9c96b92592d871501ea457b5bf5dd0c9334f9adbe031adb42`，与 `3ac75f0:scripts/evidence-retrieval.ts:12` 固定的摘要一致。 |
| 封存顺序 · 实现提交晚于已知评测 | 最早留存的 `t10-1790187988868/summary.json`（2026-09-23 18:26:28 UTC）及下一份 `t10-1790188670795/summary.json` 均记录 HEAD `56217fc`、Core 实现有未提交改动、held-out 文件在实现工作树中未跟踪。18:38:34 UTC，`3ac75f0` 才将实现与该文件一同提交；18:40:59 UTC 的 `t10-1790188859924/summary.json` 已是该提交的干净运行。`3ac75f0` 至验收基线 `79ace1e` 的文件 Git blob 均为 `47282fe7fa0fbfcc44e530f83e9954c5b0f942ed`。因此 `3ac75f0` 不能充当首次评测前的封存凭据，`56217fc` 也不能单独标识最早收据所测的实现。 |
| 独立释放 · 缺证 | 在所查 Git 历史、原始收据、[PR #35](https://github.com/qsgy-edge/euler/pull/35) 与 [#10 结案记录](https://github.com/qsgy-edge/euler/issues/10#issuecomment-5806109758) 中，未找到工作区外的保管者原件，能够把该摘要、封存时间及提交、被测实现、向独立评测者释放的时间及提交依次绑定。 |
| 污染与替代 · 缺证 | 19 份实现侧收据均已写出五个案例的 `gold`、`passed` 字段；此处仅核对字段存在性。没有逐案提前访问、按题改码、降级或替代的登记可供对照。材料在实现侧可见已证实；具体人员是否提前看过、哪些案例受影响未证实，不能登记为零污染。 |

历史集结论仍是 `evidence-gap`：未找到同期独立封存、释放及逐案污染记录。新集的保管记录只适用于新集。

#### 独立新集：封存、首测与产品修复

独立保管仓库 `../euler-t24-b4-verifier` 的提交顺序是：封存 `3facf7a` → 绑定实现 `177e2b0` → 释放给独立评测者 `8f2c598` → 固定首测原件 `33d4ec8` → 判定收据 `7d2e492`。被测实现为 `bce497a0baeba8990afcd2c80af5c1f101bc3d17`，tree `bc91e8f886091ed9daf626bc00c4c1920c718057`。公开收据 `7d2e492:public/receipt.json` 的 SHA-256 为 `91c81761cc399fa1970e82cd0399932a8b7d9c0529c05d7af1682edc4f9cbf1d`。

- **首测已证实：** 48 个观测步骤中，36 个取得 Store 搜索页，12 个后续分页或展开步骤因前序未签发所需句柄而无法执行。逐条汇总 `cases[].observations[].assertions[]`：75 条通过、12 条失败、144 条缺证。12 条失败全部来自上述 3 个案例（9 条要求 cursor，3 条要求首次引用）。
- **修复已证实。** 用独立于盲测题的开发数据走普通 CLI，在未绑定项目时复现 `/task` 成功、`/grant` 返回 `project-unbound`。[PR #60](https://github.com/qsgy-edge/euler/pull/60) 已合并为 `a860533`，[三平台开发 CI](https://github.com/qsgy-edge/euler/actions/runs/41799227983) 通过。同一任务现在可按 owner 授权搜索、翻页和展开指定项目。未授权项目、跨会话借用及撤销后读取仍被拒绝。修复后的独立结果见复验收据。

#### 同一封存集的 Windows 独立复验

**`49f8702` 历史复验。**

经独立保管交接 `b75e04e`、当前实现绑定 `72a7fb7`、单次新释放 `fe5516c`，未接触 gold 的评测者在 `49f8702`（tree `bca0fc156257439af827b5974a1fb3a8b4796e81`）各执行原 27 案一次，48 步均有记录，外部模型请求为 0。保管者独立复算 400 个原件摘要，原件先冻结于 `6ac606c`。公开收据 `cb26575:public/retest-20261112-a63ae149/receipt.json` 的 SHA-256 为 `36bd02092876f35d4b51c2d20e50d0c81b63f71a575bf0b02f2ee7c0c76c223a`。[#25 独立复验记录](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6823703509)

- **本次已证实。** 原首测 9 条游标签发、3 条首次引用签发及本次 6 条失效句柄拒绝均通过。封存断言为 133 通过、0 失败、98 缺证。复算 48 个排序页和 173 个 BM25 lane 分值，语料未产生可复算的 RRF 候选分。初判的 15 条范围误报按原件区分 intent／consent 控制读取与项目内容读取后离线更正，原评分保留，未重跑案例。
- **装配与送达。** 将封存 `token_budget=4096` 映射到 AgentRun 保守 UTF-8 整包估算时，首包发出 0/27。另用默认整包预算得到 27/27 本机 Counting 首包未带普通记忆。Store 结果已核对，实际冻结 `memory.search` 送达仍缺独立观测。179 个实际逐候选 token 为 `unsupported`，费用为 `unknown`。
- **当轮缺证。** 三个正向展开步骤只到旧 ref-only 入口。未观察 `recordId` 恢复、项目级单字慢路径及部分 canonical、grant target、项目可用性和 guidance 状态。

**`475fc45` 当前复验。**

在 `475fc45`，新的评测者执行原 27 案、48 步各一次。封存后单次放行 `95a7b088`，原件先冻结于 `c2da8366`，保管者核对 1,048 份原件。公开收据 `4b175dcc:public/retest-20261113-a5ee5553/receipt.json` 的 SHA-256 复算为 `6500bef7f9d8ec19217eecfe1deaef979ad2cc58d39d77bc66910dd877799817`。[独立复验记录](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6842998258)

- 27 个普通 CLI 首包均未自主装配普通记忆，23 个首包加载已发布项目 guidance。117 份本机 HTTP 请求对账，42 个不同 `memory.search` 结果及 28 次 `source.expand(recordId)` 原文实际送达。
- 单字 gold 2/2 由显式 `single-han` 召回并送达。原收据的非单字分页前排序 24/24 一致。两轮实际 Store 页上限分别为 8192 字节、10 行和 4096 字节、8 行，原严格配对判定保留。
- 181 个候选的实际 token 为 `unsupported`，费用为 `unknown`。部分 canonical 转换、项目不可用、目标环境变化及旧句柄／绑定响应仍缺。

#### 当前 25 个缺证案例的互斥分布

Windows `475fc45` 的公开判定收据仍为 **2 通过、0 失败、25 缺证**。独立复核只读取上节固定的公开 Git blob，没有读取题目、答案或重跑案例。按观测汇总缺证断言和准则的原因，再按案取并集，与全部 27 案的 `gap_codes` 及顶层 7 类原因计数一致。

| 案例数（互不重复） | 该案缺少的观测 |
|---:|---|
| 18 | 仅缺逐候选实际 token／费用。 |
| 4 | 除计量外，还缺记忆状态转换的观测。查询时复核当前状态已通过，转换本身仍未证实。 |
| 3 | 除计量外，还缺项目可用性、当前项目状态及已绑定授权的目标变化。其中 1 案还缺绑定响应和旧句柄拒绝的观测。 |

在这 25 案内，已有 **173 条断言、181 条协议准则**通过；仍缺 51 条断言、37 条计量准则。复算取 `cases[].observations[]` 下的 `assertions`、`criteria`，只对每条观测的缺证 `reason` 去重计数。公开收据另记 181 个候选的实际 token 均为 `unsupported`、费用均为 `unknown`；不能用 UTF-8 字节或整包用量分摊补值。macOS／Linux 没有这组独立观测。

按 [X-02 的预算口径](../architecture/issues/12-build-evidence-experiment-matrix.md#x-02--eligibility--ftscjk-held-out-检索)，取不到逐候选实测时，token 记 `unsupported`、费用记 `unknown`，供应商返回的整包用量另列。18 案可以按此口径登记，无需为分摊 token 追加调用。另 7 案还缺独立行为观测；下文的开发对照不回填这 7 案，也不改判前 18 案。[公开复验记录](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6842998258)列出封存与释放身份。原保管者 Beauvoir 针对 `4b175dcc` 的留存查询答复显示，4 案状态转换和 3 案项目状态与授权均因元数据不足而未确认，无一案确认留存或确认未留存。未释放材料、未重跑，原判保留；新证据按[定向独立补证方案](t24-retrieval-acceptance-plan.md#b4-定向独立补证方案)另立批次。

**授权的开发对照。** Windows `a9f7181` 的 `artifacts/t24-b4-b5-next/x02-grant-2160a807/` 留有 9 对回环请求／响应。复算请求与响应摘要，全部请求与 SQLite 的 attempt 和 assembly 对齐，9 个送达的工具结果与源归档一致。未绑定会话在已授权项目只收到 `reference_only` 命中，可展开准确原文；正例命中的 1,734 是序列化字节数。撤销或切换任务后，按已知记录展开均返回 `invalid-memory-scope`；另起任务并新授权不适用的 Linux 目标时返回 `memory-inapplicable`。库中是两个任务、两个不同的授权 ID；该对照没有改变同一授权的目标，也没有使项目不可用，不计入上述 3 案的独立判定。

本机聚合收据与只读复算器位于 `artifacts/t24-b4-b5-next/public-audit-475fc45/`。`receipt.json` 的 SHA-256 为 `f053630c2b4d6524818e6a5c1e11644e65b7035fecc513c5ea81b0dc6528e622`。`python -B artifacts/t24-b4-b5-next/public-audit-475fc45/verify.py` 只复算固定输入，输出聚合结果。

#### 逐候选计量：真实两请求与本机双候选对照

同一 Windows 实现 `475fc45` 的两组开发原件共 4 份请求，逐包哈希和字节数均匹配 SQLite 的 assembly 与 attempt。按冻结 `memory.search` 工具结果重算每个候选的 `JSON.stringify` UTF-8 字节数和哈希，与 `request_events` 的检索记录及下一包的选用记录一致。

| 原件 | 可直接核验的计量 | 归因边界 |
|---|---|---|
| [G4 两请求](#g4-两请求受控复验)，真实路由、单候选 | 候选 **1,726 字节**。供应商分别报告整包输入 **1,841／2,091**、输出 **82／113**、缓存读取 **0／0** tokens。 | 输入差 **250** 混合了多项变化：第二包从 11 个工具减到 0 个，消息从 3 条增至 6 条，新增助手调用、工具结果和用户角色消息。即使只有一个候选，也不能把差额归给它。两包合计按费率估算 0.0014136 美元，无逐候选账单。 |
| [B 目录失联](#项目可用性与授权目标的开发对照)，本机回环、双候选 | 两个不同记录在同一工具结果内送达，各为 **1,715 字节**，结果哈希不同。 | 两条记录各消耗 1,715 个字节预算单位；未观测到各自的模型 token 或费用。 |

`measureRetrievalResult` 记录的是序列化候选字节，不是模型分词结果（`packages/core/src/store/memory-retrieval.ts:70–74`）。这三条候选的计量均为 `modelTokenizer=unavailable`、`tokens=unsupported`、`cost=unknown`。复算未发新请求，未访问封存题目或答案；原独立判定不变。本机复算入口：`node artifacts/t24-b4-b5-next/candidate-meter-475fc45/verify.mjs`；同目录 `receipt.json` SHA-256 为 `a5d87ad2cdd149ec4b4f2c1280ca54eee7646f38d1fc743b7b2c0ab323a44237`。G4 的独立只读复核进一步区分了第二包的三个对象：工具消息内容 2,220 字节，其中结果页 2,001 字节、唯一候选 1,726 字节。对应 `request_events.seq=13` 与第二份 assembly 的 `selection[3].retrieval`，见同目录 `g4-independent-review.md`。

两条已归档的 G3 明确取消响应也只含请求级 `usage`：DeepSeek 官方为 1,730 输入／338 输出，xyapi 为 2,160／663。原始响应摘要及用量字段见 `artifacts/t24-gate-integration-36b6a0a98f/observed-usage.json`。[官方计量说明](https://api-docs.deepseek.com/quick_start/token_usage)（2026-12-01 查阅）提供离线分词器，并指明实际处理量以 API 返回为准。离线编码可以单列估算，不能补成这批候选的实测用量或账单。

#### 状态变化后新会话实际收到的内容

Windows `475fc45` 的四组合成开发对照，在同项目的 9 个不同读取会话中运行普通 CLI。每个阶段用 Store 建立状态，确认搜索索引从 `dirty` 追到 `ready` 后，再由本机回环固定调用 `memory.search`。下表记录接收端第二包的实际内容。

| 状态变化 | 变化前 | 变化后 |
|---|---|---|
| 标记失效 | 1 条事实及原文 | 同一记录只返回 `stale` 状态，无正文。 |
| 两条记忆冲突 | 2 条事实及各自原文 | 同一冲突集只返回 1 条 `conflicted` 状态，两条正文均未送出。 |
| 新记忆替代旧记忆 | 仅旧记录及原文 | 仅新记录及原文，整包不含旧正文标记。 |
| 遗忘后恢复 | 1 条事实及原文 | 遗忘后返回空页；恢复后读回同一记录、同一 revision 和原文，head 已变更。 |

独立只读复核按 4 个 SQLite 库中的 28 个记忆事件还原每次请求发起时的状态。18 份实收请求（129,979 字节）逐份与已发送的 assembly、attempt 核对哈希和长度；另有 9 条 `guidance-acceptance` 装配未发送。9 个首包均无合成正文标记，9 个第二包的工具结果均与归档一致，送达的 7 份原文与来源事件、文本及摘要一致。

原件：`artifacts/t24-b4-b5-next/cw-b50d3e07/`，`receipt.json` SHA-256 为 `3394b6b5d91ba8d736d87ce8cb88921cad538eb20a30c3fcebf25548bc6cb62a`；同级 `cw-b50d3e07-review.md` 列出各库、记录和事件。实测限于索引追平后从不同会话读取，未测同一存活会话中已装入的旧正文或待发请求是否立即失效。未读取或重跑封存案例，这四组开发对照不计入独立判定；逐候选实际 token／费用仍缺证。

#### 项目可用性与授权目标的开发对照

Windows `475fc45`，三个新合成项目 A、B、C 均有仅适用于 Windows 的记忆。未绑定项目的主读取会话获准查阅 A、B；C 已登记但未获准。下表区分项目目录、记忆索引和任务授权三种状态。

| 条件 | 实际观测 |
|---|---|
| 只有 B 的索引滞后 | 本地 Store 单查 A 为 `ready`、单查 B 为 `dirty`。主会话 `/memory` 合查返回 `dirty/index-lag` 空页：A、B 都列入 `unavailableProjects`，`inspectedProjects` 为空。另一个会话凭相同项目范围的独立授权，在回环请求中收到同样的空页。仅排空 B 的索引任务后，主会话沿用原授权又查到 A、B。 |
| 暂时移走 B 的已绑定目录 | B 的所属会话报告 `ENOENT`，文件能力不可用，`/skills` 被拒；把同一目录移回后，`/status` 再次报告 `windows-handles`。目录缺失期间，B 的本地记忆仍可查，获准跨项目读取的第二包实际收到 A、B 的记忆和各自的归档原文。 |
| 同一任务只把 B 的目标从 Windows 改为 Linux | 再次 `/grant` 返回 `discovery-already-authorized`。该次申请已归档，但请求发送数没有增加，任务和授权 ID 未变；随后仍按原 Windows 目标读到 B。切换任务后，未重新授权时查不到项目记忆；新授权保留 A 的 Windows 目标，并为 B 指定 Linux。第二包仅收到 A 的记忆和原文，按上一轮实际返回的 B 记录 ID 展开得到 `memory-inapplicable`。 |

独立只读复核从归档的 owner 决定核实了 3 份不同授权，并将 6 份回环 HTTP 请求体（共 36,110 字节）的哈希、长度逐份对齐 SQLite 中的 attempt 和冻结 assembly。4 个工具结果与归档一致，3 份送达原文均对齐来源。6 个请求体均未出现 C 的项目 ID、记录 ID、记忆正文或来源标记。

原件：`artifacts/t24-b4-b5-next/av-0816f022/`，`receipt.json` SHA-256 为 `d2721d39865527b3096f7742686af95501db648a0c8a76744ae26a004bd76fbc`。同级 `av-0816f022-review.md` 列出了逐包哈希、授权与归档行号。

本组实测的是目录失联、索引滞后和重新申请被拒。没有观测到“已获准的逻辑项目不可读、其余项目仍返回”或“同一授权成功改写目标”，也未验证完整操作项目集合或旧游标。Linux 是批准的目标字段，未在 Linux 或 macOS 原生执行。开发对照不改封存 27 案的独立判定。

#### 获准项目的部分记忆覆盖

Windows 普通 CLI 的新开发对照使用三个合成项目。未绑定的读取会话获准查询 A、B；两者各有一条已索引的相关记忆，只有 B 新增了与查询无关的待索引记忆。`/memory` 的 CLI 输出和默认 FTS `memory.search` 实际送达模型的工具页均只返回 A：`inspectedProjects=[A]`、`unavailableProjects=[B]`，B 的原因是 `index-lag`。模型收到 A 的记忆和原文，未收到 B 的记录 ID、正文或原文。只排空 B 的索引后，同一任务与授权恢复为 A、B 均已检查并返回，两条原文都已送达。四个请求均不含未获准的 C。

两轮共 4 份回环 HTTP 请求，合计 27,040 字节。离线复核逐包对齐实收 bytes 与 SQLite attempt、assembly 的哈希、长度和收讫状态，并复核工具页、送达选择与原文。原件在 `artifacts/t10-project-coverage-dev/wire-H69cwb/`，`receipt.json` SHA-256 为 `93eb8c0a61af9a9c14f087791e7b3b8af66904b16a04cd0f28690c79a02ecebd`。收据绑定 `probe-store.ts` 的 Git blob `4a5fbbe7a7e9399e35a0f94d6149fc66d10b1e0b` 和 `agent-run.ts` 的 `641d767f17697e4458188aa6c48ffe172f95ad8e`；`python -I -B artifacts/t10-project-coverage-dev/verify.py artifacts/t10-project-coverage-dev/wire-H69cwb` 可离线复算。[T10 部分覆盖规则](t10-memory-retrieval.md#partial-cross-project-memory-coverage)另列整页停止条件。

同一实现通过类型检查和构建。Windows 全量 1,072 项：1,071 通过，1 项仅适用于不支持文件能力的系统而跳过，零失败、零取消。WSL/Linux 定向 206/206 通过；本组未在 macOS 原生运行。测试日志见 `artifacts/t10-project-coverage-dev/final-4a5fbbe-{win-full,linux}.log`。本组只记开发证据，不重评封存 27 案或改变 schema 冻结门槛。

#### 获准项目的来源归档不可读

在 `0176c49` 的 Windows 与 WSL2/Linux 普通 CLI（Node v24.18.0）分别验证同一合成读者、任务和只读授权。A、B、C 各有一条已索引的匹配记忆，只有 A、B 获准。完整状态下 `/memory` 返回 A、B。仅暂移 B 来源会话的归档文件，实读返回 `ENOENT`；父目录仍在，三条 canonical head 和投影行保持不变，未触发索引重建。

此时 `/memory` 和实际送达回环接收端的 `memory.search` 工具页均为 `ready`、`truncated:true`，只检查 A，B 标为 `canonical-evidence-gap`。A 的记忆及准确原文正常送达；两份报文均无 B 的记录 ID、正文或原文。将同一归档以原字节恢复后，仍凭原授权查到 A、B 并送达两条原文。归档缺失时该 run 另有一次上下文换窗，恢复的是读者当轮输入；两阶段首包字节相同，独立的 `/memory` 对照也观察到相同的覆盖变化。原文随检索结果实际送达，本组未单发 `source.expand`。未获准的 C 的项目 ID、记录 ID、正文和原文在所有报文中均未出现。

每平台 4 份回环请求、27,074 字节，逐包对齐 SQLite 冻结 assembly、已收讫 attempt、工具归档与原文；外部模型请求为 0。原件根为 `artifacts/t24-b4-project-unreadable/`，以 `python -I -B verify.py <目录>` 复算：Windows `wire-6jYStL` 收据 SHA-256 `42c95adc58857c1ae75f251b475da11e6d005935cc989a37d6b21e1110475ab4`，WSL2/Linux `linux/wire-1A62jw` 收据 SHA-256 `6a1e2e0a5d89fd95b85274b63373dabca4ba420407f189c0420655c9d90bb2cb`。WSL2 的内核身份另见 `linux/host.txt`；`ENOENT` 为执行时的断言，收据保留的是当时原文件缺失、临时文件存在且父目录仍在的观测。本组验证单项目来源证据不可读可隔离，未覆盖项目目录失联、单独 Store 故障、原生 Linux 或 macOS。这是公开合成预检，不改独立盲测原判。

#### 项目索引覆盖变化时的分页游标

Windows 与 WSL2/Linux 在本地提交 `109938fa2d00ecc333cbc209dcadb2d8e30e94a0`（tree `3fbc183a3790c73b730c5db4e8c3d12f65b985aa`）各运行一次普通 CLI 会话，均使用 Node `v24.18.0`、独立合成库和回环 HTTP。A 有 6 条匹配，B 没有匹配，未获准的 C 有匹配。各轮用户消息带不同的阶段名；对比 B 的索引滞后与追平时，同一读者的任务、对 A/B 的授权、检索词和匹配记录不变。

| 同一读者的操作 | Windows 和 WSL2/Linux 第二个模型请求中的工具结果 |
|---|---|
| B 滞后时取首页、用该页游标续查 | 只检查 A，B 标为 `index-lag`；两页按顺序返回 4＋2 条不同记录。 |
| 排空 B 的索引后提交旧游标，再从首页开始 | 旧游标返回 `invalid-search-cursor`；新查询检查 A、B，仍按原顺序返回相同的 4＋2 条。 |
| 再给 B 增加无关的待索引记忆，提交上一阶段的首页游标 | 旧游标同样被拒；重新取首页又返回原来的 4 条。 |

两个首页游标的 `offset=4`、候选 `fingerprint` 相同，只有 `scope` 字段不同。回到最初覆盖状态后，本组重新签发的游标与最初字节相同；拒绝取决于提交时的覆盖状态。两次拒绝均送达明确错误，无候选或原文，每次授权账本只增加 1 次查询，结果条数和字节不变。

本机原件在 `artifacts/t24-b4-cursor-109938f/`：Windows `run-nvTtqm/`，WSL2/Linux `linux/run-zomsim/`。用 `python -I -B artifacts/t24-b4-cursor-109938f/verify.py <原件目录>` 可逐包对齐接收端、attempt 和冻结 assembly，并复核 owner 批准、工具归档、分页范围及原文。每平台 7 个 run、14 个请求体（113,157 字节）、7 条工具归档、16 次原文送达（含重复）。两组均未向外部模型发送请求。此处只验证已批准项目的索引覆盖变化；未在 macOS 运行，不覆盖授权目标改写、在途请求或封存集中的旧句柄判定。独立 27 案仍为 **2 通过、0 失败、25 缺证**。

同一提交的 Windows `npm run check` 完成类型检查和构建；全量 1,072 项，1,071 通过，0 失败、0 取消，1 项仅在不支持文件能力的平台运行而跳过。定向 `memory-retrieval.test.ts` 的 45 项全部通过。日志与摘要分别见同目录 `checks/full.json`、`checks/targeted.json` 及同名 `.log`。

#### 同一 CLI 会话内的状态变化与项目绑定

Windows、Node `v24.18.0`，本地提交 `6f789dffc12d2bcd227a17ad5615ebbef3d9a5ff`。以下两组均用新合成数据和本机回环 HTTP，不访问封存集或外部模型。

**记忆状态变化。** 四个场景各保留自己的 CLI 读取进程、会话和任务。前一次模型 run 完成后，由另一连接通过 Core 改变记忆状态。5 次变化后，同一读者的 `/memory` 均先返回 `dirty/index-lag` 空页；索引追平后才发起下一次模型 run。按工具调用 ID 核对接收端第二包：失效后只收到 `stale`；冲突的两条事实只返回一个 `conflicted` 状态；替代后只收到新记录；遗忘后为空，恢复后读回同一记录、同一 revision 的原文。

9 个 run 的 18 份实收请求（131,695 字节）逐包对齐冻结 assembly、发送 attempt 和任务事件。9 个首包均无种子正文标记，7 份送达原文与来源归档一致。恢复阶段的两包各带有上一轮已归档的空工具结果；它与本轮读回的事实分开计数。状态只在前一 run 已结束、下一 run 尚未开始时改变；在途冻结请求的处理未测。

**先授权读 A，再绑定 B。** A、B 各有一条在所属项目可查的匹配记忆。另一名读者在同一进程、会话和任务中先获准只读 A，再用 `/bind` 绑定 B。绑定前 `/status` 为 `project=null`、`files=unavailable`；绑定后为项目 B、`files=windows-handles`。绑定回执对齐归档的 owner 命令，授权 ID 和批准的 Windows 目标均未变。前后两次搜索的 `allowedProjects`、`inspectedProjects` 均只有 A；两个第二包都收到 A 的 `reference_only` 记忆和原文。4 份请求（26,870 字节）均与冻结装配和发送记录匹配，B 的事实和来源标记均未出现。

此对照证实后绑定操作项目不会扩大这份读取授权。[任务级发现契约](../architecture/issues/09-assemble-context-safely.md#task-scoped-cross-project-discovery)要求按获准目标判断适用性，未要求原地改写同一份授权。项目 B 在本组有可查数据；本组未制造逻辑项目单独不可读，也未观测完整 `active_project_set` 的四类来源或旧游标拒绝。

同一公开状态转换夹具在 `74c91f3` 的 Windows 普通 CLI 再验证：4 个读者、9 个阶段、5 次滞后后追平、18 份实收报文（132,019 字节），7 份原文均复核匹配；两份历史空结果与当轮结果分开计。无外部请求。`artifacts/t24-b4-canonical-current/verify.py` 只读核对，收据 `live-a9134c70/receipt.json` SHA-256 `d076894879c86918011783efd6863fbe5c7ab1458dda079b686974246d04b1a6`。结果仅作新盲测释放前的公开观测入口证据。

本机原件：`artifacts/b4-live-6f789df/`。`live-4bf28e08/receipt.json` SHA-256：`9ab6f640131bfbece31ff45b448fa64b5e61bb755ef2c7525dd9b08ffea22c6b`；`binding-ee19c450/receipt.json` SHA-256：`c3676425c9eadab48efb6e75ade5b84772b5d3015413c66745331cab4d43d10c`。在保留原件的工作站运行 `python -I -B artifacts/b4-live-6f789df/verify.py`，可离线复算请求／响应摘要并核对 SQLite、工具归档和原文。结果限于本地 Windows 开发数据。

#### 同一会话绑定、撤销与另行批准目标

Windows `5529730` 普通 CLI 的公开合成补验复用一个会话，A、B 各有只适用于 Windows 的记忆。最初只批准读取 A。`/bind` 实际返回操作项目为 B，任务和 grant ID 保持不变；绑定前后，`/memory` 和送达的工具页均只含 A 的 `reference_only` 记忆及来源引用；跟随工具结果的第二包在 `sourceRecovery` 单独送达准确原文。随后普通 `source.expand(recordId)` 用刚返回的 A 句柄实际读到原文。

同任务修改 A 的授权目标为 Linux 被拒（`discovery-already-authorized`），原授权保持不变。显式撤销后，在同一进程和绑定下提交同一个句柄，实际工具结果为 `unavailable / invalid-memory-scope`，未送达 A 的记忆正文或原文。新建任务、独立获批 Linux 目标后，冻结新 grant 和新 task；新检索的获准集合仍只含 A，因适用性不同返回 `ready` 空页。十份报文均无 B 的记忆和原文。

合计 10 份回环请求、65,866 字节，核对两份批准的 SourceAck、CLI 绑定回执、冻结 assembly、已收讫 attempt 与工具归档，外部请求为 0。原件 `artifacts/t24-b4-binding-scope-sync/binding-55e551ca/`，收据 SHA-256 `b799498358d5030d8297663156531c619a086f54e25a7283b4c487118bf5825f`；用同级 `verify.py` 只读复算。该组验证实际绑定和旧引用拒绝，不包含在途变更、旧游标或 macOS／Linux 原生宿主运行；Linux 只作为获准目标字段。旧盲测判定不变。

#### 非单字同页预算派生比较

独立评测者从 `6ac606c` 和 `c2da8366` 的冻结原件复算，先按各自预算重建 48 个实收页，再按共同 Store 上限 **4096 UTF-8 字节、8 行** 比较。原 21 案中的 24 个非单字观测对全部通过，0 失败、0 缺证。两版均保留相同的有序条目和页状态。每页最多 2 行、3,468 字节，两项上限均未截断这些去重后的候选。

24 对均从首个 Store 页开始，请求无 grant 或游标。授权分页、工具送达、整包预算和逐候选实际 token／费用仍按各自证据评估。原 `475fc45` 复验仍为 2 通过、25 缺证，原单字默认采纳判定仍为 `evidence-gap`。脱敏收据及复算器位于本机验证工作树 `artifacts/t24-b4-b5-next/same-page-84da641a/`，其中 `derived-receipt.json` 的 SHA-256 为 `287a663b184c0f2c1447310aa1c5fd7cf2f0bd405838bbc93c4b2cc25b2b138b`。

跨项目开发证据中，`memory-retrieval.test.ts` 按批准的目标平台计算适用性，未知目标仅返回待核验的 `reference_only`，不匹配目标被过滤。相同批准不能改写已冻结的目标。`context-authority.test.ts` 验证撤销先于后续发送，并保留授权范围和覆盖结果。T18 合成组合保留不可读引用、任务结束后拒绝旧 grant 和目标会话的准确引文。独立集仍缺的目标环境及可用性观察归 #10／#11，连续真实交接见 B3 G5。

#### 普通请求装配的开发观测

`13f2015` 的全新开发数据对照已记录于 `artifacts/t24-b4-dev-assembly-13f2015/run-A9GBUm/reconciliation.json`：3 份本机 HTTP 请求的 SHA-256 和字节数均对齐 SQLite 冻结装配与发送记录。本项目候选为 `normal`，获准查阅的其他项目候选为 `reference_only`；两组首个请求均没有记忆正文，`usedMemories` 为空。显式 `memory.search` 后，两条只作为 `role=tool` 结果出现，使用账本记为 `retrieved-memory`。该路径没有逐候选的自动选入／排除原因或逐记忆实际 token 成本，整包 UTF-8 字节上界另列。

B3 的模型探索与 PR #61 的项目规则 guidance 已分别提供有限证据。普通记忆按需交付策略及未来验收口径已确认；旧独立首测仍按当时自动装配规格保留身份和结果，取消的旧交付要求不改标 PASS。当前须补的是按需路径的完整资格、查询、送达和计量证据。PR #61 证明了绑定项目根后的 guidance 正向加载，未补齐独立集的未绑定授权／模型自报范围等负向观测。上述开发证据不改写独立首测原判，其他缺证仍按下表登记。

#### 已确认策略基线的开发补证

规格基线为 [PR #62](https://github.com/qsgy-edge/euler/pull/62) 合并 `fb51c16fd9262d084ebd377bc3a3eafdf73305e3`。下列原件均为 Windows 合成开发证据；独立首测的案例、身份和判定保持不变。

- **guidance 与来源 ID 边界：** [#25 补证记录](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6816058947) 已登记 4/4 场景、7 次 loopback HTTP。显式绑定加载项目 guidance；未绑定仅任务只读 grant 可查询 reference-only 记忆／项目来源，未加载 guidance；模型自报项目范围未建立授权或泄露种子正文。原件为 `artifacts/t24-b4-boundary-probe/run-2026-11-12T05-59-39-496Z-e97b0ebb/`。同基线 PR CI 的既有 27 项边界案例三平台各 27/27，直接复用该证据。
- **canonical 状态与投影：** `artifacts/t24-b4-canonical-probe/run-2026-11-12T06-25-02.568Z-dea1bb7f/` 通过 15 项开发断言，保留 20 步观测、操作结果、查询页、恢复对照及文件摘要。公开 Store API 覆盖 candidate→verified→active、revision、forget→restore、block→rejected、conflict；投影滞后明确返回 dirty，drain 后读取当前 head，旧 revision／已忘记／冲突快照拒用，重启后 head 不变。此组未发送模型请求，不能替代冻结请求送达和独立集四个未知 transition 的验收。首轮探针误将稳定 `claimKey` 中的旧文本判为旧事实；依据既有身份契约，修正为检查当前 `record.content` 并核对 claimKey 不变，原失败目录保留。
- **中文单字成对观测：** 上述同一 head 的「松」查询返回 `unsupported-query`，「松林」命中。确认现有单字路径不支持；慢路径及独立配对质量仍缺证，未据此选择 fallback 算法。
- **单字慢路径开发对照。** `artifacts/t24-b4-b5-next/single-han-d5a56ee1/` 的三次普通 CLI loopback 核对本会话单字字面搜索及精确展开。该旧快照的项目记忆和项目来源单字均返回 `unsupported-query`，跨会话 `eventId` 拒绝。改用双字后命中项目记忆并送达原文。当前显式入口的独立结果见上节。[T10 单字入口](t10-memory-retrieval.md#explicit-single-han-search)
- **未发布原文不可达的旧基线：** `artifacts/t24-source-reachability/run-2026-11-12T06-23-31-064Z-0aa46445/` 用两个同项目会话与一条未发布来源复现。`memory.search` 命中，项目来源搜索为空。模型把 memory ID 作为 unitId、跨会话 eventId、recordId 参数展开，分别得到 `source-scope-mismatch`、`source-evidence-gap`、`invalid-source-request`。同环境 Core `expandSource(recordId)` 精确恢复原文。三个受控 AgentRun 请求的 hash／bytes 与 attempt 对齐，原文 marker 均未进入请求。此组使用内存 transport。

旧排序按 FTS 命中组数及 lane 轮询，缺少 BM25／RRF、逐查询 tokenizer 版本及逐候选计量。来源恢复与排序／计量的实施差异已由 [#63](https://github.com/qsgy-edge/euler/issues/63)、[#64](https://github.com/qsgy-edge/euler/issues/64) 交付。当前按合格 lexical 候选计算 BM25，多 lane 用 RRF，并区分检索返回和实际送达。账本记录 query/index tokenizer 版本、候选选择原因和 UTF-8 bytes 预算计量。实际 token 仍为 `unsupported`，费用为 `unknown`。

原文不可达原件经另一只读核验者复算：3 份请求与 JSON／SQLite 的 attempt 和 assembly 一致，35 个 ledger payload 摘要、10 个 source ACK 与两份 archive 一致，SQLite quick_check/FK 正常；canonical 探针的 30 个原件文件摘要及字节数全部匹配。这组补证没有读取或重跑 held-out、启用第三套题或调用外部 provider。B4 继续开放，初始 schema 未冻结。

#### PR #65 合并基线的组合验证

受测 head `248e5db57688da1711cf51432c73a890ded9a44a` 与合并提交的 tree 均为 `9c21dbcdf0d7d4cb42c33833cca33e445b6aabc9`。本机完整检查 **1044 通过、0 失败、1 跳过**。两轮 Windows、macOS、Ubuntu CI 共 **6/6** 成功，同 head 的 Greptile 为 **5/5**。[PR CI](https://github.com/qsgy-edge/euler/actions/runs/43181156057) · [push CI](https://github.com/qsgy-edge/euler/actions/runs/43181048945)

普通 Windows CLI 连续三次 loopback HTTP 200，覆盖首请求无种子记忆、BM25 顺序、同项目跨会话精确原文预取及 `source.expand(recordId)` 分页。完整 ReAct 回合保留原文，排序审计 metadata 留在账本。只读复核匹配全部 34 个原件摘要、三份 wire 请求与响应及 29 个 ledger event 摘要。原件为 `artifacts/t24-retrieval-closure-evidence/run-2026-11-12T08-04-37-963Z-5aee9774/`。这是开发组合证据，B4 独立首测判定仍保留。

#### 查询页与整包预算对照

`49f8702` 的公开合成 fixture 对照保存在 `artifacts/t24-b4-b5-next/envelope-59dc9941/`。Store 查询页 `byteBudget=4096` 返回 1 条记忆。相同问题在普通 CLI 的整包 `contextLimit=4096` 时以 `needs-input` 停止，未组装可发送请求或创建 attempt。`contextLimit=32000` 时发送 3 次 loopback，首包 5625 bytes，加上输出预留 1024 和安全余量 256 后占 6905 个估算单位。该路径实际送达 `memory.search`、自动原文及显式 `source.expand(recordId)`，RRF 由两个 lane 复算，wire 与 attempt、assembly 的摘要及字节数一致。实际逐候选 token／费用仍为 `unsupported`／`unknown`。该开发对照单列，独立复验的 4096 结果保留。

后续独立复验按 X-02 在释放前分别固定查询页、候选计量和整包预算。4096 保留为紧预算观察，普通 CLI 冻结送达采用已声明支持且预先冻结的整包配置。既有 0/27 及逐候选计量缺证继续保留。[复验清单](t24-retrieval-acceptance-plan.md#b4策略相关项与独立保留项)

#### 首测 24 个缺证案例的证据分布

从公开收据的 `cases[]` 选出 `verdict` 为 `evidence-gap` 的记录，按 `reason_codes` 分组。以下四组互斥，合计 24 个；共 48 条断言通过、42 条缺证。**24 个在原规格下都缺少自动装配观测**。该历史结论保留；后续按需口径仍分别观察 Store 返回内容与实际模型请求选入内容，不能由策略确认补写历史收据。

| 案例数 | 收据中的缺口 | 用全新开发数据验证什么 |
|---:|---|---|
| 16 | 仅登记 `ASSEMBLY_NOT_OBSERVED` | 开发对照已观察首个普通请求没有自动选入本地 `normal` 记忆，见上节。原首测按当时规格登记缺少逐候选资格复核、自动选入／排除引用与原因及 token 成本；此判定保留。后续改验实际检索后的资格、返回／送达引用、原因与成本；无查询不造排除账。工具读回和项目规则 guidance 仍分列，不改称原有自动选入已通过。 |
| 4 | 另有 `CANONICAL_TRANSITION_UNAVAILABLE` | 首测未能经受测接口建立所需的 4 次状态变化。用支持的操作生成新 revision 或状态，核对操作前后的权威记录、索引状态和查询结果；不能构造的变化单列。对未改变的数据查询，无法检验变化后的资格过滤。 |
| 2 | 另有 `SINGLE_FALLBACK_UNSUPPORTED` | 中文单字在 2-gram 路径返回 `unsupported-query`。先验证明确不支持时的慢路径；若已有可用回退，再从同一开发数据快照比较单字召回和非单字排序。首测没有成对结果，不能据此采纳回退。 |
| 2 | 另有 `GUIDANCE_ACTIVATION_NOT_INSTRUMENTED` | 首测只观察了 Store 读取结果，未记录 guidance 是否加载。给目标开发项目配置可识别的 guidance：先显式绑定该项目，确认能观测到加载；再用未绑定会话分别进行只读授权和仅模型自报范围的对照，核对加载记录与请求正文均未出现该项目的 guidance。 |

**跨案例的观测限制（不另加案例数）：**

- **排序和成本。** 旧独立首测可复算 24 条轮询排序轨迹，收据只有索引版本 `latin-cjk@3`，缺 BM25/RRF 分数、查询分词器版本和逐候选 token 成本。PR #65 已提供排序分数、两端版本和 UTF-8 bytes 计量。当前分页前排序、实际送达和 24 对 Store 同页预算派生比较已取证，逐候选实际计量仍缺。[X-02](../architecture/issues/12-build-evidence-experiment-matrix.md#x-02--eligibility--ftscjk-held-out-检索)
- **任务、环境与访问范围。** 首测的 Store 搜索使用显式 `query`，未观测到任务上下文组合查询，也未独立构造项目不可用和权限版本变化。开发数据应区分已授权、未授权、可披露不可用状态的项目，记录任务/授权版本、目标环境和实际读取范围；以真实 cursor/ref 检验任务切换、结束或撤销后的拒读。没有对应入口或宿主时标记缺证，不用 Windows 结果推算其他平台。

这份历史分布依据首测公开判定元数据。开发核对与独立复验分列，均保留原首测身份和结论。

### B5 历史失败处置与进程取证

| 项目 | 判定 | 原始证据与边界 |
|---|---|---|
| T14 transport-conflict / [#57](https://github.com/qsgy-edge/euler/pull/59) | **已闭合** | PR #59 合并为 `4d50e24`，三平台检查通过。冻结 head `8d397e3` 的 worker 原件记录 23 个独立 attempt、exit 0，按起止时间差为 9.889 秒，原限时 30 秒；T14 的 15 项合成检查均通过。 |
| T16 首次 Windows push 的 T02 / [attempt 1](https://github.com/qsgy-edge/euler/actions/runs/39539111231/attempts/1) | **超时已证实，内部阶段未知** | `47d5002` 的两文件 runner：24 pass / 1 cancelled，`crash-in-transaction` 测试在 15,002 ms 达到 15,000 ms 限时。[Windows 失败作业](https://github.com/qsgy-edge/euler/actions/runs/39539111231/job/119022514809)第 7 步原日志 734–743 行只记录 `evidence:memory` 的 16 项断言有 1 项失败、进程退出码 1，未记录失败子进程的 setup、writer checkpoint、kill 或 reconcile 时标。同批独立 cross-project 测试耗时 14,860 ms，不能由此归因为宿主负载。 |
| T20 owner receipt / `17d961e` | **已缩小阶段，内部原因未知** | 原 `t20-v7-check.log:578–580,821–844`：stdout、spawn 故障用例通过，receipt 用例在 180,043 ms 返回 `spawnSync ETIMEDOUT`。该轮遗留目录 `t12-1793019826519` 含故障 CLI 输出、raw SQLite 和两份错误记录：故意注入的坏行触发了 JSON 解析异常，随后的 raw-validation 错误引用了这份异常记录。后者在目录命名时刻后约 0.86 秒写出。没有 `focused-test.txt`。源码在该错误后同步执行两个 owner 测试，再写此文件。由此可把停顿缩小至 raw-validation 已落盘、focused 输出尚未落盘之间；没有当次 worker/系统 trace 区分具体子测试、调度或 I/O。该遗留目录 `processes/01-main.stdout.txt:4` 的 PID 10416 是打印 `remember-ready` 的故障 CLI，不是被同步等待到超时的 `scripts/evidence-owner-memory.ts` 的已知 PID。 |
| PR #61 本机 database restore 故障用例 | **门禁拒绝已证实，内部判定缺证** | `../euler-t24-project-rule/artifacts/project-rule-resume-check-ab369825/check.log:1094–1120`：`restoreSandboxSnapshot(backup.ts:52)` → `backup-worker.ts:271` 在注入点前返回 `maintenance-residuals-or-participants`；全量为 1014 pass / 1 fail / 1 skip。首次 sandbox 已被测试清理，未捕获具体参与者／残留判定。三次定向复跑、三次带门禁诊断整组复跑和最终全量均未复现；不登记为根因已解决。 |
| PR #61 Windows push 的 session-ready 等待 | **测试观察窗口已修正，未归因底层耗时波动** | 新规则测试原 15 秒观察窗口先于前置检查结束。经 owner 确认，仅配置 transport 的会话对齐既有 150 秒测试观察窗口；无 transport 仍 15 秒，产品 prerequisite 120 秒与模型预算不变。最终六项 CI 全通过；不将窗口修正作为性能根因结论。 |
| T15 全 prerequisite 进程树 / Windows | **已测场景通过** | 实际 `remember → model inspect → stop`，未替换 `execFile`。在 CLI、Node test runner、test worker 和更深子进程同时存活时发送 stop。三轮均报告 cancelled、CLI exit 0、独立 loopback 接收 0；无终止策略的 Windows Job 分别累计 17/18/18 个进程，CLI 退出后 active=0，未调用清场终止。后两轮用内核退出时间核对，stop 时在场的 7 个后代分别全部先于 CLI 退出，最晚一个提前 8.818 / 8.575 ms。 |
| 同一取消路径 / WSL2 Linux | **后代会短暂晚于 CLI 退出** | 两轮实际 stop 均零发送。stop 后 21 ms 的采样中 CLI 已以 0 退出，各有 1 个同一隔离 session、已重新挂接父级的进程仍在运行；62 ms 时均已自然退出。另一次未达到采样条件，未发送 stop，不计入这两轮。macOS 没有同类进程级取证；Linux/macOS 生产支持仍为 deferred。 |

**T16 同次 CI 的独立对照。** 首次 Windows 作业的 `evidence:memory` 在两文件测试结束后，用另一 sandbox `…-MVqD0p` 执行同名场景。`writer/stdout.jsonl:2–3` 记录 PID 4992 到达 `uncommitted`；收据记 writer 被 `SIGKILL`，`reconcile/stdout.jsonl:2` 记录 `operation:null`、读回的 revision 1 与 writer 启动前的记录一致。原件在 `artifacts/t16-ci-47d5002/windows/t02-2026-10-21T03-40-49-752Z/` 的 `crash-in-transaction/`。该目录 13 份文件及同级 `tests.stdout.txt`、`tests.stderr.txt` 共 15 项摘要均与 `summary.json` 匹配；收据 SHA-256 为 `6f40e4d0ea2a533d475ecc6a2b124bd1bd8ef35672d041cca3a3b87d7bc75394`。这是同一提交、同一作业的成功实例；原超时实例未留下可关联的 PID、checkpoint 或分阶段时标，B5 维持原判。

#### Context HTTP 接收器差异

旧测试接收器逐块解码 Buffer。实际第 7 包的一个三字节字符跨块，接收器生成三个 U+FFFD，记录长度从账本 14,624 增至 14,630 bytes。旧基线 `475fc45` 可复现，恢复该码点后摘要和长度均与账本完全匹配。原失败与诊断对照保存在本机 T15 工作树 `artifacts/t24-g3-runner/`。

本地提交 `a39d703` 在 `apps/cli/test/context-http.test.ts` 使用流式 UTF-8 解码，保留请求摘要和账本的精确比对。Windows 的 `full`、`skip-expand`、`reject` 三项定向测试均通过。同一测试树的 `npm run check` 完成类型检查、构建和测试，1,054 通过、0 失败、1 跳过。本机 T15 工作树 `artifacts/t24-context-http-fix/` 保留 `targeted.log` 和 `check.log`，全量日志 SHA-256 为 `e643b6962c6ccdd68dd064ba621e2a46502f5fec6fda1c091000f29029a4a18f`。B5 两次历史超时和备份门禁拒绝仍待归因。

**历史超时复跑。** 两个历史提交使用各自 lockfile、全新合成目录、空 Jiti cache、Node v24.18.0 和原限时，在 Windows 顺序运行；T16 保留原来的两个并行测试文件。普通/分阶段冷复跑中，T16 目标用例分别为 2.449 / 2.671 秒，第二轮依次观察到 setup、未提交 checkpoint、强杀与 reconcile。T20 的 receipt 目标用例分别为 33.555 / 43.955 秒，第二轮 nested focused runner 占 42.391 秒并返回 0。两次历史超时均未重现；复跑时长不用于解释原失败。T20 的目标重放没有模拟原全量 suite 的宿主负载。原全量于 2026-10-26 13:09:01 UTC 结束；另存的 `t20-owner-receipt-cold.trace.jsonl` 首条记录为当天 13:28:06 UTC，不能作为原超时现场。

**T20 全量上下文复跑。** 在原提交 `17d961e` 和原 180 秒限时下，以独立临时根运行完整串行 `npm run check`。原 receipt 目标用例 **32.841 秒通过**，其中嵌套 owner-memory 测试用时 31.386 秒，exit 0。历史套件合计 741 通过、3 失败、1 跳过。另三项分别是 guidance 返回 `unavailable` 和两项 context HTTP 在前置检查失败。保留长临时根时 guidance 定向复现，改用较短的独立临时根后三项定向 **3/3 通过**。原件 `artifacts/t24-b5-t20-full/run-b5bb3110b7184e56bf58edb511e90d03/` 保留全量、路径对照和进程阶段，原 180 秒停顿仍缺当时的阶段证据。

**原件与归属。** `D:/GithubRepositories/Agent/euler-t24-resume/artifacts/t24-b5-4d50e24/` 保留两次历史超时样本、按原提交隔离的冷复跑和逐阶段 trace、Windows Job 与 Linux /proc 样本。PR #61 的原失败与最终成功日志分别保留于上述 `project-rule-resume-check-ab369825/`、`project-rule-final-check-494b0afa/`；后者的 `maintenance-capture.mjs` 是仅供取证的诊断探针，不是产品或必跑检查。原失败日志 SHA-256 为 `99ae8fbbb5b3d67ab42ef443c8d2ea99171f4ef93c544b70ce69915088680f1a`；首次维护门禁 observations/residuals 未留存。

PR #61 最终 head `c3a6993`（tree `dea7613`）的 database restore 单用例有三次带诊断定向运行，均为 1 pass / 0 fail，门禁均 `acquired: true`。[B5 定向取证索引](t24-retrieval-experiment-index.md#b5本轮独立取证)保留这三次的观测字段；2026-12-01 复核时，所列临时原件目录已不可读。PR #65、PR #67 的本机全量各记录两次 `acquired: true`，各轮的参与者／残留观测数依次为 2／8、4／9。PR #65 原件在 `artifacts/t24-full-2f2ecb9259df420599dd5cb7c8a2834f/`，PR #67 原件见上节。原门禁拒绝仍缺现场判定。

`artifacts/t24-b4-b5-next/restore-gate-ce9211cb/` 在 `49f8702` 的合成库用实际 CLI 对照了存活参与者和未知文件两类门禁拒绝。两次拒绝均无恢复操作，archive／receiver 摘要未变。清除测试阻塞后恢复完成，fence 回到 `open`。两次 CLI 报错相同；区别在 `maintenance.jsonl:1–4`：第一次拒绝有 2 条 `alive` 观测、8 个残留均为 `expected`；第二次拒绝时 5 个参与者均为 `absent`，有 1 个 `unexpected / unexplained-residual`。随后的两次获准也分别有 8、9 个残留，均为 `expected`。应取拒绝当次的状态与原因，不能按条数归因。该 JSONL 的 SHA-256 为 `1c2d5bd7790440a4cf873f0b645751e876576035de3fadd61be606d262267474`；原 PR #61 缺当次状态，原因仍未确定。

**同路径首次 restore 拒绝取证（Windows `fb03cd3`）。** `backup-faults.test.ts` 的原 database-crash 用例不改产品代码，以外部诊断插桩保存实际 `acquireMaintenance` 返回、fence、活动行及 Windows 进程创建／退出记录。正常臂原测试通过：首次 worker 门禁 2 个参与者 `absent`、8 个残留 `expected`；强杀后的独立 resume 进程先获准续办同一 prepared operation，释放 fence 前再检查一次并获准。第二次检查时独立 SQLite 连接仍读到 `prepared`，写事务内已更新为 `complete`，并非再次准入。拒绝对照只在合成目录加一个未知文件，原 worker 在 `backup.ts:52` 首次门禁拒绝并于预期 crash 之前退出：2 个参与者 `absent`，8 个 `expected`、1 个 `unexpected / unexplained-residual`。当时尚无 `store_restores` 记录，未启动 resume；测试清理前保全 5 件原件，复核数据库完整性和摘要。两臂均无外部模型请求、无残留子进程。`artifacts/t24-b5-restore-first-gate/verify.py` 复算的 OS 收据 SHA-256 依次为 `390fa1064bb5708cfb675f519b17603af0fa0c0b20f63ebee9197276d1453725`、`fbaceb155a4d303b1c6e572d6911ddd20da755693303cdaf0ec815fae7c12d1d`。人为拒绝验证现场能保留；PR #61 原拒绝仍无当次原因证据。

**另案：12-04 项目规则 purge。** `artifacts/t18-owner-policy-20261204-045246/checked-tree.log:95,811,1155–1158`（SHA-256 `fcd6a377aea559331760a06c5d5844ea099d0910e4629b69df7da3294941a722`）中，同名 database restore 测试通过；失败的是等待 `purge-preview` 的另一用例。该次维护门禁有 8 个 `absent`、1 个 `alive`（活动 `ff99e5af-3f39-4001-ba68-0bfe415ba948`，PID 59448，05:55:28.448 UTC，`incarnation:null`），9 个残留均为 `expected`。此活动阻止本次取得维护独占；同期日志没有把活动 ID 绑定到进程登记、角色或 OS 创建/退出记录，仍无法区分原参与者存活与 PID 复用。这次拒绝和 PR #61 的 restore 是不同现场。

**同路径进程身份取证（Windows `e119d0a`）。** `apps/cli/test/project-rule.test.ts:149` 的原用例 1 通过、无失败，9 次实际维护门禁均获准。首次门禁 9 个参与者均 `absent`、9 个残留均 `expected`。两次会话前置检查的活动行均只有 `launch_pid`；按登记的 reservation、`session-prerequisites-started` 和 Windows Job 中持有的进程句柄对齐，两只 runner 分别在首次门禁前约 0.972 秒和 12.795 秒退出，即使进程句柄仍由取证器持有，门禁也将其判为 `absent`。

另用合成会话在真实前置检查尚活时执行 `maintain`，首次门禁拒绝。三条 `alive` 活动中两条属于同一会话 CLI，另一条只有 `launch_pid`；其 PID 22208 与父会话 PID 56768、活动登记、`session-prerequisites-started` 及 Windows 进程创建／退出时间全部对齐，门禁观察后约 7.901 秒才退出；7 个残留均为 `expected`。拒绝时保全的 SQLite/WAL 复读确认该活动仍为 `alive` 且 fence 为 `closing`。随后取消维护，fence 打开。`overlap/session.jsonl` 和 `overlap/cli-56768.jsonl` 记录前置检查正常退出后，旧会话返回 `admission-closed` 并以 1 退出；对照脚本将未到达 `session-ready` 记为失败。两组均无外部模型请求、无残留子进程。原件和 `python -I -B artifacts/t24-b5-purge-process-e119d0a/verify.py` 只读核对入口在 `artifacts/t24-b5-purge-process-e119d0a/`。人为重叠只验证取证链能认领当前进程，未重现 12-04 原用例的单条 `alive`，不用于给原案或 PR #61 restore 归因。

**B5 原件复核与停点。** 已按保留清单复算 22 份历史证据副本（T02 3、T20 17、T57 2），另复核 T16 同作业成功对照、两起维护拒绝的原日志及 restore/purge 两套进程取证收据。T16 仍缺超时实例的阶段时标；T20 仍缺原证据进程和嵌套测试是否启动的同期记录；PR #61 restore 缺拒绝时参与者与残留判定；12-04 purge 缺活动 ID 与进程身份的同期绑定。没有新增可归因原件，不复跑旧案取代归因。将来若同路径自然失败，按确切 HEAD、调用路径、第一次拒绝和同一时间窗保全；新失败单列，归因仅对可绑定的实例有效。

#25 登记的 GitHub 前置均已关闭。B5 保留 #2/T02、#12/owner-evidence 两次历史超时、#20/T20 备份恢复维护门禁拒绝、12-04 `purge-preview` 超时及 [PR #78 Windows Info 恢复拒绝](#pr-78-windows-info-恢复拒绝)的原始判定。Linux 的退出顺序单列，不计为 Windows 失败。规则擦除中断恢复 P1 和 #38 的 T15 轮询竞态已有独立修复证据，不重新打开，也不用于关闭其他未解释失败。

#### 四案的当前风险对照

以下均为 Windows `8cf9765decbddfbe960eb2c87f1470617aa2b534` 合成实测。至 `9197645` 的代码差异限于未知送达告警和两处测试，不改变下列路径。[PR #77](#pr-77-三平台复算) 的 Windows 制品 `verification.log` 第 460–461、585–587、73、1127 行分别记录四案的对应回归；其中 T20、项目规则清除的 CI 夹具未覆盖下列完整进程链，不能替代本机取证。原件相对本机 `artifacts/t24-dispatch-fix/`，`check-b5.py` 在临时副本复核数据库与 WAL。独立复核直接读取 14 份主快照及对应 WAL，完整性检查通过，外键检查均为零行。未发现重复提交、未获准删除或中断后无法续办的证据。按[首次 CLI 历史失败处置](../architecture/issues/12-build-evidence-experiment-matrix.md#首次-cli-历史失败处置)，owner 已于 2026-12-12 逐案接受下列时序或可用性余险。仅解除这四案对 T24 的阻塞，不改标为 PASS 或已归因。有新增同期证据时复审对应结论；新失败独立阻断。

| 历史案 | 当前对照及原件 | owner 决定与未解事项 |
|---|---|---|
| T16 | `t16.log` 指向 `artifacts/t02-2026-12-12T09-09-29-001Z/`，73 份文件摘要匹配。`47d5002` 与 `8cf9765` 的 [两文件 runner](../../scripts/evidence-memory.ts#L238-L243) 与 [恢复测试](../../apps/cli/test/memory-recovery.test.ts#L9-L46) 均未改动。外层限时 30 秒，单例 15 秒；`tests.stdout.txt:1–2` 分别为 1,317.7952 和 1,239.3119 ms。另跑的两份快照不沿用这些用时：事务内强杀后查询为空，提交后确认前强杀只查到一次更正；分别有 3/4 个事件、1/2 个修订、4/5 个投影任务，两臂均只有一个 Host Info 任务。 | 接受事务内强杀测试偶发超时风险。原超时阶段未知，不外推为断电安全。 |
| T20 | `full-stdout/`、`full-receipt/` 的故障外层在 18.795/20.749 秒退出 1，均保留原 180 秒限制，每臂均真实运行两个嵌套测试文件，合计各 33/33。故障 CLI 的原始库无记忆、投影或请求写入；含正文的拒收对象只在受控原件中，公开摘要不含正文。该对象引用的是拒收前的控制台摘要，按 [runner](../../scripts/evidence-owner-memory.ts) 的原序列化规则可复算；实际控制台已替换为安全失败信息，不把被拒对象当作通过收据。 | 接受收据验证偶发超时风险。原停顿原因、达到限时时的进程回收情况未知。 |
| PR #61 | `restore-gate-d2119acd/` 同库依次因会话存活、未登记文件而拒绝，均无恢复记录或事件。解除后 `backup-worker.ts` 在 database 点中断，`phase-3` 为 prepared 且 fence 未开放；PID 5508 接替 9208，在 `phase-4` 完成同一 `fe7ae5c3-ec08-4d94-8153-8445c859ad46`，唯一恢复回执未变，fence 开放，新会话成功。 | 接受恢复首次被拒的可用性风险。原拒绝时的参与者与残留未知。 |
| 12-04 | `purge-real/` 的写、读会话均执行真实的十文件前置，PID 41192/2468 在首次维护判定均为 absent。额外活动会话 35320 使首次获取被拒；解除后同一维护进程预览、提交并完成。拒绝与预览阶段记忆、请求、归档和项目文件未删。预览清单 `6063ceaa…` 的 23 表 133 行原像和变更范围相符；项目文件仅清空批准区间 `[46,97)`，原 BOM 与无关规则不变。独立请求及检索词保留，不代表全局关键词擦除。 | 接受项目规则清除预览偶发超时风险。额外会话改变等待窗口，未重现历史 PID 时序，不推断当时的阻塞者。 |

#### PR #78 Windows Info 恢复拒绝

**第五案：owner 已于 2026-12-12 单独接受偶发拒绝、等待与显式续办的可用性余险。本次首败仍未归因，保留失败判定。** `1fe780e` 的 [Windows 测试分片](https://github.com/qsgy-edge/euler/actions/runs/48973184140/job/150628577997) 首次在 `backup-info.test.ts:31` 收到 `maintenance-residuals-or-participants`；[汇总作业](https://github.com/qsgy-edge/euler/actions/runs/48973184140/job/150631735905) 拒收失败分片，不是第二次恢复失败。原件 `artifacts/t24-ci-5bd68ca/` 的 `win-part1-attempt1.zip` 中 `verification-part1.log:802–811` 没有当时的门禁判定或恢复状态。不得据此判定尚未写回，也不能把该次失败归因于 PID 复用或套用前四案的接受决定。

Windows 合成对照（`artifacts/t24-restore-78/`）：`pressure1` 和 `pressure2` 均在五个同步 CLI 进程退出、PID 探测返回 `ESRCH` 后，由另一真实进程占用旧 `backup` PID，入口判 `alive`，无异常残留；`release1` 中占用旧 PID 的新进程在门禁前退出，两次检查均放行。`unconfirmed` 的探测拒绝产生 `unknown`。`entry` 与 `release` 分别在取得独占前和写回后注入未登记文件，错误码相同。前者退出后围栏为 `closing`、没有恢复计划，Info 保留恢复前内容；后者为 `exclusive`、计划 `prepared`、已有安装事件，Info 与快照一致。这些受控反例证明了可行的失败路径，不替代首次现场。

`backup-info.test.ts` 进入 Windows 既有 PID 敏感串行组，减少同一 runner 的并发进程复用机会，不能排除外部进程或恢复进程本身取得旧 PID。测试辅助程序 `runBackupCli` 在 `restore-snapshot` 拒绝时记录实际阶段、进程观察及异常残留摘要；Info 用例另记前序退出 PID、退出后的围栏、恢复状态与 Info 摘要。产品的退出证明、残留检查和失败判定不变。[三平台 CI](https://github.com/qsgy-edge/euler/actions/runs/48978584343) 的通过只证明对应候选和场景。

**同库续办复核（Windows `d040447`）。** 两组独立的合成沙箱分别在入口和写回后注入未登记文件。拒绝后普通运行均被阻断；移除本组注入文件后，显式选择原快照。入口组此时才创建恢复操作；写回后组沿用同一 `operationId`，再次写回载体并安装数据库，恢复事件仍只有一条，回执和原件登记未变。不能据此声称物理写入只有一次。

两组共 20 个数据库状态的完整性和外键检查通过。每组的原件库与 WAL、三份载体均与登记摘要一致，原件保留恢复前三批，当前库恢复为快照两批。每组 5 个旧 owner 的封存均匹配；旧会话被拒，接收器无新增送达，新会话各有一笔与账本一致的合成收讫。未发现误写、原件丢失、提前开放、重复发送或阻塞解除后无法续办。阻塞持续时仍可能无法恢复，不承诺等待上限。

本机 `artifacts/t24-b5-case5/` 的 `check.py` 和 `audit.jsonl` 对应以上两组；`evidence.sha256` 索引 271 份文件，清单 SHA-256 为 `0c706b3ff95f8023c6596dd6b4873ccb1ea4cf60c94465faf2e5d70cabac7d15`。按[历史失败处置条件](../architecture/issues/12-build-evidence-experiment-matrix.md#首次-cli-历史失败处置)，本次决定仅解除该次首败的阻塞，不计 PASS；新增同期证据须复审，新失败独立阻断。

## 初始 schema 冻结缺口

[首次物理契约](../architecture/issues/13-select-target-v1-migration.md#decisions--physical-contract)与 [I03](../architecture/issues/15-euler-v1-spec.md#i03-持久化数据根与-schema-冻结)要求先通过已启用表族及不变量。冻结前采用**方案 B**：一次性实验库不做旧格式兼容迁移，旧 schema 版本或 `schema_meta.ddl_hash` 不匹配时直接拒开、保留原文件、不自动清空。`probeSchemaVersion` 固定为 `40`，并由 `checkStoreSchema` 同时核验 `user_version === 40` 与 `schema_meta.ddl_hash === probeSchemaDigest`。

以 `3fa41f5` 为方案 B 起点，本机 Windows 候选 `af01a58db781f4f46ecfd9f3b3d2902903640da5`（tree `949d68997e416c32dc38c1fd2c3c9181a6b0d199`，分支 `fix/t20-migration-invariants`，schema `40`，独立迁移测试副本 `41`，DDL SHA-256 `a424e5b7ac4b278187c8fd3bd29057b84dc0387f302fdaaea538c9689ed3c754`；其 `packages/` 与 `apps/cli/src/` 与 `28eb3009857e5a7cf08906380eb6059ea6e11e73` 字节一致）完成以下 Windows 本地合成受控项复验：

- **X-03/search：租约接管、分词器升级与源重建核验（Windows 合成通过）。** [projection-recovery.test.ts](../../apps/cli/test/projection-recovery.test.ts) 与 [ProbeStore](../../packages/core/src/store/probe-store.ts) 覆盖共享 FTS 租约围栏、claim／upsert／watermark 杀点过期接管、第二次事务失败时的租约补偿释放（提交成功后才标记已释放）、临时表 `search_fts_next` 回填校验后原子切换，以及源重建前对 `lifecycle`/`verification`/`exposure_mode` 与提案范围的双向核对。
- **I03 / X-01：核心门禁类型化与审计对齐（Windows 合成通过）。** 请求恢复、准入与 `episode` 验收采用 `request_events` 非脱敏全扫描与类型化事实校验：`#readRequestLedger` 强制每个 attempt 对应的 `started`/`finished`/`reconciled` 及每个 assembly 的回执唯一；`completed` 终态提交、活跃 `agentStatus()`、恢复授权、capture／`episode` 门禁与 `auditStore` 统一校验已收讫的最终 assistant 回复（核对 `response_stop='end'`、原始归档 `role='assistant'` 与字符串 `text`、`calls=[]` 及 `model/request-attempt-finished@v1` 终止原因，仅保留经批准且带写入回执的 `owner-project-rule` 例外；已恢复历史会话在只读诊断缺少归档读取器或恢复围栏已撤权时仍校验 `finishReason` 与类型化终态）；`capture/step@v1` 步骤事实以复合外键 `(run_id, attempt_id)`、claim head、callId、来源身份并与冻结 `assembly.route` 的 `role`/`fallbackOrdinal` 绑定核验，驱动 `CaptureRun` 恢复与工具结算。`request_runs` 预算在账本读取与审计时逐行核验，`capture_work` 全部 8 项预算在运行时读取、capture 派发准入／发送前（`#requestIntentCurrent`）与审计时逐行核对类型化列、JSON 与关联 `request_runs` 预算；`request_events` 索引与 `request_assembly_memories`（替代 `json_each(used_memories)`）按 `PRAGMA data_version` 缓存校验，并在 `restoreSnapshot` 后重置缓存版本。`capture_jobs`（`lane`/`target_record_id`/`expected_head_id`）、不可变原始范围表 `capture_job_sources`、`capture_work` 比较指针与 `capture_work_sources`（执行与审计共用 `#stepRawSources`，仅允许当前或最后评估 peer 及对应未解决反馈）、`verification_runs`／`verification_evidence`／`verification_source_units`（普通 `verify`、`auto-revise` 双向核验事件载荷与 `pass` 非空证据，`#replayComparisonChain` 与 `#checkComparisonEvidence` 在不重读已撤销原文的前提下对 `pass` 与非 `pass` 比较结果均核验库内 `evidence_json`/`evidence_hash`、`verification_evidence` 及 `verification_source_units`）、`comparison_peers`、`memory_events` 比较／替代／`automatic`/`lane` 列及 `owner_fences.coordinator_pid` 均以类型化列、NULL 安全 `CHECK` 约束、复合外键和触发器约束；比较状态与重复候选结算由 `comparison_origin_id` 全序列无过滤重放驱动（审计从比较事件反查 `capture_work` 指针，拒绝空指针、回退或缺失工作行），反馈回滚由类型化 `supersede` 链驱动，遗忘抑制由类型化 `memory_applicability` 与 `provenance_refs` 驱动。`logical-purge.ts` 同步登记新增表列，预览与提交对齐 `request_events` 动作（`agent/event@v1` 与 `capture/step@v1` 标为 `redact-ledger` 并清空 `attempt_id`；模型生命周期事件在同时脱敏且删除对应输出时执行 `redact-and-rotate-attempt`，已脱敏账本后续清除对应输出时可执行 `rotate-attempt`），清除闭包排除 `budget_hash` 防止跨无关 run 误扩展；`shadow-writes.ts` 登记 `capture_job_sources`，[shadow-receipt.ts](../../scripts/shadow-receipt.ts) 校验归档 `1,048,576` 字节上限、末尾换行、规范事件字节、事件身份唯一性与归档头，单次解析来源行并独立重建完整 `SourceAck`，复核 `capture_jobs`（`lane`/`original_source_identity`/`source_project_id`）、`capture_job_sources` 及 `capture_work_sources` 全列摘要。上述反例已纳入 [backup-relations.test.ts](../../apps/cli/test/backup-relations.test.ts)、[capture.test.ts](../../apps/cli/test/capture.test.ts)、[capture-run.test.ts](../../apps/cli/test/capture-run.test.ts)、[memory-evolution-boundaries.test.ts](../../apps/cli/test/memory-evolution-boundaries.test.ts)、[purge-closure.test.ts](../../apps/cli/test/purge-closure.test.ts)、[shadow-handoff.test.ts](../../apps/cli/test/shadow-handoff.test.ts) 与 [projection-recovery.test.ts](../../apps/cli/test/projection-recovery.test.ts)。
- **X-12：每日备份限额、迁移副本与清除闭包（Windows 合成通过）。** `store_snapshots` 以类型化 `data_hash` 与状态列支撑每日唯一索引及限额判定；[迁移副本校验](../../apps/cli/test/support/backup-migration.ts)在 `40 → 41` 三个边界（成功、提交前中断、提交后中断）通过逐表行集合深度相等校验（`isDeepStrictEqual`）核验 80 张原表、131 行保持一致（含 4 条 stream、1 条执行事件、1 条请求 attempt、2 条 memory head、2 条 intent head、2 条 `capture_job_sources`、3 条 `capture_work_sources`、1 条 `comparison_peers`），并保留原快照不变。
- **Windows 本地复验原件（`af01a58`，Windows `10.0.28120` x64，Node `v24.18.0`，SQLite `3.53.1`，零外部模型请求）：**
  - 类型检查（`npm run typecheck`，`artifacts/t24-storage-af01a58/typecheck.log`，SHA-256 `8fa1cf5506304e8abac55868e7f1a136c9b1dde57a3981a382da4c21ea129a6f`）与构建（`npm run build`，`artifacts/t24-storage-af01a58/build.log`，SHA-256 `8fe4571ad4e1c8d99b7bc7e6576a20f57e5d161cc24c4d631421068c0431e2c1`）均退出 0；全量测试（`npm test`，128 个文件：91 并行 + 37 串行）共 **1,370 项：1,369 通过、0 失败、0 取消、1 项非 Windows 文件能力用例跳过**。完整日志与索引见本机 `artifacts/t24-storage-af01a58/test.log`（SHA-256 `af29d7f260d1495973b2a2003a020562198726df3c964fcb94e4ff437e3c3705`）与 `artifacts/t24-storage-af01a58/summary.json`（SHA-256 `d6bd5068803bc2be3ca807865d5197f4d236f3cf83817e22a95945f238a032a4`）。
  - 顺序执行的 8 项合成场景均通过，正式收据完整性未通过：T13、T14、T20、T21、T22b、T55 原件缺 SQLite 版本，其中 T13、T14、T55 另缺 tree hash，T55 还缺架构。以下为原件各自报告的场景结果，不以汇总环境替代缺失字段（`evidence:shadow` 绑定 `af01a58`；其余 7 项绑定 `packages/` 与 `apps/cli/src/` 字节一致的 `28eb300`）：
    - `evidence:backup`（`28eb300`）：`pass`（61/61 场景、121/121 契约测试、3,579/3,579 文件摘要一致），`artifacts/t20-1797197425891/receipt.json`（SHA-256 `252082fdcb889f77c053e0c15789240418bf878cbb2129dd474b57ad0d3504f7`）
    - `evidence:capture`（`28eb300`）：合成 10/10 通过（保留真实 provider `evidence-gap`），`artifacts/t13-2026-12-13T21-37-28-807Z/receipt.json`（SHA-256 `ac3c51740fe44b36fd5d7f4a0d84cf9d98c5a378ef547ce6b47f658b30ebad01`）
    - `evidence:memory-evolution`（`28eb300`）：合成 15/15 通过（保留真实 provider `evidence-gap`），`artifacts/t14-2026-12-13T21-38-03-105Z/receipt.json`（SHA-256 `506df3467a8c3b7bcaa140bab43567839e8964db3828a599996fd5499c04896c`）
    - `evidence:purge`（`28eb300`）：`pass`（25/25 场景、627/627 文件摘要一致），`artifacts/t21-1797197978059/receipt.json`（SHA-256 `4803731e2eb146290799d3d6aa3eba7ab498429cfe0e7099a1ceeeec148f9fa5`）
    - `evidence:controlled-cleanup`（`28eb300`）：`pass`（15/15 场景、5 个串行契约测试套、687/687 文件摘要一致），`artifacts/t22b-1797198082736/receipt.json`（SHA-256 `b85b8f266271b24164f5c59a2b08e37e5ba54f4d3e7d9c6ba0b098d1b927f497`）
    - `evidence:scope`（`28eb300`）：`pass`（13/13 项，4 次本机回环 HTTP），`artifacts/t55-1797198486342/receipt.json`（SHA-256 `37d2f0922e7db96b7e903b658140a0fc67e5fa4bd84ac9324d50411a04037272`）
    - `evidence:persistence`（`28eb300`）：`pass`（95/95 断言），`artifacts/t04-2026-12-13T21-48-46-562Z/summary.json`（SHA-256 `5d183c7cbdb8cd4374934b0e6a17de97ea23bfb45630bd8d037513a05f86c665`）
    - `evidence:shadow`（`af01a58`）：合成机制 `pass`（12 对、18 个故障／控制案、`externalDispatches: 0`），`artifacts/euler-t25-Ai5rG7/evidence/receipt.json`（SHA-256 `78a77da69c741edba6d752a91dea6b1a6975e3f86b3b0e86fd54ba519a0a6e37`）与 `report.json`（SHA-256 `446b8b3e40e4b9c9c82ffd83de65a1a9a5afab9aca7f189aaae18cc23b26ccd3`）
- **适用边界与剩余冻结前置：** 以上结果仅覆盖 Windows 本地合成环境，尚未运行 `af01a58` 的三平台 CI（Linux／macOS／Windows）。B3 的 [X-14 官方三组配对](#2026-12-14-官方三组配对)另在 `6d8cd70` 实测。既有历史迁移基线 `6785f8e`（schema 39→40，74 表 125 行，`artifacts/t20-1797155580428/receipt.json`）保留为历史记录。

**候选 `6d8cd70` 的核对边界。** [投影恢复](../../apps/cli/test/projection-recovery.test.ts)覆盖来源和提案的 owner、项目与代次错配，不能结算错误任务。[请求账本](../../packages/core/src/store/probe-store.ts)按会话与 attempt 绑定每条前台响应，核对后台步骤的归档身份；用量、终止原因、assembly 关联、后台阶段／回退序号及原始 scope 使用类型化字段。计数适配器的终止原因例外须与冻结的计数组装信息一致。该候选的实验 DDL 摘要为 `32042e43e77de01352b92fdb58cc72595dde1e93e60b401871d128b232529320`，不能用同为 schema 40 的历史收据替代。

### X-03 小积压读取与 X-12 约束校验

**Windows 合成测量。** `b18d6ad06f0016cb22ca73e7e46e2972340121c8`（tree `bb441574d1b982dc7e576e60f65fc8065d6766b1`），Windows 10.0.28120 x64，Node 24.18.0，SQLite 3.53.1，无模型请求。测量范围是本地记忆 search lane。worker 在 watermark 点被强杀，未提交文档数为 0，3 个任务仍待处理。接管者在真实 30 秒租约到期后结算 3 个任务，重放新增 0 个。全程 151 个任务全部完成，最终积压 0。重建前后各 50 条投影与当前有效记录的 ID、revision、代次及内容摘要双向一致；首 32 条查询结果及顺序一致。

每组先连续写入 16 条新记忆（48 个任务），再按下表批量处理。延迟从每条写入返回算到其全部任务结算批次返回，包含等候同组写入，按 nearest-rank 统计。各组共用递增语料，仅为小样本观测，不设吞吐或线上延迟承诺。

| 每批上限 | 实际批数 | 每批 p50 / p95 (ms) | 结算延迟 p50 / p95 (ms) |
|---:|---:|---:|---:|
| 1 | 48 | 7.465 / 10.144 | 460.605 / 494.413 |
| 8 | 6 | 36.945 / 49.796 | 372.141 / 482.848 |
| 32 | 2 | 71.997 / 133.497 | 351.775 / 587.297 |

本机 `artifacts/t24-x03-b18d6ad/receipt.json`（SHA-256 `93c860c23392428efc66db9f8d469f9adf42461055c58d41da4a15deaadf4358`）关联进程记录、测量输入与两份 SQLite。保留这些原件时，从仓库根目录执行 `python -I -B artifacts/t24-x03-b18d6ad/verify.py` 离线复算。此收据不替代最终候选其他场景或三平台 CI。

- [本地检索](../../apps/cli/test/memory-retrieval.test.ts)：底层查询保留滞后诊断；`memory.search` 首页遇到 `index-lag` 时最多补一批 32 个本地任务，再按原条件查询。超限、租约占用、分词器异常或投影哈希损坏时不返回事实正文。`2274f18` 的[修订对照](../../apps/cli/test/search-projection.test.ts)另验证 `source_seq` 与旧 revision 不一致时不覆盖损坏行，不计入上述计时。来源失效走重验，跨项目和分页不自动重查。[owner ask](../../apps/cli/test/owner-memory-cli.test.ts)在检索触发资格回滚后收集有界增量，发送前仍需交付 Info。
- [备份恢复](../../apps/cli/test/backup-recovery.test.ts)：按当前 DDL 生成参照库，核对实际约束。同版本快照缺触发器或唯一索引被同名普通索引替换，即使重算文件及清单摘要也在关闭准入前拒绝。缺唯一索引的原库不能发布备份，可用健康快照恢复。单独损坏 FTS 时拒绝备份但保留重建能力。
- **归档身份（[10 §9](../architecture/issues/10-choose-storage-projections.md)）：** 主事件保留随机 UUIDv4，幂等子事件按用途派生 UUIDv8，不新增映射。[后台工具归档](../../packages/core/src/store/request-ledger.ts)与前台共用 [sourceEventId](../../packages/core/src/contracts.ts)，以 `capture-tool`、attempt ID 和 call ID 派生地址，Historian 正文和纠正摘要分别绑定 job ID 和 operation ID。[崩溃续办](../../apps/cli/test/capture-source-recovery.test.ts)重用同一地址，只允许声明调用的会话结算未完成的工具。工具结果在记账前也不能作为原文展开，另一会话复制同一 ID 不构成归属。[旧格式拒开](../../apps/cli/test/persistence.test.ts)先于创建写连接，避免拒绝不兼容库时把 WAL 回写到原库。

### Windows 候选复算

**本地合成范围：** `bd6c93e2b7d7a960dd42166cae156c2c434ebe1a`（tree `2ce17aa218edc46d795321631c0642c8b88c8e27`，schema 40，DDL SHA-256 `b2c05cc99c043f8d9a0b35df06ae00fa23e2e5b6117cc81b35e4037a1729bfb2`）。Windows 10.0.28120 x64、Node 24.18.0、SQLite 3.53.1，未接入真实供应商。实现改动走分支与 PR。`npm run check` 退出 0：类型检查、构建和 128 个测试文件通过，1,389 项通过、0 失败、1 项跳过（仅适用于不支持文件能力的操作系统）。

| 本机收据目录 | 合成观测 |
|---|---|
| `persistence` | T04：95 项，覆盖身份、事务中断、恢复、并发与负控。 |
| `capture`、`memory-evolution`、`historian` | T13 / T14 / T19：10 / 15 / 6 项。110 次尝试、109 条接收，差额为发送前中断；按归档字节核对工具结果和 Historian 发布地址。 |
| `context` | T18：原生 11 项；交付层将交接检查分成两项。三个主 run 各 4 / 1 / 1 个窗口，按 `agent-custom@1` 记账，接收器分别核对 9 / 5 / 3 次请求。旧授权跨会话的负例最终取消，组装、尝试、收讫均为 0。未独立观测具体异常与临时交接文件删除时点。 |
| `scope`、`purge` | T55 / T21：从 CLI、SQLite 及适用的回环原件重判 13 / 25 项。T55 仅核实清除前后两次备份均报告创建成功；未留存清除后的备份库。 |
| `backup`、`controlled-cleanup` | T20 / T22b：61 / 15 场景，124 / 89 契约测试。453 / 82 条命令的起止和退出已核对；项目文件拒绝前与拒绝事件后的副本一致，后照早于进程退出。 |
| `shadow` | T25：12 对中 7 通过、3 不确定、2 预期回归（未搜索、丢失项目规则），18 项故障与对照符合预期。验证与激活共用事务，两个 checkpoint 不代表两个独立持久态。 |

**X-03/search：** 另核对 28 项。watermark 中断后三个任务在租约到期后 14 ms 被接管，重放没有新增；151 个任务均结算，最终积压 0。重建前后 50 条投影和 32 条查询结果一致。按上节口径，批量 1 / 8 / 32 的结算延迟 p95 分别为 1469.292 / 717.549 / 962.886 ms。本批与其他合成进程并行，不与历史单次测量做性能比较。

**复核入口：** 本机 `artifacts/t24-local-bd6c93e/summary.json`（SHA-256 `9e26a4862e839eaafdb0029e44e05ff99f36db87e96c230fe449d8f0b31844b2`）索引 10 组初核输入、全量检查日志与 `artifacts/t24-x03-bd6c93e/receipt.json`。10 组的最终判定以 `artifacts/t24-local-bd6c93e/receipt.json`（SHA-256 `dff24a3e5069d49fa0c30a3bce25aece94a92a5a6267a920263841c116268cf8`）为准。保留原件和被测代码时，从仓库根目录按序执行：

```sh
python -I -B artifacts/t24-local-bd6c93e/verify.py
python -I -B artifacts/t24-local-bd6c93e/crosscheck.py
python -I -B artifacts/t24-x03-bd6c93e/verify.py
python -I -B artifacts/t24-local-bd6c93e/final.py
python -I -B artifacts/t24-local-bd6c93e/delivery.py
python -I -B artifacts/t24-local-bd6c93e/review.py
```

**判定范围：** 按 [12 的统一收据契约](../architecture/issues/12-build-evidence-experiment-matrix.md#统一-receipt-与复刻位置)，一次 `npm run evidence:*` 为一次实验。原生记录、`verified.json` 和 `delivery.json` 用于追溯，缺字段或错引条款的输入不单独通过。交付层按保留的账本区分适配器版本、故障注入和无模型场景，保留原件引用、未证实项和负控分类。T04 / T20 / T21 / T22b / T25 / T55 仅按所列合成判据通过；T13 / T14 / T18 / T19 的受控观测成立，实际模型行为仍为 `evidence-gap`。不据此认定完整 X 卡、跨平台支持或真实故障覆盖。

## 放行条件与支持范围

B1/B2 的实施及受影响组合证据已闭合，B4 的 Windows 独立批通过，[B5 五案](#b5-历史失败处置与进程取证)的余险已逐案接受。[X-06 合成原件](#pr-77-三平台复算)已解除错配阻塞。X-06 已按首发账户不可查分支验收。[四条件复测](#2026-12-13-官方复测)的模型终答偏差单列。[存储契约缺口](#初始-schema-冻结缺口)的已列受控项已在 Windows 本地合成候选 `af01a58` 通过复验。[`bd6c93e` 的 Windows 收据](#windows-候选复算)已按所列实验范围复核，不能替代其他平台的执行证据。[B3 的 X-14 官方三组完整配对](#2026-12-14-官方三组配对)观测通过，owner 已接受该批已有证据；继续暂停付费补样。放行仍需最终候选提交的三平台 CI 通过。未启用能力不得冒充通过，不主动付费补样。初始 `migrations/001-initial.sql`、schema version、DDL SHA-256 和实现 commit 在全部放行条件满足后冻结，此后只做 forward migration。

上述通过项仅覆盖各自基线的共享 Core 三平台 CI、Windows 合成普通 CLI、候选续办与本文列出的组合路径；首次完整 capability 仍 blocked。该结论不授权 MC 重建、真实数据迁移、owner 切换或 T27 canary。
