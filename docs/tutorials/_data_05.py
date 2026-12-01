"""第 5 讲：G5 四条核心链路（模型工具循环 / Council 执行器 / 预算预留 / 运行日志租约）。"""

SVG = """
<svg viewBox="0 0 900 400" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="四条核心链路如何互相咬合">
  <defs>
    <marker id="a5" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto">
      <path d="M0,0 L10,4 L0,8 z" fill="#1d4ed8"/>
    </marker>
    <marker id="a5r" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto">
      <path d="M0,0 L10,4 L0,8 z" fill="#be123c"/>
    </marker>
  </defs>

  <rect x="18" y="26" width="250" height="120" rx="12" fill="#eef4ff" stroke="#1d4ed8" stroke-width="2"/>
  <text x="143" y="50" text-anchor="middle" font-size="13" font-weight="700" fill="#17253a">① 受控模型/工具循环</text>
  <text x="143" y="68" text-anchor="middle" font-size="10.5" fill="#55667d">research-runtime.service.ts</text>
  <text x="34" y="88" font-size="10.5" fill="#334155">claim 租约 → guard 预算 → beginStep</text>
  <text x="34" y="104" font-size="10.5" fill="#334155">→ 模型调用 → receive 落库</text>
  <text x="34" y="120" font-size="10.5" fill="#334155">→ 读工具（每连接 ≤2）→ 写工具 park</text>
  <text x="34" y="138" font-size="10" fill="#0f6251">假设：进程随时可能死，每步先落库</text>

  <rect x="300" y="26" width="250" height="120" rx="12" fill="#fff8eb" stroke="#b45309" stroke-width="2"/>
  <text x="425" y="50" text-anchor="middle" font-size="13" font-weight="700" fill="#92400e">② Council 任务执行器</text>
  <text x="425" y="68" text-anchor="middle" font-size="10.5" fill="#55667d">council.workflow-executor.ts</text>
  <text x="316" y="88" font-size="10.5" fill="#334155">validateReferences → 组 teamContext</text>
  <text x="316" y="104" font-size="10.5" fill="#334155">→ roster 围栏 → 每次工具调用再校验</text>
  <text x="316" y="120" font-size="10.5" fill="#334155">→ 工具名由 task.key 固定，非模型自选</text>
  <text x="316" y="138" font-size="10" fill="#92400e">这是「多 Agent 团队」真假的判定处</text>

  <rect x="582" y="26" width="300" height="120" rx="12" fill="#e8f6f2" stroke="#0f6251" stroke-width="2"/>
  <text x="732" y="50" text-anchor="middle" font-size="13" font-weight="700" fill="#0f6251">③ 预算预留</text>
  <text x="732" y="68" text-anchor="middle" font-size="10.5" fill="#55667d">llm-budget.service.ts</text>
  <text x="598" y="88" font-size="10.5" fill="#334155">advisory xact lock(userId) → dispatchKey 重放</text>
  <text x="598" y="104" font-size="10.5" fill="#334155">→ reservedTokens = 输入 + maxOutput</text>
  <text x="598" y="120" font-size="10.5" fill="#334155">→ 插 reserved 行 → COMMIT → 才发请求</text>
  <text x="598" y="138" font-size="10" fill="#0f6251">事后用事实 settle，不用估算修正</text>

  <rect x="300" y="196" width="300" height="120" rx="12" fill="#f5f3ff" stroke="#6d28d9" stroke-width="2"/>
  <text x="450" y="220" text-anchor="middle" font-size="13" font-weight="700" fill="#3b0764">④ 运行日志与租约</text>
  <text x="450" y="238" text-anchor="middle" font-size="10.5" fill="#55667d">runtime-journal.service.ts</text>
  <text x="316" y="258" font-size="10.5" fill="#334155">lease 60s，每 20s 续一次</text>
  <text x="316" y="274" font-size="10.5" fill="#334155">活租约存在 → claim 返回 null（不抛错）</text>
  <text x="316" y="290" font-size="10.5" fill="#334155">有在途 dispatch → 标 provider_unknown</text>
  <text x="316" y="308" font-size="10" fill="#3b0764">死掉的 worker 让 run 可续，而不是卡死</text>

  <rect x="18" y="196" width="250" height="120" rx="12" fill="#fff1f2" stroke="#be123c" stroke-width="2"/>
  <text x="143" y="220" text-anchor="middle" font-size="13" font-weight="700" fill="#881337">共同的三个前提</text>
  <text x="34" y="242" font-size="10.5" fill="#881337">1. 进程会在任意指令处死掉</text>
  <text x="34" y="260" font-size="10.5" fill="#881337">2. 同一次调用可能被重放</text>
  <text x="34" y="278" font-size="10.5" fill="#881337">3. 计费必须先于副作用</text>
  <text x="34" y="300" font-size="10" fill="#881337">所以四者都是「先落库，再做」</text>

  <rect x="630" y="196" width="252" height="120" rx="12" fill="#f8fafc" stroke="#475569" stroke-width="2"/>
  <text x="756" y="220" text-anchor="middle" font-size="13" font-weight="700" fill="#1e293b">崩溃点决定行为</text>
  <text x="646" y="242" font-size="10.5" fill="#334155">预留在发请求前 COMMIT</text>
  <text x="646" y="258" font-size="10.5" fill="#334155">→ 死了也不会白送一次调用</text>
  <text x="646" y="274" font-size="10.5" fill="#334155">step 与 reservation 同事务</text>
  <text x="646" y="290" font-size="10.5" fill="#334155">→ 不会出现「有账无步」或「有步无账」</text>

  <line x1="271" y1="86" x2="297" y2="86" stroke="#1d4ed8" stroke-width="2" marker-end="url(#a5)"/>
  <line x1="553" y1="86" x2="579" y2="86" stroke="#1d4ed8" stroke-width="2" marker-end="url(#a5)"/>
  <line x1="450" y1="149" x2="450" y2="193" stroke="#6d28d9" stroke-width="2" marker-end="url(#a5)"/>
  <line x1="271" y1="256" x2="297" y2="256" stroke="#be123c" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#a5r)"/>
  <line x1="603" y1="256" x2="627" y2="256" stroke="#be123c" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#a5r)"/>
  <line x1="143" y1="149" x2="143" y2="193" stroke="#1d4ed8" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#a5)"/>
</svg>
"""

