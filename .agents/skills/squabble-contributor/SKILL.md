---
name: squabble-contributor
description: Use when developing, debugging, testing, documenting, deploying or maintaining Lueyu/squabble, or resuming Squabble work in a new chat.
---

# Squabble 开发与维护

仓库中的 `.agents/skills/squabble-contributor/` 是维护正本；全局安装目录是可发现的副本。目标是从已核对的入口开始工作，按改动增量读取代码。此 skill 不授予合并、部署、付费研究或交易权限；沿用当前会话已有授权。

## 新聊天从这里开始

1. 使用当前项目目录或用户明确指定的仓库。需要定位项目时，读取私有 `~/.squabble/development-context.json` 中的路径提示；不要遍历整块磁盘或根据旧 PID 操作服务。
2. 从已安装 skill 或仓库正本运行 `node <skill目录>/scripts/inspect-workspace.cjs --repo <仓库根目录>`。它只读 Git 状态、知识版本、路径和迁移登记；不会安装依赖、迁移数据库或调用 AI。`--config <私有配置文件>` 仅补充位置提示。
3. 优先读取当前 checkout 的本 skill 和下面与任务有关的参考资料。`context-manifest.json` 记录核对基线、模块入口和相关图。版本差异、缺失基线和脏文件需要定向核对，不代表运行实例损坏。不要把旧文档当作当前代码的证明，也不要重新通读整个仓库。
4. 明确是当前简化体验还是保留的旧流程，再打开对应入口。当前 `/council` 通过 `SimpleCouncilPage` 进入频道；旧 `CouncilPage` 和 `multi-agent/` 分析仍存在。
5. 当前 `/` 为账户表现总览，`/holdings/accounts` 为多模拟仓列表（旧 `/paper` 链接按原意跳转），`/paper/:accountId/strategies` 管理该仓组合；比较和频道账户选择是只读操作，不替代显式应用。旧无账户接口保留歧义与托管账户保护。
6. 共享研究基础在 `server/modules/research-core/`，执行器选择在 `research-routing/`；策略界面在 `client/src/features/investment-strategies/`。不要把旧目录名当作功能归属；中文阅读顺序见 `docs/code-reading.zh-CN.md`。
7. V4 新入口为 `/daily`、`/research`、`/data`、`/memory`；策略问答在 `client/src/features/strategy-interview/` 和 `/strategies`。访谈采纳与执行授权分开；已保存预览只能通过只读 `GET /api/strategy-interviews/:id/review` 恢复，不得重新生成时丢失观察意图。导航返回/滚动逻辑在 `features/navigation/`，通知/MCP 复用面板在 `features/integrations/`。
8. `/research` 复用持久化研究会话的大框聊天与历史侧栏，不是能力超链接入口。报告历史逐条删除一个版本；研究任务删除不级联报告。迁移 `49_research_deletions.sql` 保留墓碑和请求回执，已运行或提供方状态未确定的任务先结算。删除来源不可再次同步、调用记忆、执行策略或发布新频道内容；已有成交和固定快照保留，删除已采纳版本只清空采纳指针。
9. V5 研究室侧栏同时拥有策略库；`/strategy` 在同页恢复多轮访谈，其他 slash skills 固定受信清单版本与 hash，聊天展示真实公开活动。`server/modules/data-library/` 拥有资料、订阅、金融查询与迁移50；`features/data-library/` 复用于数据中心和记忆资料来源。`/settings/data` 重定向到 `/data?tab=financial`。资料检索与后续研究复验 owner、精确版本和启停/删除状态；资料原文不是采纳结论，更不是持仓导入。详见 `docs/research-data-workspace.md`。
10. 迁移51增加浏览器采集与会话隔离。`data-library/browser/` 负责专用浏览器和固定公共IP的出口；`data-browser.service.ts` 负责人工登录确认、加密状态和断开；`read_browser_source` 工具仅接收已保存来源ID，经统一job/version路径返回渲染正文。浏览器登录不在同步租约内；最终提交复核lease token、job和revision。无浏览器或无法交互时明确不可用，不开放全局MCP、不把HTTP Basic当网页登录。安装浏览器及验证见 `docs/browser-source-collection.md`。
11. 迁移53–58增加持久化 API 工具运行、不可变数据集/私有产物、写入预览、出站工具连接与隔离计算（迁移58历史检查点表仅保留升级兼容，`DeepAgentsDriver` 已移除，架构取舍见 `docs/adr/0001-custom-durable-tool-loop.md`）。先读 `council-tool-runtime.service.ts` 的成员/证据绑定，再读 `research-runtime/`（唯一运行器 `ControlledRuntimeDriver` / `ResearchRuntimeService`）；模型单步适配仍在 `research-core/`。`/settings/tools` 是向外调用工具，`/settings/mcp` 保留入站受限接口。SDK 不拥有审批或重试；未知调用不自动重发，关闭未知不释放可能费用。计算读取完整固定版本数据，来源撤销与删除阻止迟到发布。部署配置、真实供应商未验收项见 `docs/agent-tooling.md`。
12. 迁移59–60增加能力包授权、active/candidate 目录和本地计算 provider 身份。标准套件提供 Docling、受限 AKTools、Chromium 及必备的每任务 Linux 容器沙箱；应用不持有 Docker socket，仅受信 broker 控制容器。`tool-capabilities/` 的准备事实、用户授权和版本独立，发现目录不等于启用，相同目录不清空权限。默认本地计算不要求 E2B、不自动转云；旧 E2B 回执按原 provider 清理。资料/浏览器/计算在派发与发布复核授权修订，撤销后重新启用不能复活旧任务。源码宿主经固定目的的回环中继访问内部服务，引擎仍禁网；MCP 响应取消必须正确收敛传输流。源码配套服务及固定镜像发行说明见 `deploy/README.bundle.md`；旧桌面安装包不代表新套件已支持，macOS/arm64 验收单独记录。

