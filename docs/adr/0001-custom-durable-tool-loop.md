# ADR 0001：采用自研单步持久化工具循环（ResearchRuntimeService）

- **状态**：已采纳（Accepted，2026-12）
- **决策范围**：`server/modules/research-runtime/`、`server/modules/research-core/`、`server/modules/tool-actions/`、`server/modules/council/`

## 背景与核心约束

Squabble 面向个人与引导式团队的投资研究工作台。一次 API 研究运行不仅消费按量计费的外部大模型配额，还会读取用户的完整持仓与现金快照、带版本签名的私有资料库、受容器隔离的统计/回测任务，以及需显式授权的出站写操作（外部 MCP / Provider Action）。

在这一业务边界下，Agent 运行时必须同时满足以下不可妥协的工程约束：

1. **真实资金与配额边界**：模型请求与付费工具调用一旦发出即可能产生真实账单，超时、断网或进程重启绝不能触发静默自动重试。
2. **完整私有事实与零隐式外泄**：冻结持仓与现金（`Frozen owner context`）必须完整送达模型，禁止被框架内置的自动摘要截断，也禁止向第三方框架追踪服务（如 LangSmith）导出提示词、持仓或工具载荷。
3. **跨进程、跨天的人工审批（HITL）**：外部写操作可能需要数小时乃至跨天人工核对与参数微调，不能依赖内存态回调、长连接阻塞或重新跑一轮模型来修改参数。
4. **随时可撤销的数据主权**：研究运行期间若用户停用/删除资料源、收紧能力包授权或取消会话，后续步骤与最终报告发布必须立即阻断，迟到响应不得复活已取消或已结算的运行。

此前仓库在自研 `ResearchRuntimeService` 之外曾并行引入 `DeepAgentsDriver`（基于 `deepagents`、`langchain`、`@langchain/core`）。实际落地时，为满足上述安全与账本不变量，不得不把 Deep Agents 的 planning、委托子 Agent、文件系统工具、全局记忆、外部追踪与自动摘要全部关闭，并用同名的空中间件逐一替换，最终只剩与默认运行器完全等价的 6 步只读循环，却额外背负了庞大的第三方依赖树、独立加密检查点表（迁移 58）及前后端运行器切换噪音。

## 备选方案对比

| 评估维度 | 方案 A：Vercel AI SDK 多步自动循环 | 方案 B：LangGraph + Deep Agents 图框架 | 方案 C：自研单步持久化循环（当前方案） |
|---|---|---|---|
| **核心形态** | `generateText` 开启多步（`stepCountIs(N)`）并交由 SDK 自动执行工具与重试 | `createDeepAgent` 驱动状态图，外挂自定义加密 Checkpointer 与受限模型子类 | AI SDK 仅作单次无重试 HTTP 传输层（`ModelStepService`），`ResearchRuntimeService` 独占循环与持久化回执 |
| **付费请求至多一次语义** | 弱：SDK 默认含重试与流恢复逻辑，进程在多步中途崩溃时难以精确区分“未发出”与“已计费但响应丢失” | 中：需编写 `BaseChatModel` 包装类强行拦截每次图节点回调，任何框架升级引入的隐式分支都可能绕过外层账本 | **强**：每步固定对应唯一 `dispatchKey` 与单次 HTTP 请求；发送前落盘加密回执，响应缺失直接锁定 `provider_unknown` |
| **跨天写操作 HITL 与参数可编辑** | 弱：SDK 审批偏向会话内同步/短时交互，缺乏与连接修订、来源版本、过期时间绑定的独立持久化预览及免重跑编辑能力 | 弱：LangGraph `interrupt` 绑定框架内部通道状态序列化，外部直接编辑工具参数极易破坏图内部消息/检查点一致性 | **强**：写调用独立落入 `tool_actions` 表并释放运行租约，支持跨天审批、原地编辑参数推进 `revision` 而不重跑模型 |
| **预算预留与回执原子性** | 无内置跨表数据库事务钩子，模型发送与本地配额扣减存在时间窗 | 图状态保存与业务侧预算预留分属两套存储契约，需额外维护双写一致性与上限 512KB 的整段消息快照 | **强**：`beginStep` 在单一 PostgreSQL 事务内原子写入预算预留与 step 派发意图 |
| **依赖体积与攻击/故障面** | 极小（复用现有 `ai` 包），但控制反转导致边界不透明 | 重：引入 `deepagents`、`langchain`、`@langchain/core`、`@langchain/langgraph*` 整套传递依赖及内部中间件大小写耦合风险 | **极小且透明**：核心循环约 300 行 TypeScript，状态转换、并发上限与错误码全部显式可测 |

## 最终决策与取舍理由

**决策**：确立 `ResearchRuntimeService`（经由唯一入口 `ControlledRuntimeDriver`）作为 Squabble 服务端唯一的 API Agent 工具循环实现；保留 Vercel AI SDK 仅作为单步请求传输适配器（`AiSdkModelAdapter`）；彻底移除功能全关的 `DeepAgentsDriver`、关联检查点服务、前端运行器切换控件以及 `deepagents`、`langchain`、`@langchain/core` 依赖。

支撑该决策的四项关键机制如下：

### ① 付费请求至多一次：`sdkRetries: 0` 与 `provider_unknown` 账本语义