SPEC = {
    "id": "05-core-flows",
    "group": "第 0 波 · 地基与止血",
    "priority": "P0",
    "title": "四条核心链路：这个产品到底是怎么跑起来的",
    "meta_note": "KNOWN_ISSUES G5 · docs/core-flows-study.md",
    "one_line_soul": "这四条链路共享同一个设计前提——**进程会在任意一条指令处死掉，同一次调用可能被重放**；所有「先落库、再做副作用」的结构都是这个前提的产物。",
    "reassurance": (
        "这一讲是整套教程的**总纲**。前四讲都是局部修补，这一讲是「整个系统怎么跑」。"
        "面试里最容易被追问的也正是这里：不是「你做了什么功能」，而是「一次模型调用从进来到落库，中间有几步、每步挂了会怎样」。"
        "听懂这四条链路，你就能在白板上画出整个系统，并且每一笔都指得出代码行。"
    ),
    "map_position": (
        "四条链路分布在三个模块：`research-runtime`（循环 + 日志）、`council`（任务执行器）、`llm-budget`（计费）。"
        "它们的调用关系是：Council 执行器为每个成员任务调用一次运行时循环，循环在每一步里通过 `DispatchPorts` 向预算服务预留、"
        "向模型服务请求、向工具执行器发调用，全程把状态写进运行日志。"
        "前四讲修的正是这条链上的四个薄弱点。"
    ),
    "svg_diagram": SVG,
    "diagram_caption": "图 5-1　四条链路的位置与咬合关系；红色虚线是它们共享的三个前提。",
    "jargon_dict": [
        ("lease（租约）", "人话就是：一份「这段时间这个 run 归我处理」的临时凭证，过期就作废，别人可以接手。"),
        ("frozen input（冻结输入）", "人话就是：用户点下发送那一刻的提示词快照，之后即使持仓变了也不许偷偷换题。"),
        ("dispatchKey", "人话就是：一次模型调用的唯一业务键，同一个键重复预留会返回同一笔，而不是记两次账。"),
        ("settle（结算）", "人话就是：请求回来后，用真实的 token 用量把之前的预估金额改正过来。"),
        ("provider_unknown", "人话就是：请求可能已经发出去了、但结果没人知道——这时候绝不能重发。"),
        ("advisory lock", "人话就是：Postgres 的一种「约定式」锁，不需要锁某一行数据，只锁一个名字。"),
        ("park（挂起）", "人话就是：遇到需要人批准的操作，先把状态存下来等人点同意，而不是硬着头皮执行。"),
    ],
    "core_triple": {
        "metaphor": (
            "把整个系统想成**一家必须停电也能对账的银行**。柜员（模型调用）随时可能晕倒，"
            "客户可能重复递同一张单子（重放），而钱一旦出去就收不回来（副作用）。"
            "所以规矩是：**先记账再付钱，每一步都留底，晕倒了换个人接着办但绝不重复付**。"
            "①循环是柜员的作业流程，②执行器是给每个窗口派活的主管，③预算是出纳，④日志是那本谁都得签字的流水账。"
            "四者不是四个功能，是同一套纪律的四个面。"
        ),
        "story": [
            "**链路一，受控循环**（`research-runtime.service.ts`）。它拥有所有模型调用和工具调用，"
            "运行时里没有第二个地方能发请求。开跑第一件事是 `claim` 拿租约（`:365`），"
            "拿到之前不碰任何有副作用的东西——两个浏览器窗口问同一句话，不会各扣一次钱。"
            "然后每次 `execute` 都重算冻结输入哈希（`:339-340`），对不上就抛 `RUNTIME_FROZEN_INPUT_CHANGED`，"
            "否则重试的 run 会悄悄回答另一个问题，却复用原来的 run id 和收据。",
            "循环里的关键设计是 `beginStep` 接受一个 `beforeDispatch` 回调（`runtime-journal.service.ts:336`），"
            "循环传进去的是预算的 `reserve`。**步记录和预算预留必须在同一个事务里提交**："
            "只有步没预留，崩溃后恢复就能白嫖一次调用；只有预留没步，用户被扣了钱但日志里查不到这笔。"
            "已经存在的步不会重发（`:398-399`），而是解密保存的响应——这是重放安全的基础。",
            "**链路二，Council 执行器**（`council.workflow-executor.ts`）。一次 `execute` 只跑一个成员的一个任务。"
            "它是「多 Agent 团队」这个说法真假的判定处，所以问题清单里刻意写了比宣传更弱的部分："
            "跑完工具后会**重新读会话并校验 revision + status**（`:437-451`），不匹配就抛 `LOCAL_PAUSED`——"
            "因为工具执行期间用户可能已经暂停或改了目标，继续跑等于拿旧前提做新决策。"
            "每次工具调用前还要过一次 roster 围栏（`:378`），而且**工具名由 `task.key` 固定**（`:416-431`），"
            "不是模型自由挑选。这一点必须诚实说：API 执行路径目前不让模型选工具，KNOWN_ISSUES A1 在跟踪这个缺口。",
            "**链路三，预算预留**（`llm-budget.service.ts`）。它是唯一可以给用户记账的地方，只有一条铁律："
            "**预留必须先于传输，金额事后由事实而非估算修正**。"
            "它用 `pg_advisory_xact_lock('llm-budget:'+userId)`（`:82-87`）而不是行锁——"
            "因为预算限额是按 owner 算的，而行锁要锁的那一行可能还不存在；"
            "同一个 `dispatchKey` 重复预留会返回原记录（`:211-234`），哈希或模型不一致则抛 `LLM_DISPATCH_CONFLICT`（`:226`）。"
            "预留金额是 `输入 token + maxOutput`（`:254-260`），按最坏情况占额度；"
            "如果 `beforeDispatch` 抛错，预留行会被删掉（`:330-341`），不留下幽灵账单。",
            "**链路四，运行日志与租约**（`runtime-journal.service.ts`）。租约只有 60 秒（`:269`），每 20 秒续一次（`research-runtime.service.ts:372-379`）——"
            "租约太长，崩掉的 run 会被锁住好几分钟；租约短加三个续约窗口，既容忍抖动又能快速回收。"
            "`claim` 遇到活租约返回 `null` 而不是抛错（`:247-254`）：从用户视角看，「这个 run 归别的 worker」不是错误，只是还没轮到。"
            "更关键的是 `claim` 会在发租约前检查 `hasPending`（`:255-263`）——"
            "如果上一次租约过期时还有在途的 dispatch，说明请求可能已经发出去了但结果未知，"
            "这时把 run 交给新 worker 就等于**把同一个请求发第二遍**，所以它把状态标成 `provider_unknown` 并拒绝交出。",
        ],
        "eng_summary": (
            "记住这句话：**幂等不是加个唯一索引就完事，而是「每一步的持久化顺序」设计出来的**。"
            "先记账再付钱、步与账同事务、租约短而可续、在途未知绝不重发——这四条纪律撑起了整个系统的可恢复性。"
        ),
    },
    "slow_dives": [
        {
            "title": "为什么「步记录」和「预算预留」必须同一个事务？分开会怎样？",
            "spoken_walkthrough": [
                "这是四条链路里最值得反复讲的一处耦合。看 `beginStep` 的签名：它接受一个 `beforeDispatch` 回调，"
                "并且在**插入 step 行的同一个事务里**调用它（`runtime-journal.service.ts:336`）；"
                "循环传进去的正是 `this.ports.dispatch.reserve`（`research-runtime.service.ts:405-413`）。",
                "先想「只有 step、没有 reservation」：崩溃恢复时看到这一步存在，就认为已经处理过，"
                "于是跳过预留直接发请求——**这次调用完全免费**。预算限额形同虚设，而且日志上看不出异常。",
                "再想「只有 reservation、没有 step」：用户被扣了额度，但日志里没有这一步，"
                "恢复时循环不知道发生过什么，会重新开始；用户看到的是「钱花了，答案没出来，而且没有记录」。",
                "所以两者必须在同一个原子边界内。这也解释了为什么预算服务的 API 要接受一个 `tx` 参数而不是自己开事务——"
                "**事务边界必须由调用方的业务不变量决定，而不是由被调用方决定**。",
            ],
            "golden_quote": (
                "「step 行和预算预留必须同事务提交：只有步没账会白送一次调用，只有账没步会让用户花了钱却查不到记录；"
                "事务边界由业务不变量决定。」"
            ),
        },
        {
            "title": "租约过期时为什么不能直接把 run 交给下一个 worker？",
            "spoken_walkthrough": [
                "直觉上租约过期就意味着「上一个 worker 死了」，交给别人接着干很合理。但这里有个致命的前提问题："
                "**它真的死了吗？还是只是慢？** 如果它没死，只是网络卡了 70 秒，那它手上的请求可能已经发到模型那边了。",
                "所以 `claim` 在发租约之前会检查 `hasPending`（`runtime-journal.service.ts:255-263`）："
                "如果还有未完成的 dispatch 或 invocation，就把状态标成 `provider_unknown` 并返回 `null`。"
                "这是一个**明确的「我不知道」状态**，而不是猜测。",
                "为什么不能猜？因为模型调用不是幂等的：同一个请求发两次，你被收两次钱，而且两次回答可能不同，"
                "日志里会出现两条互相矛盾的事实。对金融研究场景来说，"
                "「同一个问题拿到两个不同答案，且不知道哪个进了报告」是不可接受的。",
                "代价是这类 run 需要人工或上层逻辑介入（对账、查 provider 账单、决定是否重发）。"
                "这是**用可恢复性换正确性**——宁可卡住等人看，不要自动重试把账搞乱。",
            ],
            "golden_quote": (
                "「租约过期不等于 worker 已死；有在途 dispatch 时必须标 `provider_unknown` 并拒绝交出，"
                "因为模型调用不幂等，重发的代价是双倍计费和互相矛盾的答案。」"
            ),
        },
        {
            "title": "Council 执行器跑完工具后为什么还要重读会话？",
            "spoken_walkthrough": [
                "`council.workflow-executor.ts:437-451` 会重新 select 会话，并断言 revision 和 status 与本次 attempt 记录的一致，"
                "不一致就抛 `LOCAL_PAUSED`。这在同步思维里是多余的一次查询——工具刚跑完，会话能变到哪去？",
                "能变。工具执行是**耗时且外部依赖**的一步，可能几十秒。这段时间里用户完全可能点了暂停、改了团队目标、"
                "或者另一个 worker 已经推进了这一轮。如果执行器继续用旧前提往下走，"
                "产出的结论会挂在一个已经不存在的上下文上。",
                "这背后是一个通用模式：**长事务里任何一次 I/O 之后，都要重新确认前提是否还成立**。"
                "这不是防御性编程的洁癖，而是把「状态可能被并发修改」当成常态。",
                "同样的思路出现在每次工具调用前的 roster 围栏（`:378`）——不是启动时校验一次就够，"
                "而是**每次有副作用的动作前都校验**，因为授权和成员关系也可能在这期间被改。",
            ],
            "golden_quote": (
                "「长事务里每次外部 I/O 之后都要重新确认前提：跑完工具要重读会话 revision，"
                "每次工具调用前要重过 roster 围栏——前提是会变的，不是启动时校验一次就够。」"
            ),
        },
    ],
    "tiny_code": {
        "real_files": [
            "server/modules/research-runtime/research-runtime.service.ts",
            "server/modules/research-runtime/runtime-journal.service.ts",
            "server/modules/council/council.workflow-executor.ts",
            "server/modules/llm-budget/llm-budget.service.ts",
        ],
        "intro": (
            "下面这段是循环主体的骨架。注意三件事：租约在最前、步与预算同事务、已存在的步不重发。"
        ),
        "snippet": """// ① 先拿租约，拿不到就原样返回当前状态
const claimed = await this.journal.claim(owner, runId);
if (!claimed) return this.journal.read(owner, runId);

// ② 心跳续约，长任务期间租约不会过期
const heartbeat = setInterval(() => void this.journal.renew(owner, runId, leaseToken), 20_000);
try {
  for (let step = 0; step < limits.maxSteps; step += 1) {
    await this.guard(scope, 'model');
    // ③ 步记录与预算预留同事务提交
    const begun = await this.journal.beginStep(owner, runId, leaseToken, request, this.ports.dispatch.reserve);
    const result = begun.existing
      ? await this.decryptSaved(begun.existing)          // ④ 已存在则不重发
      : await this.model.generate(request, abortSignal);
    await this.journal.receive(owner, runId, begun.stepId, result);
    await this.ports.dispatch.settle(owner, begun.budgetId, result.usage);
    // ⑤ 读工具并发执行，写工具挂起等人批准
    const parked = await this.parkExternalWrites(result.calls);
    if (parked) return { status: 'waiting_approval' };
  }
  return this.journal.fail(owner, runId, 'RUNTIME_STEP_LIMIT');
} finally {
  clearInterval(heartbeat);
  await this.journal.release(owner, runId, leaseToken);
}""",
        "line_by_line": [
            ("journal.claim(owner, runId)", "第一步就拿租约：跨进程互斥必须先于任何有副作用的调用。返回 null 表示别人持有，原样返回状态而不是报错。"),
            ("setInterval(..., 20_000) + leaseUntil = now + 60_000", "60 秒租约、20 秒续一次：三个续约窗口，既容忍抖动又能快速回收崩溃的 run。"),
            ("beginStep(..., this.ports.dispatch.reserve)", "把预算预留作为回调传进同事务：步行和账必须原子提交，否则崩溃后要么白送调用要么有账无步。"),
            ("begun.existing ? decryptSaved(...) : model.generate(...)", "已存在的步不重发，解密保存的响应；这是重放安全的核心。"),
            ("settle(owner, budgetId, result.usage)", "用真实用量改正预估：预留按最坏情况占额度，事后按事实结算。"),
            ("parkExternalWrites(result.calls)", "写工具不直接执行，先 park 等人工批准；读工具才自动跑，且每个连接最多 2 个。"),
            ("finally { release(...) }", "租约在 finally 释放，异常路径也不会把 run 锁死。"),
        ],
    },
    "recite_30s": (
        "四条核心链路共享一个前提：进程会在任意指令处死掉、同一次调用可能被重放。"
        "受控循环拥有所有模型与工具调用，先 claim 租约再做副作用，每次 execute 重算冻结输入哈希，"
        "beginStep 把预算预留作为回调放进同一事务，已存在的步解密复用而不重发。"
        "Council 执行器是「多 Agent」真假的判定处：跑完工具重读会话校验 revision，每次工具调用前过 roster 围栏，工具名由 task.key 固定而非模型自选。"
        "预算预留用 advisory 事务锁按 owner 串行化，dispatchKey 重放返回原记录，预留金额按输入加 maxOutput 占最坏额度，发请求前 COMMIT。"
        "运行日志的租约 60 秒每 20 秒续，活租约返回 null 不抛错，有在途 dispatch 时标 provider_unknown 拒绝交出，避免重复发送。"
    ),
    "followups": [
        {
            "q": "这四条链路里，哪一条如果出问题后果最严重？",
            "why_ask": "考你能不能做风险排序，而不是平铺直叙地讲四个模块。",
            "opening_line": "预算预留，因为它直接对应用户的钱，而且错了之后很难事后发现。",
            "points": [
                "循环和日志出问题，表现为「任务卡住」或「答案没出来」——用户立刻能感知，是可观测的失败。",
                "预算出问题，表现可能是「额度被多扣了一点」或「某次调用免费了」——静默、累积、难追溯。",
                "所以预算这块的设计最保守：advisory 锁串行化、dispatchKey 幂等、最坏情况预留、失败删行，四道防线叠在一起。",
            ],
        },
        {
            "q": "如果让你把四条链路里的一条拆成独立服务，你拆哪个？",
            "why_ask": "考你对耦合边界的判断，以及是否理解哪些必须同事务。",
            "opening_line": "预算，但它必须保留「接受调用方事务」的能力，否则拆了就是错的。",
            "points": [
                "预算是纯记账逻辑，不依赖研究业务，边界最干净，也是唯一有独立计费语义的模块。",
                "但它和 step 行必须同事务，所以拆分只能拆代码边界（独立包/独立模块），不能拆成跨进程的 HTTP 服务。",
                "真要做成独立服务，就得引入分布式事务或两阶段提交，代价远大于收益——当前单库部署下没有理由。",
            ],
        },
        {
            "q": "`council.service.ts` 有两千多行还没拆，这件事你怎么看？",
            "why_ask": "考你是否诚实面对已知技术债，而不是把系统说成完美。",
            "opening_line": "它是真实存在的技术债，G1 提议按状态机拆分，但这次没有做。",
            "points": [
                "四条链路的文档刻意只描述执行器的行为，不声称那次重构已经发生。",
                "两千多行的服务类意味着状态机逻辑、DTO 转换和编排混在一起，改一处要读一大片，回归风险高。",
                "拆分的正确切入点不是按代码行数切，而是按状态机状态切——每个状态一个处理单元，转换由显式表驱动。",
            ],
        },
        {
            "q": "这套设计有没有过度工程？一个小团队做投资研究，真的需要这么复杂吗？",
            "why_ask": "考你会不会为自己的设计辩护，也考你知不知道自己付出了什么代价。",
            "opening_line": "复杂度集中在「会花钱、会调外部模型」这条路径上，别的地方没有这么重。",
            "points": [
                "代价是真实的：一次简单调用要经过 claim、beginStep、reserve、generate、receive、settle 六步，代码量和理解成本都不低。",
                "但模型调用有三个特性让它必须这样：花钱、不幂等、外部依赖可能超时且结果未知。这三者叠加，天真实现必然出错。",
                "对照一下：纯读接口（比如查持仓列表）就没有租约和预留，说明复杂度是**按需分配**的，不是全局统一的洁癖。",
            ],
        },
    ],
    "red_lines": [
        "API 执行路径目前不让模型自选工具，工具名由 `task.key` 固定；KNOWN_ISSUES A1 在跟踪这个缺口，不要把它讲成「模型自主规划」。",
        "四条链路都没有对着真实 provider 做过端到端验证：行号和控制流是靠读代码加现有单测/集成测试确认的，没有生产运行记录。",
        "`council.service.ts` 仍未按状态机拆分，G1 的提议没有落地，文档只是描述执行器现状。",
        "`provider_unknown` 状态目前没有自动对账逻辑，需要人工或上层介入判断是否重发。",
    ],
}