所有反引号内的仓库路径都相对于选定仓库；参考文件之间的链接相对于 skill。

| 当前任务 | 按需读取 |
|---|---|
| 找页面、API、业务模块、数据归属 | [仓库地图](references/repository-map.md) |
| 日报、报告历史、策略导入/确认、模拟盘、频道 | [研究与执行契约](references/research-and-execution.md) |
| 开发启动、隔离测试、CI、UI 验收 | [开发与测试](references/development-and-tests.md) |
| 更新正在使用的实例、Docker、备份或回退 | [部署与恢复](references/deployment-and-recovery.md) |
| 排错、文档过期、每次改动的知识维护 | [维护指南](references/maintenance.md) |

## 开发与交付约定

- 在已有隔离工作区或从当前 main 建立的分支工作，保留用户已有改动。当前阶段仅开发 Web；使用 `npm run build:web`。Desktop 保留作手动恢复，不默认要求安装包测试。
- 先明确用户能观察到的行为和受影响契约，再实现和验证。行为修改同步中英文文案；假数据与临时测试数据库用于验证。缺少数据库前置条件导致的 skip 不算集成测试通过。
- 当前日报先独立封存判断，再反向核查。报告可读、历史可查；报告策略导入不重复抽取或自动激活。策略确认采用持久化内容的预览哈希，并在最终事务中复核修订和来源。自动交易的对象是模拟盘。
- 每次改动检查 `docs/architecture.md` 的五张图及 skill 中受影响的介绍、入口、测试和运行手册。结构或数据流变化必须同步修改；结构未变则记录核对结论，不能只改日期掩盖未核对内容。详见维护指南。
- 运行适合改动的检查及 `npm run test:context`、`npm run check:context`。机械校验检查路径和元数据，不能替代对图和文字的语义核对。
- 新模块遵守现有静态依赖检查；涉及模块归属时运行 `npm run test:architecture`。注释说明职责、状态转换和副作用边界；使用常规多行格式，不压缩代码来减少行数。
- 通过 PR 进入 main。必需检查为 **Lint & typecheck**、**Agent tests**、**Docker image build**；处理评审意见，不绕过保护。当前 `CONTRIBUTING.md`、CI 和仓库分支规则是合并要求的依据。
- 合并后同步全局副本：先运行 `node <skill目录>/scripts/sync-skill.cjs --repo <仓库>` 查看计划，再在已获安装/更新授权的范围内加 `--apply`。保留安装版本信息；不要手动维护第二份知识。