- 在 `AiSdkModelAdapter` 中硬编码 `maxRetries: 0` 与 `stopWhen: stepCountIs(1)`，并拒绝任何 `providerExecuted` 工具调用；运行策略（`RuntimeExecutionPolicy`）强制校验 `loopOwner: 'runtime'`、`maxModelRequestsPerStep: 1`、`sdkRetries: 0`。
- 模型调用前先持久化 `requestHash` 与加密请求载荷；一旦跨出进程网络边界但未能持久化响应（如网络中断、进程退出、60 秒租约到期且存在 `dispatched` 步骤），`RuntimeJournalService` 立即将运行标记为 `provider_unknown`。
- 状态查询、故障恢复或前端点击重试只会读取既有回执，**绝不自动重发未知请求**。当上游供应商无法核实结果而由用户显式关闭为 `settled_unknown` 时，原在途预算预留与潜在费用继续保留，仅允许通过幂等追加的用量修正记录更新账本，严防将未知状态当作零成本释放额度。

### ② 写操作跨天 HITL 挂起与 `payloadHash + revision` CAS

- 当模型返回 `effect: 'external_write'` 的工具调用时，运行器在派发前将其拦截并交由 `ToolActionsService.prepare` 生成加密持久化预览（包含精确 `accountId`、`target`、`args`、附件、来源版本、`catalogVersionId` 与 `connectionRevision`），随后运行转入 `waiting_approval` 并安全释放 worker 租约。
- 用户可在任意时间（含进程重启或跨天后）审阅预览：若直接编辑参数或目标账户，`ToolActionsService.edit` 在校验原 `(revision, payloadHash)` 后原地生成 `revision + 1` 与新 `payloadHash`，使旧审批自动失效，且**无需额外发起模型请求重新生成调用**。
- 用户确认（`confirm`）与恢复执行时的最终派发认领（`claimInTransaction`）均在行级锁（`FOR UPDATE`）下对 `revision`、`payloadHash`、`argumentsHash`、`catalogVersionId`、`connectionRevision` 及实时来源可见性做原子 CAS 复验，彻底杜绝审批后连接配置变更、资料被删或并发重复点击导致的越权执行。

### ③ 预算预留与 step journal 单事务原子性

- `RuntimeJournalService.beginStep` 将“owner 互斥锁获取 + 运行租约校验 + 严格递增 `stepIndex` 与无 in-flight 步骤校验 + `RuntimeDispatchService.reserve` 预算预留 + `agent_runtime_steps` 派发意图落库”收敛在同一个数据库事务中。
- 可用预算严格遵循 `总额度 - 已结算消耗 - 全部在途/未知预留`。任一环节失败即整事务回滚：既不会出现扣减了预算却丢失派发回执的孤儿账目，也不会在并发恢复时让两个 worker 为同一轮次发出双份付费请求。

### ④ 按工具副作用区分读自愈与写围栏

- **读错误结构化自愈与有界预算内收敛**：模型单步输出先完成工具存在性、字段级 Zod 参数合法性、调用 ID 唯一性及单步上限（每步最多 4 个工具、整轮最多 6 步 / 24 次调用）校验。参数错误、只读/计算工具超时或执行失败、以及用户显式拒绝写操作预览（`USER_REJECTED_ACTION`，与来源删除脱敏阻断区分）均编码为持久化 `AgentToolErrorResult` 回灌下一轮已记账步骤；历史轮次超大工具输出在 `beginStep` 计算 `requestHash` 前做确定性裁剪（保留冻结持仓/现金、最新轮次及引用 ID），最后一步启用 `toolChoice: 'none'` 强制收尾；最终业务报告结构解析失败在剩余步数与预算内至多允许 1 次显式记账修复，超限后停留在本地审计状态（支持基于同一已存响应的零成本 `reparse`）。
- **读写分级调度、状态机守卫与幂等回执复用**：`RuntimeJournalService` 全路径经 `assertRuntimeTransition` 强校验状态跃迁；混合工具批次经 `planToolBatch` 去重并严格“先完成全部只读/计算调用，再挂起外部写调用”。只读调用按全局最多 2 并发、单连接最多 1 并发执行，每条调用由 `RuntimeInvocationsService` 独立记录加密回执；若中途重启，已完成的只读回执（含已落盘的结构化失败结果）按精确参数哈希直接复用，外部写调用异常或未决调用转入 `provider_unknown` 立即停机，确保外部写围栏前的所有上下文事实确定且可重放。

## 已知代价与演进边界

1. **自维护状态机成本**：团队需持续维护 `ResearchRuntimeService`、`RuntimeJournalService` 与 `RuntimeInvocationsService` 的显式状态转换及崩溃恢复集成测试，无法直接复用社区框架开箱即用的多子图编排语法糖。鉴于生产循环核心代码量小、边界固定且已有完备的假传输层 + 临时 PostgreSQL16 故障注入套件，该维护成本远低于长期适配重型框架内部中间件变更的隐性税。
2. **历史数据库迁移与回退兼容**：为保证全量建库（`01_schema.sql`）与增量升级（`migration-runner.ts`）目录严格一致，历史迁移文件 `53_agent_tool_runtime.sql`、`58_deep_agent_driver.sql` 及对应 Drizzle 表定义（标记 `@deprecated`）按只读历史契约原样保留，严禁回改。历史库中若存在 `driver = 'deep_agents'` 或 `route = 'deep_agents'` 的行，`RuntimeJournalService.read` 与 `CouncilToolRuntimeService` 自动将其兼容视为 `'controlled'` 处理，而所有新建运行仅允许 `'controlled'`。
3. **未来演进边界**：若后续业务确实需要多智能体并行子任务分解，应优先在既有的 `teams` / `Council` workKey DAG 层编排独立可审计的成员运行（每个节点各自享有独立的 `ResearchRuntimeService` 账本与权限交集），而不是在单个黑盒模型循环内部嵌套不受控的子 Agent。任何未来拟引入的外部编排组件，均不得接管模型重试、配额预留、原始持仓裁剪或外部写操作直连执行。
