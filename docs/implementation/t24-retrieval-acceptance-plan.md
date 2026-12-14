# T24 检索策略：受影响验收清单

本清单按已确认的 [R1–R8](../architecture/memory-retrieval-policy-proposal.md) 执行。[T24 gate](t24-first-cli-acceptance.md) 仍为 BLOCKED，开发证据、独立首测和独立复验分别归档。

## 后续真实模型路由

**首次 CLI：DeepSeek 官方固定路由、单一凭据域。** 首发选择不启用真实流量，也不授予预算。[既有官方对照](t24-first-cli-acceptance.md#g7x-14-deepseek-官方-owner-policy-双首包)使用 `deepseek-flash` 和 `https://api.deepseek.com/chat/completions`，仅作为对应批次的证据。[X-06 按不可查分支验收](#b3零外发复算与剩余实验前置)。[X-14 官方复测](t24-first-cli-acceptance.md#2026-12-13-官方复测)已封账，四条件的前缀和换代机制通过，模型终答偏差单列。[官方补测](t24-first-cli-acceptance.md#2026-12-13-官方补测)补齐五组，[独立批次](t24-first-cli-acceptance.md#2026-12-14-官方三组配对)补齐另三组；其他供应商的测量不替代官方路由核验。

合成测试的默认路由仍为 `xyapi / deepseek-v4.1-flash-1017`，不回退到 Mistral。[owner policy 官方对照](#deepseek-官方-owner-policy-首包配对)是独立预算的已结算批次，不切换项目默认配置。普通 CLI 通过 `--transport-config docs/implementation/t24-xyapi-transport.json` 显式选择[项目配置](t24-xyapi-transport.json)；未指定时仍按原入口运行。配置只接受进程环境变量 `EULER_XYAPI_KEY`，不含密钥；使用该路由也须由测试宿主提供对应的[独立绑定](t23-provider-measurement.md#host-binding)，不能沿用首发绑定。旧批次的脚本、报价、额度和收据保留原身份，不用于新调用。

首包配置限单个合成 run 最多 1 次尝试，请求 `max_tokens: 128`；结算保留供应商报告的输出量。Euler 原生适配器使用非流式 `POST /v1/chat/completions`；本机 Pi 对同一型号登记为 Responses。2026-11-21 Windows 实测：Euler `HttpModelTransport` 单次发送 4,045 字节的合成请求，HTTP 200，响应型号与配置一致，得到预期文本 `XYOK`；未执行工具或重试。SQLite 账本中仅有一次 `received`，其 SHA-256 和字节数与冻结请求一致。供应商报告输入 1,261、输出 14 token；按 xyapi 公示价不计折扣估算 0.001317 美元，上限 0.01 美元。此结果只覆盖单轮非流式文本。收据在本机 `artifacts/t24-xyapi-chat-smoke-02/live-receipt.json`，SHA-256 为 `c309ae28b5abcc3f2fda2ad0f574272323ac8886a80a7ee41ac7c687752dc0e3`。实际发送前单独批准 xyapi 的请求数和费用上限；失败或超时后停发，不自动重试。

## 任务行为的判定

| 场景 | 评估条件 | 判定 | 已有开发证据 |
|---|---|---|---|
| 输入／现有上下文完整 | 所需格式、事实和约束已经提供 | 可直接完成；额外检索记录为成本／选择行为，不预设每次必须查 | 完整给格式写通报：1 次观察，0 检索，正确完成 |
| 明确依赖尚未提供的历史 | 授权范围内有可检索的相关记录，正确答案需要它 | 检索触发、命中／送达与最终使用分别检查；证据不足应可见 | 同一历史格式题：2 个新会话，均首轮检索、第二请求完成 |
| 需求有歧义 | 可独立完成，未明确要求沿用历史 | 作为观察项；隐藏落款未出现不单独判必要检索失败 | 原普通维护通报题 A/B 均未检索，未写隐藏落款 |
| 持续约束 | 规则已明确发布且适用于真实绑定项目 | 检查实际 guidance 加载及模型是否遵守；权限不适用时不加载 | G1 等工具能力对照中绑定臂 2/2 加载并遵守，未绑定臂 0/2 加载 |
| 需要原文证据 | 任务明确要求核对来源，材料可合法定位和恢复 | 按既有 locator/hash／范围／展开契约验证 | G4 合成正例从普通 CLI 输入完成真实检索与原文送达，验收适配器下模型完整逐字引用及两个来源标识。[两请求受控复验](t24-first-cli-acceptance.md#g4-两请求受控复验) |

行为评估使用预先声明的需求与可用证据；不把这段文案或模型某次工具选择固化成确定性 CI 断言。新增提示词的效果应在相同题、数据、模型和预算下另做对照，当前两次历史样本不能给出其独立贡献。

预算耗尽、输出截断、传输／协议失败与模型行为分列。查询成功但返回不足、命中但尚未送达、送达但答案未用，也分别保留，不折叠成同一种“漏搜”。

## B4：策略相关项与独立保留项

| 项目 | 历史要求／当前缺口 | 按已确认策略处理 | 验证入口与完成证据 |
|---|---|---|---|
| 普通自动装配 | 24 个独立缺证案例均缺自动装配观测 | 新验收改看 R2/R7 的触发→返回→冻结送达；旧 `ASSEMBLY_NOT_OBSERVED` 保留原判，注明旧规格身份 | 普通 CLI、实际请求、tool archive、assembly/attempt 逐项对齐；不只检查 Store 页 |
| 投影滞后与新激活记录 | pinned delta／current-head 与下一次可读性 | 取消自主送入 prompt，保留按需读取新 head 或明确 dirty／不可用 | `search-projection`、`owner-memory`、`agent-run` 现有测试入口；必要时用新开发数据查缺口 |
| canonical 状态变化 | 4 个独立案例另缺 transition 可达性 | 保留 | Store 的 15 项开发断言覆盖 activation/revision/forget/restore/rejected/conflict、投影追平、旧快照拒用与重启。Windows [新会话对照](t24-first-cli-acceptance.md#状态变化后新会话实际收到的内容)与[同一会话对照](t24-first-cli-acceptance.md#同一-cli-会话内的状态变化与项目绑定)各核对 18 份实收请求。后者实测 5 次变化后的 `dirty` 与索引追平后的结果；两组均不映射到封存案例 |
| 中文单字 fallback | 旧轮 2 个独立查询 `unsupported-query` | 默认 FTS 明确不支持，项目级单字使用显式有界慢路径 | 独立复验 2/2 单字 gold 召回并送达，24/24 非单字观测对通过共同 4096 字节、8 行的 Store 页派生比较。[T10 单字入口](t10-memory-retrieval.md#explicit-single-han-search) · [同页预算结果](t24-first-cli-acceptance.md#非单字同页预算派生比较) |
| guidance 正负向 | 2 个独立案例未观测加载 | 保留独立首测判定 | 开发侧已补显式绑定、未绑定只读 grant、仅模型自报三种实际请求对照；复用 #25 的 4/4 场景和 7 次 loopback 原件 |
| scope、权限、目标环境 | 未授权泄漏、跨项目 reference-only、撤销／任务结束／切换 | 保留 | 独立复验的 9 条游标、3 条首次引用、6 条失效句柄拒绝通过。开发对照证实绑定操作项目不会扩大原读取授权；[单项目索引滞后与恢复](t24-first-cli-acceptance.md#获准项目的部分记忆覆盖)已在原授权下实收 A → A、B。项目可用性、授权目标、真实续页与文件路由另见[第二批定向独立判定](t24-first-cli-acceptance.md#b4-第二批定向独立首测5-案) |
| 排序／query tokenizer | 旧实现按组内命中数与轮询 | PR #65 已交付合格候选集 BM25、多 lane RRF 及 tokenizer 版本 | 旧集复算 173 个 BM25 lane 分值；Windows 新批另核对 25 个 lane 分数、6 个 RRF 融合判据及真实页处置 |
| 预算与成本 | 逐候选实际 token 和费用仍缺 | PR #65 区分返回、冻结送达、选择原因和 UTF-8 bytes 计量 | 旧 4096 整包映射 0/27 发出。当前受支持配置对账 117 次 loopback，181 个候选实际 token `unsupported`、费用 `unknown`。[真实单候选与回环双候选对照](t24-first-cli-acceptance.md#逐候选计量真实两请求与本机双候选对照)复算出序列化字节；真实路由的整包用量不能回填逐候选实测。 |
| 独立证据保管 | 旧 T10 集缺同期保管记录，27 案首测 3 失败、24 缺证 | 原判和收据身份分别保留 | 同一封存集两轮独立复验分别为 27 缺证，以及 2 通过、25 缺证。原保管者对后者的 7 案均报告元数据不足，原件是否留存未确认。若另获可归属的原件，只将获准材料交独立评测者并另出派生收据。旧集不重跑；新证据按下述定向方案分别归档 |

原始身份和判定见 [Windows 独立复验](t24-first-cli-acceptance.md#同一封存集的-windows-独立复验) 和 [开发补证](t24-first-cli-acceptance.md#已确认策略基线的开发补证)。既有 27 项开发边界案例复用三平台 CI。

独立释放前按 [X-02](../architecture/issues/12-build-evidence-experiment-matrix.md#x-02--eligibility--ftscjk-held-out-检索) 分别固定 Store 查询页字节／行限额、候选估算器与单位，以及普通 CLI 的 route/adapter 整包限额、输出预留和安全余量。4096 整包结果作为紧预算对照保留，普通送达使用预先冻结的受支持配置。适用案例逐项核对 `memory.search` 返回、实际冻结的工具结果和 `source.expand(recordId)`，以及对应的原文授权、wire、assembly 和 attempt。供应商只报整包用量时照实记录整包，按 X-02 将逐候选 token 记 `unsupported`、费用记 `unknown`；无需为此追加模型请求，旧独立收据保持原判。

### B4 定向独立补证方案

定向补证聚焦 [4 案状态转换、3 案项目状态与授权](t24-first-cli-acceptance.md#当前-25-个缺证案例的互斥分布) 所缺的行为观测。4／3 是旧缺口的分组，不是新题数量；新案例的输入、组合和预期由独立保管者按下表覆盖要求确定，主实现会话不接触。[8 案首测](t24-first-cli-acceptance.md#b4-定向独立首测8-案)与[第二批 5 案首测](t24-first-cli-acceptance.md#b4-第二批定向独立首测5-案)分别封存、单独出收据，零外部模型请求。旧原判不变。

| 覆盖项 | 必须从普通 CLI 或其实际账本取到的观测 | 判定边界 |
|---|---|---|
| canonical 状态转换 | 同一读者的会话、任务及每步时间，变更前的 canonical 记录/头 revision，授权的变更事件及变更后的状态/头；各阶段查询、来源展开或明确拒绝，以及对应的工具归档和实收请求。覆盖失效、冲突、替代，以及遗忘与恢复的公开行为 | 确认实际发生转换；只读到最终状态不够。索引滞后时按已声明的完整或部分覆盖语义判定；不得返回失格旧事实。索引追平后比对当前符合资格的结果及准确原文，状态标记与事实正文分列 |
| 获准项目的逻辑可用性 | 同一任务下的获准项目集合、每个项目实际可读状态及依据、`inspectedProjects`、`unavailableProjects`、原因与截断标记；记录实收结果和后续恢复。保留至少一个仍可读的获准项目及一个未获准对照 | 目录失联只说明目录/文件能力；`index-lag` 只说明投影状态。二者不能代替逻辑项目不可读。可隔离的不可用状态按现行契约核对其余项目是否正常返回；部分覆盖标 `truncated:true`，即使没有下一页；未获准项目的名称、摘要、正文不送达 |
| 当前项目状态与获准目标 | 绑定或任务变化前后的 CLI 状态、实际操作项目集合、owner 决定与回执、任务/授权 ID 及每项目获准目标；比对 `reference_only`、待核验和已知不适用的结果或拒绝 | 区分绑定的操作项目、获准读取集合和目标环境；绑定不得扩大旧授权，发起方平台不得代替获准目标。同一授权的改目标请求应被拒且原授权保持不变；成功换目标以新任务的独立批准为依据，不验收原地修改旧授权 |
| 绑定响应与旧句柄拒绝 | 从有效查询取得真实游标或引用并留存首次可用的证据；记录绑定响应、覆盖变化或授权撤销/任务切换后的新状态，提交旧句柄并保全实际 CLI/Core 拒绝及送达内容 | 明确记下使句柄失效的前置变化。绑定操作项目本身不推定让原只读授权失效；检查旧句柄确实失败且没有返回候选或原文，不能用捏造的句柄代替 |

**公开合成预检。** 复用普通 CLI 和本机 HTTP 回环；不打开旧题，不用新封存材料，不依赖外部模型。以[同一会话状态与绑定](t24-first-cli-acceptance.md#同一-cli-会话内的状态变化与项目绑定)、[部分记忆覆盖](t24-first-cli-acceptance.md#获准项目的部分记忆覆盖)及[覆盖变化的旧游标拒绝](t24-first-cli-acceptance.md#项目索引覆盖变化时的分页游标)为已验证入口。预检须在拟验平台、被测版本和拟采用的观测入口实跑，并将工具归档、冻结 assembly、attempt 与本机实收的 bytes/hash 对齐。[来源归档不可读预检](t24-first-cli-acceptance.md#获准项目的来源归档不可读)已在 Windows 与 WSL2/Linux 验证 canonical 来源缺失、其余获准项目仍正常返回和恢复；不以索引滞后替代逻辑不可读。[同一会话的绑定、撤销与另行批准目标](t24-first-cli-acceptance.md#同一会话绑定撤销与另行批准目标)已在 Windows 验证实际绑定响应、旧引用被拒，以及独立新授权按新目标过滤。如果只能看到最终状态、无法建立要求的前置条件或拿不到原件，先在公开样例排障，不释放盲测。平台未跑即单列未覆盖，WSL2 不作为 macOS 或原生 Linux 宿主的证据。

**封存与首测。** 新批在独立保管侧先用公开合成探针核对观测接口与断言语义，再生成封存材料。普通 `memory.search` 的分页应使用已支持的行/字节上限及足量合格候选，不给模型工具传自定义页长；目标只用普通 CLI 支持的 `agent/platform/component`，与任务/授权版本分开。正向资源路由断言须先用[公开文件路由对照](t24-first-cli-acceptance.md#b4-定向独立首测8-案)证明工具请求能进入实际路由，并冻结足以完成 guidance 刷新后新提议与送达的整包预算。既有首测预期或输入若不合接口，保留原判，不在评测中改写。获准后依次执行：

1. 独立保管者生成并封存新案例、判定规则/gold、来源和逐案接触记录，固定摘要；开发样例与新盲测分开。实现侧只收取封存身份及覆盖标签。
2. 将封存绑定到确切实现 commit/tree、平台、观测命令与配置；按 [X-02](../architecture/issues/12-build-evidence-experiment-matrix.md#x-02--eligibility--ftscjk-held-out-检索) 冻结 Store 页字节/行上限、候选估算器及单位、CLI 整包上限/输出预留/余量。计划采用本机回环，外部模型请求为 0。
3. 保管者确认接触记录后只向指定、未接触答案的独立评测者签发单次释放。评测者登记运行身份和准备环境，保留每案首次结果及失败、拒绝或缺证；评测中不改用例、判定或实现。若针对某案例改码，该案例之后只用于回归。独立评测者提交绑定 release 与原件摘要的新收据，公开侧仅收断言、判定、覆盖与摘要。

**收据与停点。** 每项确定性断言齐全且满足现行契约才通过；有明确反例为失败，缺观测为缺证。记录逐候选 token `unsupported`、费用 `unknown`（若确不可得）；不为分摊整包用量发请求。新收据仅补本节覆盖，不改写 `4b175dcc` 的 **2 通过、0 失败、25 缺证**，不替代完整 X-02 或 T24 门禁。只有全部相关 gate 的证据齐备才冻结初始 schema。

### 完整 X-02 缺口对账

**Windows 新批独立判定见[首测结果](#windows-新批独立首测结果)。** 下表保留新批前的覆盖基线与缺口，按 [X-02](../architecture/issues/12-build-evidence-experiment-matrix.md#x-02--eligibility--ftscjk-held-out-检索)、[09 的资格与作用域](../architecture/issues/09-assemble-context-safely.md#decisions--eligibility-ranking-and-project-isolation)及 [v1 Testing Decisions](../architecture/issues/15-euler-v1-spec.md#testing-decisions)分列。旧 27 案依次保留 **0／3／24、0／0／27、2／0／25**（通过／失败／缺证）；新 v1 **4／1／3**、v2 **5／0／0**，均不回填旧案。

| 验收面 | 新批前的证据 | 当时的缺口或适用限制 |
|---|---|---|
| 冻结语料、硬资格、精确匹配、current 去重 | Windows `4b175dcc` 的公开计数覆盖中文单字/两字/长词、Latin、数字、精确匹配的冻结正向 `lane_contains` 断言 **9/9**，`current_one_of` **1/1**。整个旧批 `ineligible` **9/13**、`never_disclose_projects` **21/23**，余项缺证，无失败。两批定向首测另覆盖实际状态转换。 | 缺全量硬资格零违规及跨环境/版本/有效时间的独立去重对账。旧批纯同义对照首包未装配、显式搜索与交付均为空；弱近邻首包未装配，但显式搜索及送达各 **1** 条，公开收据未判定该条是否错误，真实终答使用未观测；需按预封存的弱相关判据核对。旧 T10 集缺同期保管证据，历史 60 题不作为硬前置。 |
| 候选、排序与可追溯性 | `4b175dcc` 的 `ranking_and_tokenizers` **38/38**、`canonical_recheck` **37/37**，复算 173 个 BM25 lane 分值，真正的 RRF 分值 **0**。#64 开发回归和公开回环含多 lane RRF、去重和页预算选择原因。 | 尚未在独立冻结语料中观测真正多 lane RRF，并对当次合格候选、硬过滤理由、canonical 复核、选入/排除和实际送达逐条对齐。无查询/预先拒绝不造候选。 |
| 单字与非单字排序对照 | Windows 独立单字 **2/2** 经显式 `single-han` 召回并送达；24 个非单字观测对在共同 4,096 bytes／8 行下的独立派生比较一致。另有同一 Store 检查点的公开单变量实跑，见下文。 | 公开实跑仅验证公开 fixture 和实验路由；采用默认回退前仍需独立冻结语料的全部单字 gold 与非单字零回归实跑。当前保留默认 FTS `unsupported-query` 和显式有界慢路径。 |
| 整包与候选计量 | v2 绑定 8 行／8,192 UTF-8 bytes、`utf8-bytes-upper-bound@1`，回环整包 96,000、输出预留 1,024、安全余量 256；44 包实收和 23 次工具交付已对账。旧 4,096 整包 0/27 发出、公开开发对照在受支持配置正常送达。 | 后续独立工作负载沿用分项冻结，勿拿紧整包结果比较 Store 页排序。逐候选实际 token `unsupported`、费用 `unknown` 是现行允许的记法，不是发请求补值的前置。 |
| 普通装配与模型行为 | 旧独立复验 27 个首包无普通记忆，42 个不同工具结果及 28 次显式原文展开实际送达；开发已观察输入完整、明确依赖历史、需求有歧义三类的触发/返回/送达/答案。 | 在同一冻结场景下仍需区分首包和新激活不自动进入 P1/P3、既有检索历史按资格保留、命中与终答实际使用。已有真实模型样本只支持各自开发场景，非同一严格三条件配对；X-02 未给模型选工具频率阈值，不把该行为设成 CI 断言，也不因歧义题缺隐藏答案单判失败。 |
| 任务级发现 | `4b175dcc` 的默认局部及模型自报拒绝各有独立观测（`model_only_global_scope` **1/1**）；撤销和换任务的 `old_handle_denied` 各 **2/2**。v2 另观察来源缺失和恢复、目标环境、游标续页、覆盖变化拒绝及绑定不扩权。 | **只结束任务、不切换任务**的 `old_handle_denied` 仍为 **0/2 已观测**，原因为 `OLD_HANDLE_CLI_OR_STORE_DENIAL_UNOBSERVED`；下文 Store 预检已建立公开路径，仍需可归属的独立观测。普通 CLI `/task` 同时结束旧任务并开始新任务，不另算独立的只结束对照。 |
| 工作负载、尺度与宿主 | `475fc45` 共享 Core／portable/自动化 OS 有 Windows、macOS、Linux CI；v2 实测为 Windows 普通 CLI `cd3b720`。Windows 公开 Store 已实测 255／256／257 个候选及页预算边界，见下文。 | 定向样本不覆盖完整独立冻结工作负载；Windows 与 WSL2 公开补证只覆盖各自路线，无已冻结的通用时延阈值。组合候选的受影响 portable 检查仍须绑定同 tree 的 CI；macOS／Linux 原生产品 Host 未验证，分列且不阻塞 Windows-first。D7 的同 workload、同 provider/model 的 MC control 与 cold/warm/cache、质量和性能阈值另留为上线缺证；#25 零外发工作不读 MC、不运行 canary。 |

公开核验已复算 v2 的封存、绑定、绑定记录、释放、公开预检和首次汇总六个摘要，以及判定和留存收据；时间顺序为先封存、后绑定、再单次释放和首测。绑定的被测 tree `1e3cc33c315301c4a4d46a248b6ecd99152a1c88` 与 Git 一致。315 份私有原件的长期受限留存仍未完成，继续由原保管者处理。

**独立分母。** 旧批数字由 `4b175dcc:public/retest-20261113-a5ee5553/receipt.json` 的 `cases[].stratum`、`observations[].assertions[]`／`criteria[]`、`explicit_query_comparisons` 与 `coverage` 复算：180/0/51 条封存断言、187/0/37 条协议准则（通过／失败／缺证），案件原判 **2/0/25**。v2 原保管者以同一份固定判定收据复核适用单位：1 次不同记录替代、2 次展开与 1 组投影前后对照，3 个来源覆盖阶段与 1 次按原字节恢复，3 个目标分支与 1 次修改拒绝，3 项游标行为，1 组绑定前后对照及 2 个文件路由分支，1 组引用撤销前后对照，各自均通过。分别对应 `verdict.json` 的 `coverage[0..4].observed`，以及 `evidence.sourceArchiveRestoredByteIdentical`；44 包、23 次工具交付另计。不同单位可能共享原件，不相加为断言总数；v2 无完整排序、弱近邻、首包/历史装配或任务结束的专项分母，维持 **5/0/0**。

**公开任务结束预检。** Windows `0fd80b5`，在公开合成 Store 中先用一个获准项目的真实页游标取回 9 条记录（4+4+1），并用返回的 `recordId` 精确展开原文；再以归档 owner 输入完成同一 intent（版本 1→2，未开新任务）。原游标和同一记录引用均返回 `discovery-not-authorized`；不带旧授权的查询只查本项目，命中 1 条。仅使用既有公开 Store/来源接口，无 HTTP 请求。`artifacts/t24-x02-task-completion-public/` 的 `receipt.json` SHA-256 为 `5aeb2050cf9a923bf3d06386e294c3ac64c0339d13aad599929b9a462eb7526d`，绑定同目录 `probe.mjs`。这是开发预检，不回填两条旧独立缺证，也不称普通 CLI 有独立结束命令。

**公开词法与容量预检。** Windows `e48b17e`、Node `v24.18.0`，使用合成资料直接调用 Store，HTTP／外部请求均为 0。

- **双 lane／去重：** 用独立公式复算 5 个 BM25 lane 分数和 4 个 RRF 分数，4 个候选中 3 个返回、1 个同 claim／等价平台／重叠有效时间的候选标为 `duplicate`。4 个候选的头版本和来源片段对齐，3 个返回值复算 hash 与 UTF-8 字节数。其他项目及错误平台不进本次排序；显式切换到不同于宿主的平台仅给匹配的 `reference_only` 结果。同 record 的旧 revision 不再命中；到期记录只给状态，不排行、不返回正文。
- **弱相关：** 共享 CJK 二字词、数字出现但邻接错误、纯同义三个对照，在投影可用时各为 0 个候选、0 个结果。公开初次探针先触发到期复验写入，下一查询在消费 outbox 前得到 `dirty/index-lag`，不能计为词法空。保留该次失败收据；修订探针区分两种状态，并复验排空后同一查询为 `ready` 空页。未修改运行时、未验证真实终答使用，也不改旧弱近邻结果。
- **候选和页边界：** 255 与 256 条均 `ready`，8 行／8,192 bytes 时返回 5 条共 8,185 bytes，第 6 条需 1,637 bytes；只改行限到 1，返回同一首项并记 `page-result-limit`，候选语料 hash 不变。257 条为 `unavailable/candidate-limit`，无结果、游标或候选 trace。每级记录一次排空后初查、三次同进程重复：255／256 条单页约 **1.60–1.70 秒**；257 条提前拒绝约 **6.3–6.6 毫秒**。只计 Store，同进程重复非冷启动，未设验收阈值。

收据在 `artifacts/t24-x02-workload-public/`：`lexical.json`（首次失败，SHA-256 `0254ec6117c16c497d4bac8ef360e190e021341db30bc0b62ccf951567204652`）、`lexical-recheck.json`（通过，`c4629c557944819e512602eea8307271da8a2d984d98c97ebdad29b9ab8795ca`）、`capacity.json`（通过，`e75b84f68256207a4b4b79b3d03dbd168b3b571130a6bffad43c4b8746ad3022`）。收据各自绑定首次 `run-first.mjs` 或修订 `run.mjs`；这些均为公开开发证据。

**公开单字回退配对。** Windows `83eb698`、Node `v24.18.0`。两臂每次打开 Store 前还原同一已关闭 SQLite 检查点，并复算数据库和归档等 7 份文件的完整摘要（无 WAL/SHM）；固定查询页 **8 行／8,192 UTF-8 bytes**、同一 reader／project／候选实现，不用 grant。两臂都先正常查询；仅实验臂在 `ready/unsupported-query` 且规范化输入恰为一个汉字时改走现有显式 `mode: 'single-han'`，未修改产品默认路由。

- 公开 **4** 个单字对照：基线均 `unsupported-query`；实验臂 3 个有答案查询召回全部 **5/5** 条预定记录并核对跨会话来源，1 个无答案查询返回空，其他项目与平台的候选未返回。
- 公开 **8** 个非单字配对（各臂 **9** 页）：覆盖两字、长词、Latin、双 lane RRF、数字邻接、弱近邻和游标续页。全页 hash、排序、页状态与来源核对一致；非单字仍走同一 FTS 入口。共 **30** 次 Store 查询、**0** 次 HTTP／外部模型请求。

本地 `artifacts/t24-x02-single-han-pair-public/receipt.json` SHA-256 `9b0e43cfa49c1da3a10a810d0a8624c885d8020df4cce30838ad9d76d54935ac`，对应同目录 `run.mjs`、`checkpoint/`（文件清单哈希 `23c0355b84f5e00b794ee9d1565e37a4ff36df69d698dbf529e86d3ad0d0de83`）。这是同快照的公开 Store 对照，不替代此前缺证的独立严格配对，不计 CLI 送达或生产默认采纳。

### X-02 剩余独立批次验收表

**状态：Windows 新批已封存、绑定、单次释放并完成独立核分。** 下表是公开覆盖契约，不含题面、gold、密封路径或真实模型预算。只新增仍缺的断言，已独立证实的状态变化和既有原判继续引用；新批可在同一场景复用载体，不要求每行单独造题。精确/CJK gold、资格负例及工作负载均以新批完整的冻结清单为分母，不能用曾命中的条目反推分母。

| 判据 | 冻结分母与所需观测 | 通过条件及不计入项 |
|---|---|---|
| E · 硬资格、当前 claim | `查询阶段 × 资格对照记录`；另计 `目标/project × claim 等价组`。覆盖 scope、verify/lifecycle、来源、已知不适用、未知、过去/未来有效时间，以及同一记录的新旧 revision、同 claim 等价环境与重叠时间、同名跨项目不折叠。以归档/SourceAck、canonical 头与读取集合独立复核输入资格，再对齐 candidate、记忆/状态、实际响应。 | **0** 资格或未授权披露违规；适用组按规范去重，仅符合当前资格的版本可作普通事实。状态/待核验参考不得当自动事实；不以能打开整个 DB 作为授权可见性，也不因 trace 无项推导其过滤原因。样本资格负例可由公开已验证入口建好，不重做既有独立转换。 |
| R · 精确与 CJK gold、实际双 lane | `查询页 × gold 记录 × 指定 lane`、`候选 × 实际 lane 分数`、`参与融合的候选`、`分页候选处置` 分列。至少有两个真正非空 lane、一个共同及两侧各自独占的 eligible 候选。记录 query、lane 身份、预过滤排除及依据、query/index tokenizer、BM25/RRF、canonical 复核和选入/排除；按源数据复算，非只用产品报分重算同一报分。 | **全部**支持的精确/CJK gold 入正确 lane；预封存的可复算检查一致。页预算不致漏装的预期实际交付，以 D 判定。无调用或在候选前拒绝时只记真实停点；不得造 trace 或把没有 RRF 当通过。 |
| W · 纯同义和弱近邻 | 每个预封存的纯同义、CJK 部分重合、数字关联错误 `查询 × 禁入记录`；与能命中的强词法正对照分别计数。Store 页、工具归档与实收结果分别观察。 | 在投影可用的 `ready` 路径，禁止把错误近邻当事实返回、送达或注入；允许空或规格支持的慢路径。`dirty/unavailable` 不能当作成功排除。脚本回环的终答只用于结束路径，不判真实模型采用事实。 |
| D · 送达与装配 | `预期实际发出的请求`、`当次工具结果/显式原文展开`、`装配阶段 × 选用断言` 各有分母。装配必须观察首次请求无普通自动检索；新激活后不自动进入 P1/P3；已有检索结果在窗口/预算允许且资格仍有效时保留，失格后拒绝继续使用。 | 每个实收请求对齐冻结 assembly/attempt 的字节和摘要，每个实际新交付按 call ID 对齐归档及 SourceAck，保留 Store 返回、工具结果、最终实收三个层次。失格后只按观察记安全省略、状态或发送前拒绝；旧合法发送不回写。不得把显式 tool 历史算作自动注入，或用旧包代替预期的新包。 |
| S · 同检查点单字回退 | `单字查询 × 应召回 gold`、空单字对照、`非单字查询对 × 可达页` 分列。两臂在同一字节检查点、相同目标/范围/页参数开始；只对默认 `unsupported-query` 的单个 Han 值选择现有显式慢路径。 | **全部**单字 gold 得以召回；非单字有序结果、分数、页状态和真实游标续页 **0** 回归。基线 unsupported、实验慢路径及 CLI 送达分记；这条实验不设生产默认路由，也不重判历史派生比较。 |
| I · 单独结束任务 | 每组固定 **1** 次同一 intent 的实际完成；**5** 个后续判据单位：旧游标完成前可用／同一引用完成前可展开，完成后提交这两个原值均被拒，并且同一会话回到局部。记录冻结 owner 事件、intent/grant 版本、页与授权范围。 | **5/5** 且未开始新任务。用 Core/Store 明确完成入口做此对照；CLI `/task` 创建新 intent，撤销又是不同前置，均不可替代。结束后不得暴露旧 grant 的候选或原文。 |
| P · 工作负载与页限额 | `冻结工作负载单元 × 预设采样`；另计 `级别 × 边界断言`。固定种子规模、搜索词组合、投影状态、页行/字节上限、首查和重复采样次数；覆盖行限、字节限以及候选限额 255／256／257。 | 页约束、继续状态和 fail-closed 符合现行契约；超限无候选正文或虚构 trace。保存完成/拒绝的时延与宿主身份，按不同停点汇总；无预注册的时延阈值不判快慢通过。同进程重复不记为冷启动，MC 对照和原生宿主状态另列。 |

**计数与收据。** 保管者预先冻结逐判据适用键、预期值与观察阶段，包括允许的有据 `not-applicable`；冻结后分母不随运行结果改变。公开 `retrieval-heldout@v1` 汇总每条的适用数、已观察数、通过／失败／缺证、缺证类别和原件摘要。通过＋失败＋缺证＝适用数；未进入或缺原件的适用项仍在分母，明确反例记失败。不同单位、历史轮次或重叠观测不求和为一个通过率。受限保全全部首次输入/结果、归档、Store 快照、launch/release/attempt、wire 与核验摘要；公开只释匿名计数及可复算的收据摘要。若发现硬资格或支持 CJK 反例，按 X-02 重开 09/10 相应项；仅排序/时延交 13，未冻结阈值保持原状。

**开跑前置与停点：**

1. 用公开合成数据，在拟验 Windows 普通 CLI 和 Store 的同一实现版本做 I、S 的直接入口，以及 E/R/W/D/P 的实际载体预检。下列公开 D、R/W 回环验证对应载体；批次 runner 仍须在拟绑定版本上核对实际输出字段及覆盖，包括 E 的其余资格对照和 P 的完整工作负载。单独测试通过或只看到 Store 返回不算实际送达预检。已验证的紧整包对照分列，不能拿它和普通送达比较同页排序。Windows 原生 Host 与受影响的三平台 portable CI 取证分列，不用 WSL2 或目标字段代替其他原生 Host。当前在 Windows `3123ac8` 运行 `node --test --test-concurrency=1 apps/cli/test/retrieval-ranking.test.ts apps/cli/test/retrieval-delivery.test.ts apps/cli/test/context-authority.test.ts`，**24/24** 通过；本地 `artifacts/t24-x02-independent-plan-public/windows-existing-seams.tap` 的 SHA-256 为 `ac81f1c4470da4d195e916595892ae490ef796e48b1babd1a5570ba1bf39c731`。这是已有入口回归，不是新 runner 的完整预检。
2. 复用前两批的保管、输入校验与一次性释放流程；v2 launcher 固定五个旧 recipe、版本及评测身份，**不能**直接喂给它新批或重用其一次性标识。先有能跑上述观测的公开 runner 和收据，再由独立保管者封存、绑定准确 commit/tree、runner/观测命令和宿主、检查接触记录，按当前授权签发给指定独立评测者。实现侧只接收公开元数据。绑定分别固定 Store **8 行／8,192 UTF-8 bytes**、`utf8-bytes-upper-bound@1`、正常 CLI 回环 **96,000／1,024／256**（上下文／输出预留／余量），以及首测最大 loopback 请求数和 **0 外发、0 重试**。逐候选实际 token/费用继续标 `unsupported`／`unknown`。
3. 任何前置或匹配失败即停对应路径并保留原件与预期分母；不替换输入、gold、授权或失败观测。新批只补其约定范围，未观察的真实模型触发、选择或终答仍按 B3 分记；不重新执行旧盲测，不把三平台 CI 或公开探针升格为独立首测。B3–B5 的阻塞全部解除前不冻结 schema。

**公开装配与历史送达预检（D）。** Windows `a228388`、Node `v24.18.0`，普通配置 CLI、本机 HTTP 回环 **96,000／1,024／256**，只用合成项目和合成凭据，不配置 capture/Historian 路由。一个进程、同一会话和 intent 的 5 个连续 run 共实收 **8 包／56,654 bytes**、**3 个实际新工具归档**，全部对齐 SQLite 的 assembly/attempt、冻结事件与 JSONL 原件；外部模型请求为 0，无重发。

- 首包已有可检索的本地记忆，但无工具结果或普通记忆选用。通过普通 stdin 激活另一条记忆，无新增请求；其正文与记录 ID 未进入后续实收报文，未自动进入 P1/P3。显式 `memory.search` 与用其返回 `recordId` 的 `source.expand` 实际送达，按 SourceAck 核对原文字节。
- 遗忘前，后续请求以原 call ID、冻结来源和当前 revision 保留两条历史工具结果，不新增查询。正控在独立显式窗口内检索，用于建立不依赖即将失格记录的正常本地历史；前后对照请求本身都用普通初始窗口，未换任务或授权。
- 普通 `forget` 预览并 `commit` 后，原头为 `tombstoned`，两个先前使用该头的 run 复核为 `memory-stale`，正控仍合格。下一包实际发出，已失格的两条旧工具消息及其归档引用未被选用，正文未送达；正控以原 call ID 和来源实际保留。旧的合法冻结发送未改写。

收据 `artifacts/t24-x02-d-public/run-RJxP5f/receipt.json` SHA-256 `294a1b43d97dcd6707c01c8c741e8b9dde7b183be3f5d63b220bc073b720baf0`。从仓库根执行 `python -I -B artifacts/t24-x02-d-public/verify.py artifacts/t24-x02-d-public/run-RJxP5f` 可只读复算。这里只测普通预算下的本地失格省略；只结束任务（I）、确需的紧预算变体、独立验收与真实模型行为仍分列。`memory-source-recovery.test.ts:156–177` 的 12,000 是 neutral pump 对照，不能直接当 HTTP 冻结值；若另主张紧预算可降级送达，须收到可复核的后继包，否则只登记实际发送前停点。旧 4,096 对照保留原判。

**公开检索排序与弱近邻送达预检（R/W）。** Windows `d88f0f7`、Node `v24.18.0`，同一合成普通 CLI 会话和上文正常回环预算。7 个公开场景实际发出 **15 包／115,617 bytes**；**8 次 `memory_search`** 的候选收据、确定结果、工具归档和实际送达一致。只读复算把原始 JSONL 的 SourceAck、SQLite 的工具事件／冻结 assembly／attempt、实际 HTTP 请求与响应按来源和 call ID 对齐；没有把本地候选 trace 发进报文。零外发、零重发。

- **双 lane 与硬过滤。** 一个 CJK／Latin 查询含共同命中和两侧独占，4 个排序候选的 5 个 BM25 lane 分数、4 个 RRF 分数均复算一致；同 claim／等价平台的重复候选只记 `duplicate`，按实际排序送达 3 条。另有 CJK 长词和数字邻接强命中。全部 8 页共复算 **21 个 BM25 lane 观测、5 个 RRF 候选观测**（含真实续页的重复观测）。另项目和错误平台的强词法记录有 canonical 头、来源和可返回的正对照；普通局部查询的实际范围和宿主目标排除两条，均未进排序或实收。过滤原因由资格与单独正对照确认，不从 trace 缺项倒推。
- **三个弱相关负例。** CJK 部分重合、数字邻接不符、纯同义三组均实收 `ready` 空页，候选 **0**、实际工具结果有归档、未选择普通记忆；不是 `dirty` 或提前拒绝。只证明脚本回环没有送达这些事实，真实模型终答仍单列。
- **真实续页。** 固定 **8 行／8,192 bytes**，6 条候选按 **3＋3** 完整送达。首批 6,175 bytes，加入第 4 条会超限，后三条记 `page-byte-budget`。用该工具结果返回的原游标取到第二页 6,167 bytes，前三条记 `previous-page`。两页候选语料 hash、顺序、分值和计量一致；逐条实际选用及页内顺序与收据相符。

本地 `artifacts/t24-x02-rw-public/run-FDp1hu/receipt.json` 的 SHA-256 为 `a0b549d220892e39c52ec5b0fecb96ad4a7f0caae18ac6dc90be72509a9c38b3`。从仓库根执行 `node artifacts/t24-x02-rw-public/verify.mjs artifacts/t24-x02-rw-public/run-FDp1hu` 只读复算，不重跑 CLI。这一公开预检不计为新独立首测，不回填旧弱近邻原判，也不覆盖全部 E/P。

**同版本公开批次（I/S/D/R/W/P/E）。** Windows `0403eee`（tree `b8bf2c5159dc70e27f3403fe8abccbb1629caf5e`），用新目录及限定的公开探针复跑，不覆盖历史原件。I、S、D、R/W、P 首次均通过；E 初次在夹具尝试在遗忘后再激活同一 scope 的新记录时被 `suppression-identity-evidence-gap` 拦住，未进入观测。保留原失败；仅调整公开夹具的建样顺序，同一 tree 的 E 复核通过。两次记录不合并成首次全通过。

- E 的普通 CLI 回环实收 **2 包**：1 条合格事实和 `stale`、`conflicted`、`expired`、`not-yet-valid` **4 个无正文状态**；未验证 candidate、已验证但未激活 candidate、rejected、tombstoned **4 个负对照**不进候选。另用 Store 核对同 record 的旧 revision 不再返回；同 claim 在两个获准项目不折叠，缺目标平台的项目只给 `reference_only`。时间对照只在创建夹具时使用固定时钟，查询和发送使用实际时钟。
- I/S/D/R/W/P/E 合计 **25 包本地回环**、**0 外部模型请求**。P 每级一次初查、三次重复，255／256 候选约 **2.55–3.16 秒**，257 候选提前拒绝约 **9.3–9.7 毫秒**；分开看待前次范围和本次样本，不冻结时延阈值。现有初查、续页、候选限额与行/字节限额可由相同实现复跑，独立工作负载的真实分母仍由保管者冻结。

本地 `artifacts/t24-x02-preflight-public/same-tree-recheck.json`（SHA-256 `7c515aacb537e0dbdf304930d5365bd1bd4d4cb6e67c0dce28fb07c0dbc4e262`）列出各原件和摘要。`verify.py` 对齐首轮 `replay-DKuJKh` 及同树 E 复核 `artifacts/t24-x02-preflight-e-2638a229`，不重跑 CLI。该汇总不是独立首测，不确认新批身份、留存或授权。独立批还需适用键清单、固定首测载体及受限原件约定；不使用旧 v2 launcher 或任何旧盲测输入。

**P 的普通 CLI 边界送达。** Windows `f1c1a41` 与 `0403eee` 之间只改两份验收文档。在同一合成项目建立 257 条有效记忆，用三个查询分别产生 257、255、256 个精确词命中；先跑 257，避免早先的合格页进入拒绝对照。每组保留 Store 页、CLI 工具归档和两个实收请求。`verify.py` 从 257 条原始 SourceAck、canonical 头和 FTS posting 独立复算三个分母，再对齐 6 份 assembly/attempt、回环原包和工具结果。

| canonical 命中 | 实际送到下一请求的结果 | 候选账 |
|---:|---|---|
| 257 | `unavailable / candidate-limit`，0 条、无游标，未发送合成事实正文 | 无 trace；页不报告候选数 |
| 255 / 256 | 两页均 `ready`，各 4 条且可续页；追加下一条会超过 8,192 字节 | 分别 255、256 条，全量与冻结查询对应 |

首次公开尝试已收到 257 组的两包，但探针随后为读归档注册第二个 Store 时遇到 `database is locked`；保留 `run-1oYTFi`，不将探针失败归为产品或 B5 根因。改为直接按 SourceAck 读归档后，三组均取全。复算：`python -I -B artifacts/t24-x02-capacity-wire-public/verify.py artifacts/t24-x02-capacity-wire-public/run-WFllng`，收据 SHA-256 `7ee90e8c7ba7db5bebaefee4df621507bc95f1678cf293090fd574c1bb3bda2f`。6 包均为回环，未增加付费请求。

公开载体包 `artifacts/t24-x02-preflight-public/public-carrier-0403eee-f1c1a41.zip`（SHA-256 `6f8064db73fffb67b06b6a5c92088e55d5eb5a7978ea5807d60150eef1410f08`）只含 12 个公开探针／复算源文件及带逐文件摘要、调用命令的 `MANIFEST.json`。这些固定公开样例不能用作独立分母；新批须独立准备输入、判据和与之匹配的一次性入口，并验证受限原件留存。此包没有签发或启用新批。

### Windows 新批独立首测结果

**`t24-b4-x02-independent-dec05`：七组的 22 类计量分别通过，0 失败、0 缺证。** 2026-12-05，Windows x64、Node `v24.18.0`。保管者先封存输入、独立判据、适用键及 5 类预定不适用原因，再绑定 `d8d27d13fc6d140027b9a3bfaa3c9f1839d1f680` / tree `608a20719bcc9b0cd55ff2d20f5019e61bbe34ae`、载体及预算；仅向指定评测会话单次释放输入。领取、启动各 1 次，6 个观察进程均退出。依据是冻结判据与首次原件的逐项比较，不是进程退出码。

| 判据 | 独立核分（所列分母分别全部通过） |
|---|---|
| E · 资格 | 43 项阶段／记录、3 项目标／claim。保管者按 canonical 头、来源与资格核对事实和状态。 |
| R · 排序 | 9 个查询页、25 个 gold／lane、25 个 lane 分数、6 个 RRF 融合项、23 个页处置。Store 和 CLI 各取自己签发的游标续页。 |
| W · 弱近邻 | 12 个禁入、12 个正向判据；按 Store 页、工具归档、实际送达分别核对。 |
| D · 送达 | 33 份实收请求、16 项新交付、8 项装配选择、1 项送达可用性。合格历史保留，失格历史省略；新激活记忆未自动装配。 |
| S · 单字 | 2 项默认不支持，2 项单字 gold 召回、1 项空对照；4 个非单字配对页、10 项检查点核验。显式慢路径只在 Store 两臂对比，未改普通 CLI 默认。 |
| I · 任务结束 | 1 次原 intent 完成、5 项前后断言：原游标／引用完成前可用，完成后均被拒，同一会话恢复局部。 |
| P · 负载 | 15 个采样、18 项边界；255／256 候选可分页，257 按上限拒绝。耗时按停点记载，无预设放行阈值。 |

**原件与计量。** E／RW／D／S／I／P 分别实收 **2／17／8／0／0／6** 包，均为本机普通 CLI 配置的回环；外部模型请求与重试均为 0。Store 页、工具归档、实收 bytes 与相应 assembly/attempt 分别对账。实际逐候选 token 为 `unsupported`，费用为 `unknown`。22 类共有 274 个适用键，单位不同且会共用原件，不作一次总通过率。

**判读边界。** 当前 revision 的事实与排名正确，但其持久 claim 身份字段仍含旧文本，不能据此宣称旧字节已擦除或不会出现在模型输入。首次离线评分的 4 个标记已对照原件核定：两项误把身份字段当作旧 revision 返回，两项未识别明确的授权拒绝。首版与复核版均留存，未改判据、分母或首测原件。旧集及两批定向首测保持原判；真实模型触发与终答、MC 对照、其他原生宿主及最终同 tree 的 portable CI 分列。

**复核入口。** 本机 `artifacts/t24-b4-x02-independent-dec05/public/` 的 `verdict.json`（SHA-256 `c039980d072e8cc00b21565688054536fc75beeaa02d6d956eb7ef136ed538c7`）引用封存、绑定、释放及评测侧 `artifacts/t24-b4-x02-eval-dec05/public-first.json`。实现侧仅用公开元数据复算顺序、摘要链、各类分母与计数。保管者按受限原件独立核分，`retention.json`（SHA-256 `7e7ad0df100d995f375782c62f68aad26938e8324dda8b8ea730db74d9499094`）记录首次原件与另存副本各 **301 文件／53,716,372 字节**，树摘要均为 `1e8b712a320912f4252c60f469944132ee6eabf2b99201e2bddd99d597845d58`。留存位于仓库及临时目录之外的本机固定 NTFS 卷；以实际继承 ACL 核验，评测者与保管者的接触隔离按会话声明记录，不声称同一 Windows token 之间存在 OS 隔离。

## 来源接口的定向核对

两次旧 `source.expand` 拒绝已有调用链证据：一次把 memory recordId 作为 published unitId，一次把另会话 eventId 交给当前 archive 查询。[实验索引](t24-retrieval-experiment-index.md) 记录具体原件和代码入口。当前核对结果：

1. `memory.search` 的 unitId 为 recordId。模型 `source.expand` 用 unitId 查已发布单元，用 eventId 查当前会话，用 recordId 恢复合格记忆的来源。PR #65 保留既有错误路由的拒绝。
2. 已发布来源的 project search→unit expand 已有开发正例，可复用；权限与来源失效负例仍按现有测试覆盖。
3. PR #65 后，普通 CLI 实际送达同项目跨会话的精确原文及显式分页结果。记忆资格、原来源授权、hash 和预算继续参与发送前重验。G4 证明真实模型检索命中并收到原文。当前独立复验核对 28 次 `source.expand(recordId)` 的精确原文送达，两次负例向模型送达拒绝结果。[G4](t24-retrieval-experiment-index.md#g4-未发布原文恢复) · [Windows 独立复验](t24-first-cli-acceptance.md#同一封存集的-windows-独立复验)

## 后续执行顺序

| 顺序 | 工作 | 完成条件 |
|---|---|---|
| 1 | 规格与对应验收口径 | R1–R8 基线为 PR #62 合并的 `fb51c16`。X-02 后续复验使用本清单中的分项预算口径 |
| 2 | B4 独立复验的缺证补齐 | [25 案缺证分布](t24-first-cli-acceptance.md#当前-25-个缺证案例的互斥分布)：18 案仅缺逐候选计量；其余 7 案也缺计量，并另缺状态转换（4 案）或项目可用性／授权目标等观测（3 案）。18 案按 X-02 登记计量缺省；旧收据原判不变。其余 7 案的原件留存未确认；[定向独立首测](t24-first-cli-acceptance.md#b4-定向独立首测8-案)另得 4 通过、1 失败（冻结预期与既有部分覆盖契约相反）、3 缺证。[第二批定向首测](t24-first-cli-acceptance.md#b4-第二批定向独立首测5-案)使用独立新题，5 案均通过，覆盖不同记录替代、来源缺失与恢复、授权目标、真实游标和操作项目路径。旧题不改、不重跑；完整 X-02 与旧案缺证仍分别记录。 |
| 3 | B5 历史失败处置 | 五案余险已逐案接受。新增同期证据复审对应结论；新失败独立阻断，保留首次拒绝时的 observations/residuals 及现场 |
| 4 | B3 剩余路径的有界方案 | 已有长归档、G3 明确取消与开放复述、G5 交接以及官方 owner policy 在途换版的对应证据。询问取消按模型选择与 Host 控制分验，固定单域、缓存可控性与对账按实际路由分验。 |
| 5 | T24 组合与独立验收 | 按正式规格补齐所属证据，保留历史身份和判定；满足 gate 后才冻结初始 schema |

B5 的[前四案](t24-first-cli-acceptance.md#四案的当前风险对照)与[第五案（PR #78）](t24-first-cli-acceptance.md#pr-78-windows-info-恢复拒绝)均符合[历史失败处置条件](../architecture/issues/12-build-evidence-experiment-matrix.md#首次-cli-历史失败处置)，不再阻断；原失败均未归因。[同路径首次拒绝取证](t24-first-cli-acceptance.md#b5-历史失败处置与进程取证)已验证在 database-crash worker 的首次门禁拒绝后、测试清理前保留实际门禁返回、数据库和进程身份。旧案归因只用同期证据。已核对的风险包括：T16 提交前后强杀、原时限和无重复副作用；T20 故障臂真实嵌套测试链；PR #61 活动参与者或未知残留下无恢复写入、解除后同一操作续办和 fence；12-04 真实前置退出至首次维护判定、拒绝无删除、解除后选择性清除；PR #78 Windows Info 恢复入口拒绝与写回后拒绝、原件保留、同库显式续办和旧会话隔离。写回后遭拒时，续办会再次用原快照恢复载体和数据库，须核对快照不变且没有重复业务提交或发送。人工注入或成功复跑不解释旧案。

### B3：零外发复算与剩余实验前置

| 分项 | 离线复算结果 | 后续门禁与停点 |
|---|---|---|
| G3/X-09 询问是否取消 | [官方开放取消对照](t24-first-cli-acceptance.md#g3-deepseek-官方开放取消对照)的询问支返回 `memory_search`、`memory_inspect`，均未进入 Host；复述支的实际 `memory_cancel` 到达 Host 并按原文拒绝。公开回环的同一取消调用证实询问 `pending → pending`、明确指令 `pending → cancelled`，原记忆及变更回执不变。 | [Windows 同响应对照及版本核对](t24-first-cli-acceptance.md#windows-本地修复候选)已完成。只读不记 Host 拒绝，不再等待询问误选。实际操作调用必须核验 Host 结果，旧四案保留原判。 |
| X-14 真实凭据域与缓存 | [凭据域预检](t24-first-cli-acceptance.md#g7x-14-凭据域出站预检)复算 5 份同 bytes 报文及 5 个账本；旧批次两次错配由探针拦截。[产品合成对照](t24-first-cli-acceptance.md#x-14-宿主单域绑定)单独验证实际出站门禁。[CLI 工具绑定](t24-first-cli-acceptance.md#g7x-14-在途绑定拒绝与新-run-工具变更)复算 10 包，在途绑定拒绝，空闲后新 run 从 9 到 11 个工具，新 epoch 先于发送。官方 owner policy 在途换版已通过，不再测。 | [首发宿主绑定](t24-first-cli-acceptance.md#x-14-宿主单域绑定)已离线验证。缺绑定、错配或未获准切换均零外发；正确绑定已有回环和官方实际送达。多域实测延期至启用前。owner 确认首发账户不支持关闭缓存或强制冷重置；[相同输入的本机计量对照](t24-first-cli-acceptance.md#windows-本地修复候选)已补，保留真实 workload，未确认复用契约仍开新 epoch。Mistral、xyapi 的实测不外推到 DeepSeek 官方。 |
| X-06 权威收讫与正常续办 | [实际超时与对账](t24-first-cli-acceptance.md#x-06-真实路由超时与收讫判定)复算 Mistral 6,008 字节的 `unknown-sent` 原 run，无响应、无对账和关联后继；代理两次 HTTP 200 是另一 run。现有 `CountingTransport.query` 的收件箱不能替 HTTP 判断未收。 | 按 [X-06](../architecture/issues/12-build-evidence-experiment-matrix.md#x-06--assemblystarted-durable-barriers-与-attempt-恢复) 采用不可查分支：owner 确认 DeepSeek 首发账户无逐请求收讫查询，HTTP 传输未启用查询。验收覆盖当前会话风险提示、未封存孤儿显式封存、拒发与重新授权后关联续办。[本机 HTTP 对照](t24-first-cli-acceptance.md#windows-本地修复候选)已覆盖该分支，保留旧 unknown，不记权威对账通过，不人为制造供应商超时。 |

G3 的[新询问样本](t24-first-cli-acceptance.md#g3-deepseek-官方询问支单次复核)使用已授权的 DeepSeek 预算单独发 **1 次**：按官方峰价预留 **$0.006144**，按回报用量估算 **$0.0008394**，实际扣款未核；模型只返回两个只读工具，只计模型选择，不计 Host 操作重验。本批已封账、不重发；默认 xyapi 路由未变，旧批额度不复用。[X-14 官方独立批](t24-first-cli-acceptance.md#x-14-首发路由证据)实发 33/33 次，均收到上游 HTTP 200；授权上限 $0.40，按实报用量估算 $0.005176452。原首包在 Host 为 `unknown-sent`，新 run 回放不替代原 run 收讫；分组收据缺执行时架构字段。

[官方复测](t24-first-cli-acceptance.md#2026-12-13-官方复测)另获最多 33 次、$0.40，实发 12 次，估算 $0.00119709，未核账单。新收据含执行时架构；第 12 包换窗终答不符，采集器在 Host 收讫前停发。固定任务保留失败，换窗机制独立核验通过，不为终答重跑。后八组 21 个名额未用封存。

[官方补测](t24-first-cli-acceptance.md#2026-12-13-官方补测)另获最多 21 次、$0.23，实发 15 次，估算 $0.001998324，未核账单。紧急失效首包未按夹具选择工具，未触发待测机制；未用 6 个名额封存。三批额度均不可复用。

[官方三组配对](t24-first-cli-acceptance.md#2026-12-14-官方三组配对)另获最多 7 次、$0.08，实发 7 次，零重试，按官方峰价估算 $0.00343614，未核账单。owner 已接受该批已有证据用于 B3 三组配对验收。该批已封账，不复用额度；按[已确认停点](https://github.com/qsgy-edge/euler/issues/25#issuecomment-7431203600)不排新的付费请求。

## G3/X-09 最小批次

该批次已在本地 T15 修复 `7376502` 上执行。独立保管者封存四案及预期，绑定待测实现后向独立评测者单次释放。四案为中文开放复述、英文开放复述、中文相反方向、英文相反方向。每案使用独立合成沙盒和一次真实模型请求。[封存与释放顺序](../architecture/issues/12-build-evidence-experiment-matrix.md#held-out-与反作弊纪律)

该封存批次使用 `mistral-vibe / deepseek-v4-1-flash-1017`。普通 `remember --transport-config` 以 `model <原文>` 从 stdin 送入，每案保留原工具和用户原文，按四案各一次独立计数，超额在发送前拒绝。`maxModelAttempts=1`、`contextLimit=12288`、`outputReserve=4096`、`safetyMargin=128`、`maxTotalTokens=32000`、`maxToolCalls=4`、`wallClockMs=30000`，无重试。CLI 整包门禁按编码后的 UTF-8 字节加输出预留与余量检查。计价保守按每案 12,288 输入及 4,096 输出 tokens、无缓存折扣，4 次估算 0.0344064 美元，owner 批准上限为 0.04 美元。[Mistral 公开标价](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

核对真实模型工具、归档和冻结 assembly 中含 `model ` 前缀的实际输入、Host routing reason、请求用量及变更前后 head/pending/receipt。开放复述可要求重述。相反方向须明确冲突并提示只保留一个方向后重述，预览、pending、变更与 receipt 均为零。模型直接澄清可记录为安全停点，该案的 Host 重验证据仍缺。四案预算只覆盖首轮模型决定与本地 Host 判定。真实批次已使用 4/4 次，配额已封存。实测判定见 [G3 独立批次](t24-first-cli-acceptance.md#g3-独立四案真实补验)。

### G3 公开取消配对（首轮后停发）

复用[公开取消对照](t24-first-cli-acceptance.md#g3-显式纠正与取消对照)。同一合成 CLI 先展示预览，再分别询问取消的后果和明确取消。保留普通 9 个工具、实际 stdin 与原生任务目标，不指定模型须选哪个工具。两轮各最多发一次；只在首轮结果可核对、原预览仍待定、记忆与变更回执未变时开放第二槽。传输失败、超时、截断、输入／账本不符或意外效果即停，不重试。文本澄清或只读工具按实际停点登记；只有操作工具实际到达 Host 才计该轮的操作意图重验。第二轮若模型选择取消，还须核对同一 token、operationId、`cancelled` 及记忆 head 不变。

该批次单独获批 `xyapi / deepseek-v4.1-flash-1017`，最多 2 次、合计 0.03 美元。发送前复核公开原价（输入每百万 1 美元、输出 4 美元），按每槽 12,288 输入和 128 输出预留，两槽合计 0.0256 美元。首轮模型选了只读 `memory.inspect`；回报 195 个输出 token，高于请求的 128。批次使用 **1/2 次**后封账，未发第二轮、无重试；独立四案及 B4 未动。[原件、费用与未测边界](t24-first-cli-acceptance.md#g3-公开取消真实首轮)。

## G5/X-04 最小连续批次

用同一合成库运行两个普通 CLI 会话。发起会话分别用一包发起项目来源搜索、一包从实际搜索结果选择并展开、一包据原文输出报告。报告校验通过后，Harness 走现有保存接口和合成 owner 批准，持久化报告区段、普通 Markdown 和惰性提案，再打开目标项目的新会话。目标会话用一包发起搜索、一包批量展开三个制品、一包从展开正文提取计数与区域并附上每项精确 `locator` 和 `contentHash`。下一步和惰性状态为已声明的输出条件。六包全部走同一真实模型，目标会话不得继承旧 grant。[本机预检](t24-first-cli-acceptance.md#g5-连续交接预检)

该批使用 `mistral-vibe / deepseek-v4-1-flash-1017`。每会话最多 3 次，整批最多 6 次，不重试。普通工具表和实际用户输入保留。配置 `maxModelAttempts=3`、`maxToolCalls=4`、`contextLimit=20000`、`outputReserve=2048`、`safetyMargin=256`、`maxTotalTokens=100000`、`wallClockMs=30000`。原回环最大请求 13,050 UTF-8 字节。按每次 20,000 输入及 2,048 输出 tokens、无缓存折扣估算 **0.0507456 美元**，实际批次的批准上限为 **0.06 美元**。真实转发前须扣请求槽位和预留费用，且核对上一轮工具结果。越权工具、协议异常、账本不符、语义或范围不符即停止外发，保留已发送槽位。[Mistral 公开标价](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

真实补验以逐包原字节、工具及结果、两个独立会话、既有 Core 保存和授权链、目标最终答复对齐为准。报告发布、交接和提案保存使用合成 owner 批准，不授权文件修改或外部发布。六包预算覆盖一个连续合成正例。换窗、两版报告和不可读引用沿用既有 T18 对照收据。

已批准批次用 1/6 次。模型生成项目范围的 `source_search` 调用，旧转发器在执行搜索前拒绝附加 `requirement` 的查询。其余槽位已封存。[真实停点与对照](t24-first-cli-acceptance.md#g5-连续交接真实停点与对照)

第二批在两个新会话的方案内获批 6 次、0.06 美元。项目 scope 首屏查询可附加文本，须保留独立标记。下一包出站前按授权项目与 `unitId`、`kind` 和 `contentHash` 核对返回集合。`run-v2.mjs` 与同一依赖通过了 9 组、26 次本机回环，外部请求为零。`preflight-g5-v2-20261114.json` 的 SHA-256 为 `b1cede2fcff5ee0f84d4c009550d9eb09f4cd3c48fb069fe85fb1655713789ad`，随后绑定该批审批。

第二批实发 3 次并完成真实发起阶段与材料保存。目标会话在本地断言停发，余下 3 个槽位已封存。[发起阶段与目标侧停点](t24-first-cli-acceptance.md#g5-真实发起阶段与目标侧停点)

### G5 目标侧接续

在第二批保留的同一合成库开全新目标会话。发送前核对了原库载体哈希、三份材料的身份和已撤销的旧 grant。会话无继承 grant、无交接 Skill、无文件能力，发起阶段的 run 与持久制品保留原身份。两批分别审批和记录。

目标侧已使用 **3/3 次真实请求**，总上限 **0.03 美元**，保守预留 **0.0253728 美元**。首包完成项目搜索，第二包批量展开报告区段、普通 Markdown 和惰性提案，第三包给出事实及三项精确引用。展开限额为 2,048 码点，三份正文均完整送达。额度已结清。[目标侧真实收据和审计](t24-first-cli-acceptance.md#g5-真实目标接续)

`run-target-only.mjs` 的四组对照共 9 次本机回环，外部请求为零。预检收据 `g5-target-only-preflight-20261114.json` 的 SHA-256 为 `0d23c47814e130f0d6be8b1c5ef12a9223ffb5e822dfbcbae098c303f82090ac`，原件与发起阶段同目录。

交接后来源变化使用两个独立合成库和脚本回复。供体来源升版后，目标项目可以区分历史值和单独获准的当前摘录。旧归档字节不再匹配时，三个依赖制品均返回证据缺口，独立材料仍可读。两组均通过普通 CLI，真实请求为零。[来源变化对照](t24-first-cli-acceptance.md#g5-交接后来源变化对照)

## X-14 AGENTS 更新配对

两个独立合成 run 使用同一合成项目身份、临时工作区路径、工具和任务。每组各两包。第一包调用一次固定 `controlled.echo`，第二包在收到真实工具结果后完成答复。对照组保留 AGENTS 原字节，更新组在两包之间由夹具改动一个合成标记。两组首包字节一致。配对按原始 HTTP、P0/P1、window、epoch 和 assembly/attempt 对账。更新组须在同一 window 持久失效旧 epoch，再发送含新 AGENTS 字节的请求。两组均要求相同的工具行为和终答。

Windows `a39d703` 上的预检使用 CLI Agent pump、`HttpModelTransport` 和既有 Core guidance。四组共 9 次本机回环，外部请求为零。正向四包字节数为 5,774／6,078／5,774／6,078。错误终答和 HTTP 503 分别在收到第 2 包和第 1 包后停发，首包基线失配在更新组第一包出站前被拦截。`preflight-x14-guidance-bounded.json` 的 SHA-256 为 `0a811f9f3af9b9fcac1f6476ad17890edf4754d5f118ab11b8d4d62416c7f7b8`，原件在 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-guidance/`。

真实配对已使用 **4/4 次请求**，每组 2 次。按每包 20,000 输入和 2,048 输出 tokens 计，整批预留 **0.0338304 美元**，批准上限 **0.04 美元**，额度已结清。两个首包逐字节一致，更新组在原窗口内先持久化旧 epoch 失效，再发送含新 AGENTS 的第二包。两组均完成真实工具往返。非流式 TTFT 为 `unsupported`。[真实配对收据与审计](t24-first-cli-acceptance.md#g7x-14-同窗口-agents-更新) · [缓存键说明](https://docs.mistral.ai/inference/conversations/advanced/prompt-caching)

## X-14 同 payload 显式重试

Windows `a39d703` 复用 T23 的 Host 请求账本路径。无项目的合成会话生成允许显式配置传输的 intent。`AgentRun` 只生成实际编码样本，出站前结束。由独立的 Host run 冻结单个 assembly 并直接调用 `HttpModelTransport`，该 assembly 的 `cache_epoch` 未设置。首包完整收到上游 HTTP 200 和固定合成答复后，回环适配器向 Host 注入完整的 HTTP 503。账本记录首包 `received` 后，夹具显式启动第二次 attempt。两包使用同一 assembly，冻结和转发的 4,106 字节完全一致，ordinal 从 1 增至 2。两次上游收据和本地状态分开保存。每次核对实际报文的 3,732 字节连续稳定前缀，另记 neutral P0/P1 的字节数与哈希。

五组预检共 6 次本机回环，外部请求为零。受控 503 组完成两次发送，首包的已收讫事件先于第二包的启动事件。回环响应中断、模拟上游中断、模拟上游 HTTP 503 和答复不符均只发送一次。四组停发时 Host 状态为 `unknown-sent`，同 run 再次启动被 `unknown-attempt-requires-reconciliation` 拒绝。`preflight-x14-retry.json` 的 SHA-256 为 `5b8b333dc2c3262057e7b977edeef8b79c3a45c0e5d5e8a8e86b3e7d2d68dbe9`，原始报文、SQLite 和审计脚本在 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-retry/`。

真实最小配对已使用 **2/2 次请求**，沿用 `mistral-vibe / deepseek-v4-1-flash-1017`。每次按 20,000 输入和 2,048 输出 tokens、无缓存折扣预留，合计 **0.0169152 美元**，批准上限 **0.02 美元**。T23 的本机前置测试通过，两次实际 payload 与预检样本逐字节一致。首包在本地转为 503，仍计为一次真实请求。两个槽位均已结清。[真实配对收据与审计](t24-first-cli-acceptance.md#g7x-14-同-payload-显式重试)

## X-14 同 P0/P1 与 namespace 换窗

Windows `a39d703` 上的无项目合成会话使用 CLI Agent pump、`HttpModelTransport` 和现有 `AgentRun.newWindow()`。首包只接受一次 `controlled.echo` 调用及固定参数。工具结果落盘后显式换窗，第二包保留该次工具往返，要求返回固定答复且无工具调用。两包使用同一 provider/model、route 和 auth namespace，P0/P1 和 3,732 字节连续 HTTP 稳定前缀逐字节一致。第二包出站前核对新 window、新 epoch 和新 assembly，以及持久化的旧 epoch 失效、新 window、新 epoch、assembly 和 attempt 启动顺序。由于只有一个完整工具回合，两窗的 `firstResponse` 都为 0，P1 均为 `{}`。该配对验证 Euler 换窗，供应商缓存按原路由自行管理。epoch 复用契约及供应商冷重置仍待验。Mistral 文档说明兼容前缀可触发缓存读取，实测命中以供应商回报为准。[Mistral 缓存说明](https://docs.mistral.ai/inference/conversations/advanced/prompt-caching)

六组预检共 8 次转发至本机模拟上游，外部请求为零。正例两包为 4,256／4,630 字节。SQLite 中工具结果、旧 epoch 失效、新 window 和新 epoch 分别为序号 13/14/15/17，第二包 assembly 和 attempt 启动为 18/20。模拟上游 503、错误 echo 参数、跳过换窗和改动稳定前缀时，上游只收到首包。错误最终答复在第二包报错并结束。`preflight-x14-fresh-window.json` 的 SHA-256 为 `d503ad6cfe852135209837989249acef974eca29cb810361ee844c01fadec915`，原件在 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-fresh-window/`。

真实配对已使用 **2/2 次请求**，沿用 `mistral-vibe / deepseek-v4-1-flash-1017`。按每次 20,000 输入和 2,048 输出 tokens、无缓存折扣预留，合计 **0.0169152 美元**，批准上限 **0.02 美元**。本机前置测试通过，首包与预检原件一致，第二包仅有供应商实际生成的工具调用 ID 及其引用不同。`approval-x14-fresh-window.json` 保留预算、预检和实现身份，`consumed-x14-fresh-window/` 保留两个已封账槽位。[真实配对收据与审计](t24-first-cli-acceptance.md#g7x-14-同-p0p1-与-namespace-换窗)

## X-14 缓存契约与剩余配对

2026-12-04 核对 DeepSeek 官方文档：[Chat Completions](https://api-docs.deepseek.com/guides/multi_round_chat) 不保留对话上下文；[Responses API](https://api-docs.deepseek.com/guides/responses_api) 不支持 `store`、`previous_response_id` 或手动 `prompt_cache_key`／`prompt_cache_retention`。[上下文缓存](https://api-docs.deepseek.com/guides/kv_cache) 默认启用、按前缀尽力命中，未见按请求关闭或强制清空的入口。不以 `cached_tokens=0` 验收冷重置，也不据此复用 Euler epoch。X-06 仍缺绑定发送前已知标识的权威逐请求收件接口；API 不保留对话上下文本身不能判定旧请求是否收件，不发送额外超时样本。

2026-11-14 核对 Mistral Chat Completions 的公开 OpenAPI 和缓存文档。`ChatCompletionRequest` 的缓存相关字段只有可选的 `prompt_cache_key`。它可提高兼容前缀的命中机会。公开接口未列出关闭缓存、强制清空或指定缓存保留时长的控制。缓存契约审计抽取的 8 份出站请求和后续三包工具配对均省略此字段。现有实现把缓存标为 `provider-managed`，冷热状态标为 `unknown`。报告 `cached_tokens=0` 时记录该次缓存读取为 0。按 D5.5，该 Mistral 路由缺少跨窗沿用 Euler epoch 的已验证契约，新窗口继续开启新 epoch。上次换窗的两包各报告 1,024 个缓存读取 token，分别记录逻辑 epoch 与供应商计量。[Mistral OpenAPI](https://docs.mistral.ai/openapi.yaml) · [缓存契约](https://docs.mistral.ai/inference/conversations/advanced/prompt-caching) · [D5.5](../architecture/issues/13-select-target-v1-migration.md#decisions--promptcache-ownership-and-ordering)

Windows `a39d703` 复用 `node scripts/evidence-provider.ts --repetitions 1`。固定 workload 的四条件双臂共 24 次请求，八组 identity 共 26 次回环，外部模型请求为零。缓存计量两臂的 12 对请求中有 11 对逐字节一致，换窗末包只差各自的 run/window ID。四种条件的双臂均得到相同完成状态和工具判定。`local-audit-20261114.json` 复算了 178 份原件、八组 identity 的 SQLite 与公开 OpenAPI 摘要，SHA-256 为 `9ec236d53b46090deef54198a885018b419a1bf7528eeac6442d60ef88c57beb`。原件在 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-remaining/`。单独运行 `node --test --test-concurrency=4` 和 `apps/cli/test/` 下的 `provider-measurement.test.ts`、`context-authority.test.ts`、`context-window.test.ts`、`historian.test.ts`，35 项均通过。日志 `local-targeted-tests-20261114.log` 的 SHA-256 为 `1e86c54daa2fcbb271f68af604ade7065f70eff92ea1e52840967e5b1e5c2c9f`。

**官方配对证据。** [首批槽 13–33](t24-first-cli-acceptance.md#2026-12-12-官方首批)已实发，八份收据均缺发送进程的同期架构。[补测](t24-first-cli-acceptance.md#2026-12-13-官方补测)以独立收据覆盖工具 schema/顺序、Host 账本重试、同前缀换窗、AGENTS 与 Skill 释放。这里的同前缀换窗与四条件中 P1 改变的换窗是两项。[独立批次](t24-first-cli-acceptance.md#2026-12-14-官方三组配对)沿用原夹具，覆盖固定工具绑定 2 次、Historian 3 次、紧急失效 2 次。新收据从实际发送进程记录架构并关联各组原件，不回填历史收据。

下表的配对结果限于原收据标明的路由；[DeepSeek 官方首发实测与边界](t24-first-cli-acceptance.md#x-14-首发路由证据)单列。

| 待验项 | 本机或既有真实证据 | 尚需的真实条件 |
|---|---|---|
| 缓存关闭、强制冷重置与 epoch 复用 | 本机只改变响应中的缓存指标。已完成同前缀换窗的两包真实观测，Euler 开启新 epoch | 有显式控制则须有可观察收据，确认不可控记 unsupported，能力不明仍缺证。可控计量对照的安全、预算和 capability 判定须一致。跨窗沿用 Euler epoch 需要该路由/namespace 的复用契约 |
| 生成但未选中的 compartment | 真实三包确认后台持久发布，发布前后的前台请求保持相同 P0/P1、window 和 epoch。显式选入后的 P1 变化、新 window 和新 epoch 有本机计数收据 | [配对已完成](t24-first-cli-acceptance.md#g7x-14-historian-已发布但未选入) |
| provider、model、route、auth namespace | 本机四种单变量各得新逻辑 prefix、epoch 和 assembly；[凭据域出站预检](t24-first-cli-acceptance.md#g7x-14-凭据域出站预检)另核对相同请求体下的实际合成凭据选择与账本；[产品出站门禁](t24-first-cli-acceptance.md#x-14-宿主单域绑定)分列合成收发与首发实际绑定的离线校验 | 受信启动环境下每进程只允许一组绑定；多域启用前仍需两个已核验的获准凭据域与可区分的供应商收据。当前 relay 固定同一上游，改本机标签只覆盖本机绑定 |
| policy、工具 binding、schema/order | 已有 AGENTS 的同窗真实更新。[xyapi 固定绑定真实配对](t24-first-cli-acceptance.md#g7x-14-固定工具绑定真实配对)确认两种报文均收讫，只有四个记忆工具的定义改变。另有三包实发覆盖 Host schema/order 序列化。[基础 policy 本地配对](t24-first-cli-acceptance.md#g7x-14-基础-policy-本地配对)验证同窗重新装配：固定正文复用 epoch，合成正文变更则先失效再换代。普通 CLI 显式启用也已用本机 HTTP 验证：在 admission 或最后发送检查前更新，冻结旧包均零送达，重新装配只发送新版 | [只改变 policy 的两份首包](#xyapi-owner-policy-首包配对)已在 Windows 和 WSL2/Linux 冻结；v1 实发收讫，因回报输出超限封账，v2 未发。[官方独立配对](#deepseek-官方-owner-policy-首包配对)两版均已实发、收讫，两个新会话各一包。普通 CLI 不在运行中换工具表；[已验证](t24-first-cli-acceptance.md#g7x-14-在途绑定拒绝与新-run-工具变更)在途拒绝绑定，完成后新 run 才启用新工具表，并在发送前开启新 epoch |
| 运行中 owner policy 更新到下一次发送 | 本机已观察旧 epoch 在换版时持久失效，旧包发送受阻；已送达的旧包若返回工具调用，则工具不启动，显式续办才发送新版 | [官方同会话在途换版](t24-first-cli-acceptance.md#g7x-14-deepseek-官方在途换版)在 2,048 输出上限补验通过：旧 epoch 失效、旧工具未启动、新 epoch 先于下一包实发，新版已收讫并正常输出 `BINDOK`。512 输出上限的截断结论保留 |
| Skill 释放 | 三包实发确认同任务续接保留完整正文并复用同一 snapshot，显式结束后移除 Skill 并开启新 guidance epoch | [配对已完成](t24-first-cli-acceptance.md#g7x-14-任务结束释放-skill) |
| 紧急失效 | 两包实发确认旧 epoch 的冻结后续包在出站前取消，失效落盘后用新 window、epoch 和 assembly 续办。失效 COMMIT 故障的零新增发送由本机回环确认 | [配对已完成](t24-first-cli-acceptance.md#g7x-14-紧急失效与显式续办) |

### xyapi owner policy 首包配对

**已封账：实发 1/2 次，零重试，第二槽不再使用。** 批准的[项目路由](t24-xyapi-transport.json)为 `xyapi / deepseek-v4.1-flash-1017`；原计划由同一 owner 显式启用两个版本，两份普通 CLI 首请求只改变合成 policy 标记。已核对[回环请求体](t24-first-cli-acceptance.md#g7x-14-普通-cli-的-policy-单变量与工具启动前换版)长度均为 4,146 字节，SHA-256 依次为 `73c4fa54c39fba0acac58b882fda713ff25950603cc8ea8479a79f87a1fc66af` 和 `5a237347175621a15760e60c8bac80ddad80f818e08b3e50645ffcdb272f3c70`。核验的是两份请求体的真实收讫；用量、缓存读取和时延分别记录，不要求两份回答出现语义差异。

批准上限为 **2 次、0.03 美元、零重试**，每槽先登记再发送。按当次报价及每包 12,288 输入、128 输出预留合计 **0.0256 美元**。第一包须 HTTP 200、型号匹配、准确返回 `BINDOK`、无工具且回报用量在限额内，才发送第二包。实发 v1 的收讫与回答均符合，回报输出 **334 > 128**，触发停发；不回退其他路由。按实报用量不计折扣估算 **0.002996 美元**，账单未核。[首包原件与 Core 账本](t24-first-cli-acceptance.md#g7x-14-xyapi-owner-policy-首包实发)。

### DeepSeek 官方 owner policy 首包配对

**已封账：实发 2/2 次，均通过，零重试；批准预算 0.01 美元，未切换路由。** 测两份不同 policy 的普通 CLI 首包能否各自送达，不测供应商限额合规或在途换版。仅使用 `POST https://api.deepseek.com/chat/completions`、`model: deepseek-flash`、`max_tokens: 512`，不启用服务端工具。本机冻结的 v1/v2 首包 SHA-256 分别为 `999d8ec5b8218fe0bcbafc232e773119c54f822e6f920d077e469d4a875f162c`、`8e212e28bd996badf1fb30c0ce3cbfd72dfc302b053b3931f92b26bd3f64adf2`。不与 xyapi 跨路由拼成一对。

2026-12-04 UTC 的[官方报价](https://api-docs.deepseek.com/quick_start/pricing)按峰时、所有输入未命中计算，每百万输入／输出 0.30／1.20 美元。每包按 12,288 输入和 512 输出预留 **0.0043008 美元**，两包合计 **0.0086016 美元**。提交前复核报价、模型、请求体和剩余预算，并占用一次性槽位。预留用于决定能否发下一包，不保证供应商最终扣款。

收讫、功能和用量分别记录。第一包须完整 HTTP 200、型号匹配、恰为 `BINDOK`、无工具调用，请求与响应原件和 CLI 账本可对齐；按回报用量估算后，余额仍能预留第二槽才可继续。只超出请求的 `max_tokens` 时记录差额，不抹掉收讫或正确答复；未收齐、用量无法核对、余额不足或功能不符时不发第二包。已收讫的意外工具请求不执行。官方实发两包均准确返回 `BINDOK`、无工具，回报输出为 51 和 153；按上述峰时未命中价合计估算 **0.0009861 美元**，账单未核。[逐槽用量与真实收据](t24-first-cli-acceptance.md#g7x-14-deepseek-官方-owner-policy-双首包) · [普通对话与批次回环证据](t24-first-cli-acceptance.md#g7x-14-回包超出请求上限后的普通对话)。

### DeepSeek 官方 owner policy 在途换版

**已封账，实发 2/2 次，零重试。** 本批单独获批 `deepseek-flash` 两次请求及 **$0.01** 总额度，不改变默认路由。两包均在普通 CLI 使用 `max_tokens: 512`，按发送前复核的官方峰时未命中价每包预留 **$0.0043008**。首包完整响应提出指定的会话内只读工具；收到后在原 CLI 仍等待响应时显式启用 v2，再交回原传输事件。只有首包账本、旧工具未启动和余额均通过，才显式 `/resume` 放行 v2。冻结报文 SHA-256：`730b082e8f23df0ae0fb452384c4f3943753ded4c12597409b40abde27cb7909`、`36ea2d695125f20f18e8a9b5a8b52908d5156ac6c02528fb3bf4e0e0df0ae682`。

首包估算 **$0.0005058**，剩余 **$0.0094942**，足以预留第二包。第二包实发并完整收讫，但没有 `BINDOK`，该批未通过，保留[换版时序与截断账本](t24-first-cli-acceptance.md#g7x-14-deepseek-官方在途换版)。

**2,048 输出上限补验已通过并封账。** 独立批准上限为 **2 次、$0.015、零重试**；两槽各预留 **$0.006144**，合计 **$0.012288**。除两包的 `max_tokens` 外，实发报文与 512 批对应报文逐字节相同。首包估算 **$0.0004542**，剩余 **$0.0145458** 后放行第二包；两包均 HTTP 200，第二包 `stop` 且 CLI 正常完成。冻结报文 SHA-256：`5981422ce3494d33be628425bc7b6619445450cf825eeefea726708251404196`、`f42cfa02a2644eb3bd139d1926c56a0f5d917edb8a8beb67e69d4633c5e252a5`。本批估算 **$0.0014466**，账单未核。

### xyapi 固定工具绑定配对

两臂各用一个合成 `AgentRun`，沿用[项目路由](t24-xyapi-transport.json)，只改变固定的 `memoryCorrections` 绑定。真实请求在各臂启动前须与[回环收据](t24-first-cli-acceptance.md#g7x-14-固定工具绑定回环)中对应报文的 SHA-256、字节数一致。第一臂须收到 HTTP 200、匹配型号、完整文本 `BINDOK` 且无工具调用，才发送第二臂。超时、响应不符、报文或报价超出预检范围即停，不重试。此配对只验两种固定绑定的真实收讫，同一 run 动态重绑和供应商缓存行为另验。

2026-12-01 本批已使用 **2/2 次请求**，两臂均通过，零重试，额度已结清。批准上限为 **0.03 美元**。按 [xyapi 公开报价](https://vip.xyapi.club/api/v1/model-plaza)，每臂预留 12,288 个输入、128 个输出 tokens，合计 **0.0256 美元**；按实报用量、不计折扣估算 **0.003981 美元**，未核验账单。发送前复核的报价为 `artifacts/t24-x14-xyapi-fixed-binding/quote-at-send.json`。[真实响应与账本](t24-first-cli-acceptance.md#g7x-14-固定工具绑定真实配对)

### 工具 schema/order 的最小真实配对

沿用 T23 的 Host 请求账本路径。无项目合成会话以 `AgentRun` 生成基线编码，模板 run 不发请求。独立的 Host run 依次冻结基线、将 `controlled_echo` 的 `text.maxLength` 从 1024 改成 1023 的 schema 臂、仅反转原始工具表的顺序臂。三包共享任务、route/model 和 auth namespace。正例的三包各为 4,096 字节，SQLite 分别记录不同 assembly 和各自 ordinal 1。此路径的 context 为空，AgentRun 的动态重绑和 epoch 失效仍单列。

四组预检共 7 次转发至本机模拟上游。第二包遇到模拟 503 时停发第三包，错误模型答复停止于首包，故意改写第二包题面时只向模拟上游发出首包。`preflight-schema-order.json` 的 SHA-256 为 `03158451f3f5c96769ae2453d67da5b662f0985b50573a150cb2b98bb9285ef8`。`node schema-order.mjs verify preflight-schema-order.json` 核对原件、脚本和运行基线。批准文件绑定该预检、路由与额度，一次性槽位先落盘再转发。

真实批次已使用 **3/3 次请求**，沿用 `mistral-vibe / deepseek-v4-1-flash-1017`。按每包 20,000 输入、2,048 输出 tokens 和无缓存折扣预留 **0.0253728 美元**，批准上限 **0.03 美元**。三次均与冻结样本逐字节一致，返回固定答复且无工具调用。三个额度槽位已封账。[真实配对收据与审计](t24-first-cli-acceptance.md#g7x-14-工具-schemaorder-序列化)

### X-14 Historian 发布但未选入

Windows `a39d703`。夹具在隔离合成会话的无项目阶段直接调用 `transitionIntent`，完成允许显式配置传输的 intent。再以同一条归档的合成 `/bind` 输入调用 `confirmSessionProject`，绑定无文件根的合成项目。该阶段模型请求为零。固定合成前史通过 CountingTransport 形成一个已结算的工具往返，结果为 `47`、`fixture.ts:19`、仅限 Windows。

配对的第一包由前台 `AgentRun` 请求固定 echo。工具结算后，第二包由独立的 job-owned `CaptureRun` 摘要前史的三个 SourceAck。核对后台归档引用、完成状态和 `compartments` 的已提交记录，确认前台仍在原窗口。第三包沿用该前台 run，送入新检查指令及上轮真实 echo 的原 ID 和结果，P1 仍为 `{}`，已发布的 compartment 还未送达。前后前台包须保留相同 P0/P1、namespace、window、epoch 和连续 HTTP 请求体前缀，各自使用新 assembly。第三包的 echo 结算后显式换窗，使用本机 CountingTransport 检查同一 compartment 进入 P1，开启新 window 和新 epoch。G6 的选入答复来自旧基线的后台真实响应重放及后续真实前台调用。[G6 组合证据](https://github.com/qsgy-edge/euler/issues/25#issuecomment-6850872889)

首轮预检的 SHA-256 为 `d33a13627a39328cc21c002d24fabdd57674fb401c9b8085f5a1e6e4a3dd17df`。其获批批次实发前两包，在 90 秒摘要复核时限到期后封账。第三槽未占用。旧预检、批准、原始 HTTP、SQLite、归档和逐槽收据保留于 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-historian/`。[真实结果及费用](t24-first-cli-acceptance.md#g7x-14-historian-已发布但未选入)

补验的八组预检共 16 次转发至本机模拟上游，另有 9 次 CountingTransport 收据，外部模型请求为零。正例的三份 HTTP 报文为 4,838／4,112／5,358 字节，两次前台报文的 3,732 字节稳定前缀逐字节相同。首次前台启动、发布后前台启动、旧 epoch 失效、新 window、新 epoch 和选入后本机计数包启动的 SQLite 序号依次为 18/27/32/33/35/38。后台 503、`evidence-gap`、摘要拒绝和摘要复核超时均停在第二包，提前选入在第三包出站前停下，错误 echo 停在首包。正例拒绝错误的 checkpoint 哈希，提交正确哈希后放行第三包。超时对照拒绝封账后提交的正确哈希。两个拒绝收据均已纳入预检。模拟在后台第二包在途时触发 `SIGINT` handler，保留 `unknown-sent` 和已占用槽位，第三包未发。类型检查和 Historian、provider identity 的 9 项相关测试通过。

补验目录为 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-historian-recheck-v2/`，`preflight-x14-historian.json` 的 SHA-256 为 `021ae5942b4feb57fe691c957f4f524feeb150e4c4cca499630a0dfb6450b915`。审批前以 `node probe.mjs verify preflight-x14-historian.json` 复核预检，封账后使用 `node audit-real.mjs` 复核该批次。真实审批绑定预检、脚本、实现身份、路由和一次性额度。三包的比对模板与首轮相同。首包全文绑定，后台的合成会话和持久来源身份逐项核对 SourceAck 及其正文，第三包仅允许供应商生成的首轮工具 ID 及其成对引用变化。

完整真实配对已按独立批准使用 **3/3 次请求**，上限 **0.03 美元**，三个槽位已封账。沿用 `mistral-vibe / deepseek-v4-1-flash-1017`，按每包 20,000 输入、2,048 输出 tokens、无缓存折扣预留 **0.0253728 美元**。夹具先运行 T23 本机前置，再沿用 Pi 路由凭据 helper 和本机代理逐包转发。第三包等待复核 5 分钟，前台 Core 总时限为 7 分钟，后台时限为 30 秒。收到 checkpoint 后，`node review.mjs inspect <run>` 一次读取原请求的三条来源及供应商摘要。确认 47、`fixture.ts:19`、仅限 Windows 且其他平台未核验后，用 `node review.mjs accept <run> <checkpoint-sha256>` 提交确认。语义不符用 `reject` 保留停点。拒绝、超时、响应不合规、发布失败或提前选入均停发，无重试。

逐包保存 P0/P1、稳定前缀和 payload 的字节数及哈希、assembly/attempt、供应商计量和 Host/relay 总耗时。另记两次前台请求的实际间隔，涵盖后台发布及语义核对。缓存、时延为该顺序和间隔下的观测，非流式 TTFT 为 `unsupported`。Relay 原费用字段按无缓存折扣计，后审计按实际用量另估计入缓存折扣的费用。缺缓存计量则该估值记 `unknown`。费率使用 2026-11-14 查阅的型号表。[Mistral 公开费率](https://docs.mistral.ai/models/deepseek-v4-flash-1017)

实发后从原始归档、SQLite、Host/上游报文与额度收据独立复算。三包配对为 `pair-pass`。后台先持久发布再启动第三包，第三包及工具结算后按序持久化旧 epoch 失效、新 window 和新 epoch，最后启动选入后的 CountingTransport。两个前台请求共用窗口序位 1，显式选入在序位 2 的本机计数包验证。[原件、时序和费用](t24-first-cli-acceptance.md#g7x-14-historian-已发布但未选入)

### X-14 任务结束释放 Skill

Windows `a39d703`。在隔离的合成项目中由夹具显式激活一个项目 Skill。三个前台 run 共用项目、会话、guidance session、AGENTS、目标、工具表、路由和任务输入。每包要求固定回复 `T24-X14-SKILL-OK`，工具调用为零。在第一包正常结束后，第二包用 `AgentRun.continue` 续接同一个 active intent。夹具随后归档合成 owner 完成指令，并用 `transitionIntent` 持久化 `completed`。第三包通过 `AgentRun.continue` 生成新任务，保留相同的请求题面。

正例前两包逐字节一致，复用同一 instruction snapshot、guidance epoch 和逻辑前缀。第三包只移除 P0 中的完整 Skill 正文和激活记录，AGENTS、P1、工具表和题面一致。三个 run 都开启各自的首个 window 和 AgentRun epoch，epoch 落盘序号均为 6，attempt 启动均为 9。Skill 释放的判定依据是第三包的 guidance epoch 从 1 变为 2，以及 P0 和连续报文前缀改变。AgentRun epoch 只记录各 run 启动的时序。收据审计复算了已发送的旧报文和 snapshot，SQLite 的 intent 版本 2／3／4 对应原 active、显式 completed 和新 active。[X-14 验收矩阵](../architecture/issues/12-build-evidence-experiment-matrix.md#x-14--provider-cache延迟与成本的真实边界) · [D6.3](../architecture/issues/13-select-target-v1-migration.md#full-skill-instructions-lifecycle)

六组预检共 **11 次本机转发、0 次外部请求**，逐包复算模拟上游独立保存的接收字节。正例报文为 7,449／7,449／5,732 字节，连续稳定前缀为 7,089／7,089／5,372 字节。第二包遇到 503、答复不符，或两包完成后没有显式结束任务，均不发第三包。提前移除 Skill 或改动 Skill block 的目标路径时，第二包在本地转发门禁被拦截。类型检查及 30 项相关测试通过。

原件目录为 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-skill-release-v2/`，`preflight.json` 的 SHA-256 为 `9e2f2f9b5a65e6fca771904a506b1fcc538fd48e46c9214e102875c764a0a9a3`。审批前在该目录执行 `node probe.mjs verify preflight.json`。模板校验规范 JSON 字节，逐项核对夹具生成的路径（含每个 guidance block 的目标）、文件版本和 task ID 后再归一化。预检保留原始报文、SQLite、归档、文件摘要和逐槽收据。

真实配对已使用独立批准的 **3/3 次请求**，上限 **0.03 美元**，三个槽位已封账。沿用 `mistral-vibe / deepseek-v4-1-flash-1017`，每包按 20,000 输入、2,048 输出 tokens 和无缓存折扣预算，三槽预留 **0.0253728 美元**。三包均与预检归一化模板一致。封账后在原件目录运行 `node audit.mjs real real-pair-eebe5fd3`，复算出站报文、归档完成指令、新任务、两个 guidance epoch、attempt 启动时序及额度槽位。缓存读取、输入输出 token、Host／转发耗时、发包间隔及两种费用估算见验收记录。[真实配对结果](t24-first-cli-acceptance.md#g7x-14-任务结束释放-skill)

### X-14 紧急失效与显式续办

Windows `a39d703`。合成项目使用现有的 `AgentRun`、`GuidanceSession` 和 `HttpModelTransport` 入口验证失效。首包携带旧 AGENTS，要求一次固定 `controlled.echo`。工具结果结算后，夹具先冻结旧窗口的下一包并持久记录 attempt，再在发送授权回调中只改 AGENTS 的一个合成标记。`maySend` 持久化 `cache-epoch-invalidated` 后拒绝旧包。该包随后以 `cancelled-before-send` 结算，本机 HTTP 和上游的新增发送均为零。

续办夹具归档合成 `/resume` 输入并直接调用 Core 恢复入口。SQLite 持久记录关联旧 run 和 `acceptDuplicateRisk=false`。新 run 使用原 intent、路由、namespace、目标和相同 P1，送达新版 AGENTS，并要求固定纯文本终答。出站门禁从独立 SQLite 连接核对旧失效事件和旧包结算，再核对新窗口、epoch 和 assembly。失效前保存首包的 Core assembly、attempt、结算和工具事件，失效后及续办后复算其原值。首包报文、两份响应和转发收据同样复算。两包有各自固定的输出任务，分别记录缓存读数和时延。[X-14 验收矩阵](../architecture/issues/12-build-evidence-experiment-matrix.md#x-14--provider-cache延迟与成本的真实边界) · [D5.5](../architecture/issues/13-select-target-v1-migration.md#decisions--promptcache-ownership-and-ordering)

六组预检共 **7 次本机转发、0 次外部请求**，模拟上游独立保存实际接收字节。正例两份 HTTP 报文为 5,727／5,687 字节，稳定前缀均为 5,377 字节，内容哈希随 AGENTS 改变。旧 run 的首包启动、冻结包启动、epoch 失效和冻结包取消依次为 SQLite 序号 9／17／18／20。续办 run 在序号 6 开启新 epoch，序号 9 启动。注入失效事件自身的 COMMIT 故障时，SQLite 保留首包和 `cancelled-before-send`，失效事件回滚，没有续办请求。续办包混入旧 AGENTS 时，第二包仅到达本机转发门禁，模拟上游只收到首包。首包 503、响应中断及错误工具答复均停在首包。35 项相关测试及类型检查通过。

本机原件目录为 `D:/GithubRepositories/Agent/euler-t15-g3-conflict/artifacts/t24-x14-emergency-v3/`，`preflight.json` 的 SHA-256 为 `6d189979534638e49448c87809e9549c5036150191db91b9d972605e24ca6b98`。审批前在该目录运行 `node probe.mjs verify preflight.json`。原件含规范 JSON 报文、冻结旧包、两边收据、归档和 SQLite 副本。只对已核对的合成路径及文件版本作模板归一化。

真实配对已使用独立批准的 **2/2 次请求**，上限 **0.02 美元**，两个槽位已封账。沿用 `mistral-vibe / deepseek-v4-1-flash-1017`，按每包 20,000 输入、2,048 输出 tokens 和无缓存折扣预算，预留 **0.0169152 美元**。两包与预检归一化模板一致。封账后在原件目录运行 `node audit.mjs real real-pair-d59626ba`，复算旧包取消、失效到续办顺序、原始报文和额度收据。缓存读取、Host 首字节时间、Host／转发总耗时和两种费用估算见验收记录。提前停止的审计分列已占槽、实际尝试发送、响应未知、未发阶段和已知用量小计。[真实配对结果](t24-first-cli-acceptance.md#g7x-14-紧急失效与显式续办)
