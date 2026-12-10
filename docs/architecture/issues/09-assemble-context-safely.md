# 确定检索、冲突处理与安全上下文装配策略

Type: grilling
Status: resolved
Blocked by: 05, 06, 07, 08
Resolution scope: Status: resolved 仅表示设计裁决已定案；11/12/13 定义呈现、验收和实施契约，不代表实现或验证已完成。本次修订尚待独立复验，目标 runtime、运行时迁移与故障注入仍未验收。

## Question

系统应如何从当前会话、当前项目、个人知识和用户偏好中检索并装配有限上下文？相关性、权威、时效、版本、来源可信度和多样性如何共同排序；冲突事实、过期记忆、跨项目污染和提示注入如何阻止？

## Decisions — Eligibility, ranking and project isolation

1. 不把相关性、权威、时效与可信度压成一个可互相补偿的万能加权分数。Memory Retriever 先以 logical scope、`applies_to`、lifecycle/verification、temporal validity 和 source integrity 做硬准入；未通过权威或验证门禁的对象不能靠高语义相似度进入正常上下文。
2. 实际 `memory.search` 或显式 Host 查询以调用者提供的 query 在 eligible set 内做 v1 FTS/BM25 lexical 召回，并在确有多 lane 时用 RRF 等简单、可复算方法融合排名；普通请求前不自动拼接用户输入和 active intent 召回。不建 embedding/dense semantic 路径，后续只有可复现漏召回和实验胜出才增加。融合分只表示检索相关性，不获得真值或指令权威。随后按规范 claim、subject/resource、适用环境和有效时间归一去重，只保留 current eligible version。
3. 实际查询结果在 Orchestrator 的动态 token 预算内覆盖当前任务的不同问题子项，避免近重复结果占满窗口；不维护万能 MMR 权重，不设必须填满的 top-k，不送入弱相关内容。没有强相关 eligible memory 时可返回空，由主 Agent 判断是否改写查询或恢复来源。没有检索调用时不生成用于上下文装配的普通记忆检索候选集合，也不把未检索解释为全库无相关知识；自动捕获与验证仍按 08 运行。新激活记录不自主进入首请求或 baseline；已检索对话历史按 07 的窗口、预算和资格规则保留。
4. 多项目会话每轮维护由 active intent/task、实际 resource owner、manifest 与工具路径共同验证的 `active_project_set`；默认只含 `primary_project`，workspace/personal 中适用对象正常参与。`affected_project_ids` 只记录本会话曾触碰的项目，不自动扩大本轮检索。明确跨项目操作任务才加入所需项目，返回结果保留 project 标签且不跨项目折叠 claim；项目身份仍未确定且没有下述有效只读发现授权时，只使用 session-local context。

<a id="cross-project-discovery"></a>

### Task-scoped cross-project discovery