完成交付时说明行为/文档改动、验证结果、架构与知识更新、PR 和安装版本，以及实际剩余限制。只有用户要求部署应用时才走实例切换流程。

## 独立股友与引导式自动团队（当前入口）

首次引导从实仓持仓导入、设置连接到建立团队模拟盘。设置中的本地 Agent 以可执行状态为准，命名模型 API 以当前配置的测试回执为准。迁移70持久化测试结果，改变模型、地址或密钥需重测。`/teams?guided=1`优先续接已有请求或团队，首次创建复用统一组织起点及持仓快照核对。团队配员复用`/friends`中的股友，空目录可先添加一位。组织发布、账户关联和启动仍使用各自确认接口。`agent-roster`拥有稳定身份、不可变能力版本与personal/team/conversation分域记忆；连接、岗位和模拟账户头像不是股友身份。复用同一股友不复制其他团队记忆，显式分享保留原始来源权限。模板只声明只读工具上限，不能授予运行权限。`council.roster.ts`、`agent-roster-context.ts`与`council-execution-proof.ts`在派发、工具读取、结果验收和最终发布复验固定/当前权限；归档阻止新派发，已派发结果只有精确服务端receipt证明才能结算，暂停和来源撤销仍阻止发布。

`/`投资总览与`/holdings?accountId=real|id`持仓为独立一级入口，`/holdings/accounts`集中浏览和管理模拟账户。迁移66为稳定股友profile增加动物头像，`shared/animal-avatar.ts`定义ID；名字/简介/头像更新不创建能力版本，新会话与委托固定当时身份，历史快照保留回退。`AgentEditorDialog.tsx`保存实际工作指令与偏好，`shared/agent-working-instructions.ts`供个人及团队执行共用；英文推荐创建保存英文模板。`features/teams/guided-team-storage.ts`按owner分区保留标签页表单与进度，旧无owner缓存须逐项API验权；未知操作沿原始key与确切payload恢复，不能结束后另建。正式整改设计、计划及验收分别见`docs/ui-regression-repair-design.zh-CN.md`、`docs/ui-regression-repair-plan.md`与`docs/ui-regression-repair-validation.md`。

`team-runs`保存明确确认的运行协议与不可变修订，按已验证交易日产生有限cycle/commission。系统actor只能采纳本cycle确切已验收报告并导入`execution-strategy`，最终账户应用事务复验协议、版本、binding、来源和权限。授权涵盖替换模拟组合；用户草稿保留。暂停取消全部自动模拟交易（含保护单），不伪称外部未知任务已取消。旧岗位仍可手动委托，关联/转换为股友并发布后才可自动运行。引导创建保留原请求与断点，未知结果不换key重建。

`a2a-agents`支持真实A2A1.0 JSON-RPC的SendMessage/GetTask/CancelTask，原始结果和凭据加密保存，先持久化send意图再出站；未知派发不自动重发。能力卡声明不等于结构化交付已验证，遥测中的模型/工具/费用未知不能推断。公网固定DNS/禁止重定向/同源鉴权；本地地址需要用户trust及`A2A_LOCAL_SERVICES_JSON`精确登记能力卡与RPC地址。迁移62–65分别覆盖名册、运行协议、A2A与遥测维度，66覆盖动物身份及幂等回填。RL/RSI训练尚未实现。入口、测试与实际限制见`docs/independent-agents.md`、`docs/independent-agents.zh-CN.md`和`docs/independent-agents-validation.md`。

固定模板创建按 specialty 固定当前 owner 的内置股友及能力版本。名册的 `origin: builtin` 标记控制原型编辑和归档，旧自建股友及历史版本保留。个人可用连接通过 `effectiveExecutor` 投影，已确定的连接随新会话冻结。团队通过岗位的 `executor`、`participation` 和可选 `workingInstructions` 保存单岗设置，发布后进入既有委托与 Council 快照；股友版本、团队来源权限及记忆分域继续各自复核。