- 默认局部查询保持当前 active project 及适用 workspace/personal 的边界。用户明确要求跨项目分析时，Core 从已登记项目与本任务获准读取集合的交集解析只读发现范围；启动目录不决定该集合，也不要求用户维护项目关联表。没有当前目录的 project 绑定时，仍可凭真实 owner 输入和已登记目标建立此分析任务；未解析的目标不参与查询。未授权项目的名称、摘要和正文均不得通过搜索泄露。
- 只读范围绑定既有 intent/task 的版本与授权来源，任务内允许连续查询和证据展开，不逐次重新批准。每次检索、展开与后续装配重验权限；撤销、任务结束或切换到另一任务后恢复局部范围，旧 cursor/ref 不延续授权。重启或换窗只有在同一任务及授权仍可核验时才能继续，不能从报告或历史批准文字重建权限。只读发现使用的读取集合不扩大 `active_project_set`，不会加载其他项目 guidance；文件修改、发布、外部分享及跨 scope memory 晋升仍须各自的有效授权。
- 适用条件按被分析项目和目标 agent/platform/component 判断，不能用发起查询的宿主平台替代目标环境。环境未明确时，可返回带“适用性待核验”标签的有界参考；这不改变 memory 的 lifecycle/verification，不作为当前项目事实自动注入。已知不适用的对象不作为该目标的可用结论；owner、来源完整性、隐私与验证门禁仍不可放宽。
- 复用主 Agent 的正常工具循环和本地检索：按能力/需求改写查询，先返回有界候选与来源，再按需展开。保留 project、环境、版本/时间及证据标签，不跨项目合并同名 claim；没有强相关结果允许空，不新建全局记忆库、常驻分析 Agent、额外 router/reranker 或默认向量索引。检索命中和分析建议均不自动写入 active memory。
- 在获准的多项目记忆查询中，若能核实故障只影响某个项目、其余命中能在剩余范围内独立核验，返回可用结果，同页列出未覆盖的项目及原因。不可用项目既不作为来源，也不作为适用目标参与本页排序或分页；覆盖集合变化后须重新查询。共享索引损坏、故障不能可靠归属或其余结果不能独立核验时，整页停止，不返回正文。
- 返回本次允许披露的查询范围、实际覆盖、未覆盖/不可用部分和截断/继续入口；“这些项目已查询”不等于“其全部历史已分析”。超预算、索引缺口或访问失败必须可见，分页/继续仍受同一任务累计预算和当前权限限制。报告/提案的保存及项目交接按 [10 的任务产物契约](10-choose-storage-projections.md#analysis-handoff-artifacts)，不以扩大 memory 资格代替产物发现。

## Decisions — Scope overview as a derived projection

本节是独立后续 scope-review 切片启用时的语义，不要求首次切片生成 overview。正文在 SQLite 派生投影表中与 refs/generation/cursor 事务提交；物理协议以 10 的 Scope-review projection contract 为准，不再使用文件发布/pin/同 hash repair。未启用时 canonical retrieval 与 source recovery 正常可用。

4a. 后台跨会话 scope review 按 logical scope 运行，不把所有项目合成一个默认全局检索池；上节的显式任务级只读发现不依赖该后续设施。`scope_overview` 只作为 Context Orchestrator 可选的有界 baseline/projection：它记录当前 scope 的 verified/active 决策、适用约束、重大变化、未决问题和 evidence-gap，并携带覆盖 input watermark、逐条 input identity、claim→source/memory ref、content hash 与可重建状态；它没有 memory、instruction、policy、权限或批准权威。project→workspace/personal 只允许通过显式 membership/`derived_from`，不按相似 claim 或模型自报 scope 扩大。
4b. project/source/head/关系变化或 membership/权限撤回时，Core 通过类型化 artifact-input 反向依赖使直接及更宽 scope 的 overview stale；Orchestrator 注入前重验当前 head、scope、lifecycle、verification、source version 和覆盖水位。实际需要检索时先查 canonical retrieval，只有项目全貌/规划、跨主题关系或局部 evidence-gap 需要时才读取适用 overview，不要求每个当前请求先检索。任何依赖闭包、purge、cursor gap 或 verifier 状态无法证明时，只返回状态标记或触发局部 review/source recovery，不把旧 overview 当事实注入；overview 仍属后续切片。

5. Memory candidate/rejected/tombstoned 对象不进入正常上下文；superseded 历史仅在明确历史查询中返回。实际检索或已选内容重验发现 relevant claim 为 stale/conflicted 时，不把任何一方正文当事实注入；在它确实影响当前请求时返回有界 `memory_status` marker，包含规范 claim key、状态、conflict/source reference 与建议的复验动作。无调用也无已选内容重验时不另行全库搜索状态标记。主 Agent 可据此恢复证据；研究模式才展开带状态标签的双方/旧版本。安全或权限冲突由 Control Plane 直接阻断，不能只靠 marker 提醒模型。
6. Memory/source 的安全边界是语义隔离加模型外能力门禁，而不是字符串过滤或 XML/Markdown 本身。P0 固定 policy 声明这些块只是数据；active policy artifact 只从独立 instruction channel 加载。Memory 用结构化 envelope 携带 type/scope/state/provenance，raw source excerpt 明确标为 untrusted 并附 immutable locator/hash；不得通过关键词删除或改写原文，否则既破坏证据完整性也防不住注入变体。
7. Preference/decision memory 只表示 owner 曾表达的偏好或决定，可以为推理提供数据，但不能授予权限、扩大 scope、改写 tool schema、路径/网络/凭据能力或审批状态；需要强制执行时必须另行发布 policy artifact。所有副作用由 Harness 在模型外重新检查当前 user intent、active policy、capability 与目标资源，记忆文本和 source 内容均无权绕过。
8. 远端模型供应商响应中的正文和元数据全部按不可信 source data 处理；返回的 system/developer/tool 等字段不映射为 Harness 指令，只保留协议白名单字段、执行长度上限与内容 hash/调用链核验。Provider adapter 可以选择最低非指令数据表示，但不能因 API 角色限制把 retrieval 内容提升为 policy 权威。

## Decisions — Budget degradation and recoverable offloading

9. 每次 provider 调用前由唯一 Context Orchestrator 强制检查 `mandatory + selected + output_reserve + safety_margin <= context_limit`；不满足就禁止发送。活动 policy、当前用户输入、最小 active intent、当前需要的核心 tool schema、最近未完成的完整 ReAct/tool-call 配对和输出预算不可卸载，绝不按消息条数裁剪或拆开 assistant/tool 配对。
10. 采用“先确认可恢复，再价值感知卸载”：原始内容先同步写入 owner source/archive 并生成 immutable locator/hash receipt，再做无损去重/去格式噪声与 Headroom 式内容感知压缩；live context 只保留错误、结果、关键变更、路径、决策锚点等 compact projection 与 recovery locator。卸载只改变 live projection，不删除原文，也不递归压缩旧摘要。
11. 超限时按当前任务的边际价值降低 selected context，而不是按 memory/tool/compartment 类型固定删除：先去弱相关、近重复和可重建内容，再缩减非 pinned memory/source，随后在完整 ReAct 边界批量切换已准备的 compartment/cache epoch。仍超限的单条输入或工具结果先归档再分页/分块；mandatory 本身超窗则明确失败或拆任务。
12. 用户要求原话/版本/行号/证据、当前行动依赖被省略参数/错误、memory provenance 指向原文、stale/conflict 需裁决或主 Agent 判断 projection 不足时，走 `source.search → source.expand` 有界恢复；仅语义相关且 projection 已足够时不恢复。未归档成功、当前步骤马上需要精确值、receipt/hash 校验失败的内容不得卸载；Recovery 失败必须暴露证据缺口。

## Decisions — Canonical execution ledger and assembly receipt

13. Q6 采用 explicit hybrid：Pi adapter 复用稳定 `Agent`/`AgentSession`、会话与 tool loop；`euler-active` 的 context conversion 只做 Euler 批准的表示转换，内容选择、compaction 与预算归唯一 Euler Orchestrator。Pi 原生自动/手动/overflow/branch summarization 不得另行压缩或发无 ledger 请求，具体受控启动与 transport 按 13 的 Pi 接线契约；execution ledger 由 Host/Harness 核心自有并单独写入。该复用只约束 Pi 宿主 adapter：本条写定时 Pi 是唯一运行时，14 后来定案 v1 首接的自研 CLI 只借 `@earendil-works/pi-ai` 的 provider/model 接口、自有 Agent loop 与 TUI，因此不受该复用约束；但本票的 Host-owned ledger、预算、receipt 与安全不变量仍同时约束两个宿主，13 按此拆分运行时接线。Pi 当前 `SessionManager` persistence 与 `AgentHarness` 只作设计/运行时参考，不能直接充当 Q6 receipt ledger；DSH 当前 agent loop 同样不能被表述为已提供 per-attempt receipt。模型历史只由 surface events 投影，receipt 是类型上禁止 `surfaceOp` 的 log-only core event；以后 Trajectory/metrics/audit 都是同一 ledger 的只读投影。
14. Q6 由 Host/Harness 核心生成、模型不可修改的 versioned events 组成：`context/assembly@v1` 记录 intent/project/policy/cache epoch、实际 retrieval、selected/rejected refs+hash+顺序+token+reason、P0–P3 预算、reserve/margin/degradation 与 assembled-context hash。复用工具归档区分未检索、实际返回、实际送入模型三种事实；未发生查询时不虚构候选排除原因，作为工具结果送达的内容也纳入实际 selection。实际分数、tokenizer 与 token／成本缺证保持可见，字节数、名次或整包 usage 不能替代逐候选指标。每个真实 transport attempt 各写一条 `model/request-attempt-started@v1` 和 `model/request-attempt-finished@v1`，以 `attempt_id/ordinal` 记录最终 route/provider/model、冻结后的 canonical transport payload hash、start/TTFT/end、usage/cache、finish/error/cancel。正文仍由规范 owner 保存，receipt 不重复敏感内容。存储层只借 DSH 的 typed append-only log、连续 seq、durable flush 与冷恢复/repair 语义，不直接复用 DSH 当前 agent loop，也不新增平行追踪系统。
15. Assembly ID 标识完整不可变 assembly payload：intent/project、policy、route/model/context limit、tokenizer/estimator、retrieval/selection/order/content、P0–P3、cache epoch、reserve/margin/degradation 或 assembled model-request bytes 任一变化都创建新 ID；只有这些完全不变、仅 attempt-specific transport metadata 不同的重发才增加 attempt ordinal。持久化使用两个有序、非原子的 barrier：先 append+flush assembly，预算通过后再冻结 final transport payload、append+flush started，随后才调用网络；失败即禁发。`assembly/no-started` 是预算阻断、取消、预计算或两 barrier 间崩溃形成的 `not-dispatched`，`started/no-finished = orphaned/unknown-sent`。最终 transport boundary 记录 canonical encoding/hash algorithm/adapter version 后禁止改写。

15a. 对同库状态，started 事务是 admission 线性化点：读取并重验完整 intent/qualification/policy/owner/fence/epoch 快照，与 attempt/activity 登记原子提交，不能先检查再另起事务登记。先提交的撤销阻止旧请求 admission；后提交的撤销将已 admission 请求视为 in-flight。Transport 在实际发送前检查可观察取消并停止尚可停止者，不能承诺撤回已发送字节，purge 必须等待整个进程/子任务失去迟到输出能力。外部文件与权限按 Host 的实际接点重验，不声称数据库与网络或任意外部文件原子提交。X-06 验两种顺序、崩溃点与合法发送。

15b. Host 提供只读对账及显式封存旧 run 的维护入口，不新增模型恢复工具。能从 provider/operation owner 取得证据则追加对账事件；不能查询时展示 unknown 与可能的费用/副作用，owner 可封存而不能把原状态改写成未发送或成功。新工作须新 run/operation、重新授权及预算检查；非幂等副作用先对账，或取得明确知情的重复风险批准。旧 unknown 和实际结果始终保留，换 session、lease 接管或后台 retry 不构成批准。
16. canonical store 完整时，v1 保证选择/顺序/预算与 content refs 可复算、attempt 状态可恢复、receipt-to-prompt exclusion 有自动测试；10-22 定义的显式 privacy purge 是唯一由 policy 主动授权的破坏性例外，它可删除含 locator/hash 的 manifest payload、保留无内容 envelope/seq/attempt 状态并将 stream 标记为不可完整复算。canonical store 损坏后从已验证快照恢复属于完整性失败而非授权例外，必须按 10-27 显式标记 recovery gap。单 event checksum 不冒充防篡改 ledger，hash chain/checkpoint root/signature 留到出现审计威胁模型后。不实现 Trajectory UI、分布式 trace、全量 prompt diff 或通用 plugin event bus；11 票只决定显示与指标。

## Cross-cutting decision — Extension boundary

17. DSH 核验结论落为稳定核心 + 少量命名 Hook，而非公开的“一切皆插件”：Control Plane、Context Orchestrator、source/archive、memory gate、ledger、capability/credential/tool dispatch 必须封闭在核心；第三方工具 v1 优先 MCP/子进程，memory/source/exporter 只能提交候选或只读投影。内部可借 Cordis 的 owner-scoped lifecycle/disposer，但任意 LLM 代码不得直接热载入 live core。
18. 与 08 的既定边界一致：v1 只自动激活经门禁的 Memory 与可重建 retrieval index；Skill、AGENTS/policy 和代码只保存/导出带 evaluation contract 的 inert proposal，由各 owner/用户发布。动态代码插件及其他 artifact 的无人值守发布待 API/ABI 与 capability manifest、进程隔离、冲突预检、state migration、held-out/canary 和自动回滚齐备后再考虑。Q6 的 Pi/DSH 运行时裁决见 `../research/2026-08-29-pi-vs-dsh-q6.md`；DSH 插件与 Trajectory 事实见 `../research/2026-08-28-dsh-plugin-trajectory-architecture.md`。实现状态仍未完成。

18a. `euler-active` 使用 13 定义的受控 Pi runtime：只加载经内容校验的 Euler adapter，其他扩展不进入该进程；工具、直接命令、input、context 与 transport 全部走 Core。哈希只标识获准实现，不构成同进程沙箱或签名体系；被信任 runtime/adapter 本身被恶意替换属于既有本机攻击边界，正常可加载扩展不能绕过门禁。MC-active 的既有运行与配置不受影响。