## Agent 运行分析

自动团队启动排查先看 `TeamRunPanel.tsx` 的运行状态与可执行前置步骤，再看成员是否固定股友版本、团队是否发布及模拟账户是否关联。新建固定模板时自动绑定对应的内置股友，并在首次发布前使用已连接且支持团队研究的本地 Agent 或通过测试的模型 API。空白组织与旧团队仍可在运行概览补配员。岗位配置保存到当前团队草稿，发布后供该团队使用。运行规则先取得服务端预览再确认。协议可固定 `initialRun: immediate`，首轮沿原持久周期运行；旧协议缺省保持定时，暂停/恢复或重启不重复首轮。后续收盘后研究和模拟策略调度保持分离，已应用策略不代表已成交。每个新团队准备独立模拟账户；研究金额、每日/每月调用预算默认null不设上限，可设置日金额上限，单轮调用仍有限。迁移68允许费用预留NULL表示未限定，后来有限预算不能把此前未知费用当零。实际启用沿用用户明确确认的账户和协议，测试使用隔离数据与假提供方。

`/telemetry` 提供总览、成员比较、运行列表、Trace 与反馈/质量视图；`shared/telemetry.interface.ts` 定义未知值与统计口径。`server/modules/telemetry/` 读取所属用户来源并尊重删除墓碑，迁移52持久化观测元数据和反馈。模型/本地助手/工具的采集不改变执行结果。Langfuse 默认不启用，只有显式配置后导出元数据；不得将提示词、回答、持仓或密钥写入导出。详见 `docs/agent-telemetry.md`；使用临时 `TELEMETRY_TEST_DATABASE_URL` 运行 `npm run test:telemetry`，浏览界面不能触发研究。

本地 Agent 诊断通过 `shared/telemetry-diagnostics.interface.ts` 分别表达进程证据、公开活动、结果验收和发布状态；认证快照读取持续复验 owner 与来源可见性。`server/local-agents/` 和 Companion 只传固定安全元数据，runtime handoff 不代表 CLI 已启动。静默、缺失或截断的历史不能推断成失败或完整链路，诊断页不能隐式恢复或重新派发任务。

## 团队模拟盘

总览对齐与盘中估值见`docs/overview-chart-polish.md`：`PortfolioValuationScheduler`独立按交易时段采集实盘和非归档模拟盘的新增估值观测，暂停仍可估值、总开关false停止；迁移67保存盘中paper事实、claim和真实报价provenance，不改变交易/研究节奏。日/周保留观测、月按小时、更长按日；未知点与财务continuity边界不能被聚合隐藏。`PortfolioIntradayReferenceService`仅读owned quote facts，按当前数量画含明确来源的部分持仓参考，不以knownValueUsd冒充净值。日内FX只用前日已知日期；US采集专用Tencent源验证season/分钟证据/纽约时区，不用抓取时刻代替行情时间。截图红框和existing logo由宽度/卡片subgrid修复；虚线连接层不生成数据点或收益。

列表卡片和详情常用入口的“移除团队”复用归档预览/确认，固定`pause_all`并明确保留账户、成交、报告及版本，可在已归档查看。`team-version.service.ts`在同一事务复核运行协议快照、暂停协议并记修订、取消未派发周期；`team-run.service.ts`对旧暂停/对账复核当前绑定，不能影响接手团队。高级归档显式保留已确认规则的兼容入口保留，但团队自动研究协议也停止。比例调整集中在`client/src/workspace-density.css`，研究室由`Layout.tsx`的专用pane填充剩余高度。验证与截图见`docs/compact-ui-team-removal.md`。

`/teams` 新建使用统一组织选择器，提供11种模板。每次核对实仓持仓快照和可编辑的人民币、美元、港币各10,000虚拟现金，再创建独立模拟盘；不复制实仓现金，不修改实仓账本。预览过期或实仓变化时保留已建团队和回执，重新核对起点；未知响应沿原key恢复。`/teams/:id?panel=organization`共享目录、画布和响应式属性编辑，显式`view=canvas|list`保留视图选择。指派股友只改草稿；创建编排使用已核对起点创建账户及发布/关联，空白组织也发布真实的初始空结构并关联账户，配员后重新发布才能启动。结构预览不发起研究。统一资产页使用 `/holdings?accountId=real|id`。保留的模板快速开始编排位于 `client/src/features/teams/team-quick-start.ts` 与 `use-team-quick-start.ts`，保留旧请求的逐步幂等与断点恢复，不调用模型。`team-work-blueprint.ts`将岗位、依赖与复核编译为既有Council任务；结构预览只读，正式委托仍冻结版本与授权。界面修复与验收见`docs/team-organization-redesign/ui-repair-plan.zh-CN.md`。迁移61新增组织/布局独立修订、不可变团队版本、唯一有效绑定、预览/幂等回执、有限手动委托、来源授权与精确决定关联；已有Council执行workKey DAG，不另建模型引擎。团队私有召回、工具、最终发布与记忆写入沿可信team context检查，历史普通入口不能省scope绕过。采纳不应用策略，teamDecisionRefs随原组合preview/apply及signal/order/trade传递。测试、启用开关及真实剩余限制见 `docs/team-workspace.md` 与 `docs/team-workspace-validation.md`。

岗位来源权限与本次work/复核/依赖输入取交集，不能把团队所有grant并给每人；共享记忆和工具上下文同样受接收范围约束。Team报告的用户派生版不继承原采纳，message策略必须绑定已接受的确切工作尝试。用户后续论点复核与原Agent迟到发布分开：前者保留历史归属并复验当前来源，不能因原期限结束阻止驳回/到期/排除；后者仍严格按冻结期限与授权验收。


## Research streaming (Wave 2 B1/B7)

Research conversations and background task activity expose an authenticated, read-only SSE replay at `GET /api/research-conversations/:id/events`. The journal `council_stream_events` belongs to migration 69. `Last-Event-ID` never authorizes dispatch; ordinary POST/run receipts retain execution authority. Structured model output exposes only allowlisted public text previews, with owner/source/revision fences and conservative unknown settlement on interrupted streams. See [streaming contract](../../../docs/wave2-streaming.md) for transport entrypoints, bounded writes, cancellation, durable timing correlation and isolated fixture tests.


The normal team commission history view also subscribes to its owned research session. The local browser smoke at `scripts/ui-probe/research-streaming-browser.cjs` runs the compiled `/research` and team history entries against authenticated fictional SSE, checking split UTF-8, painted first text, cursor replay, canonical completion and zero extra dispatch. Build with `npm run build:client` first; no database or upstream provider is used.
## 第2波模型预算与费用

`server/modules/llm-budget/model-registry.ts` 导出 `resolveModelCapabilities(model)`；已知OpenAI使用离线 `js-tiktoken`，其他模型明确为 heuristic。窗口预算从实际连接/档位和用户设置共同推导。精确SKU/日期别名才有默认价格，派发时还需匹配官方HTTPS端点；私有网关无覆盖费率则费用未知。账本保存预留费率、缓存/推理token及USD成本，不能用当前设置重算历史。运行时加密回执贯通结算；团队金额检查包含本次新预留，旧NULL费率记录阻止有限金额派发。孤儿对账只能在终态、租约结束、没有进行中派发和已存响应时收敛，保留未知费用上限。显式 `promptCaching` 仅是兼容网关缓存提示，不代表支持原生Anthropic协议。迁移69在旧72之后执行，空台账旧库只adopt旧基线，新DDL与登记同事务。详见 `docs/agent-tooling.md` 的 Wave2 章节。新测试 `llm-budget/*.spec.ts` 已进入 `test:server`；使用隔离 `BUDGET_TEST_DATABASE_URL`，迁移检查使用 `MIGRATION_TEST_DATABASE_URL`。

新模型单步请求固定 `prefixPackingVersion: static-first@1`；无版本旧回执按原 frozen-first 顺序恢复，不能补写新Prompt或前缀版本破坏requestHash。Discussion预算包括JSON协议和公开claims，并按计划调用数为输出保留任务额度。预算集成测试自行建立临时schema，不依赖public预灌库。
