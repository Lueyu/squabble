"""第 4 讲：F1 结构化日志与 trace id 的教学数据。"""

SVG = """
<svg viewBox="0 0 900 360" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="一次请求的 trace id 如何贯穿 pino-http、CLS 与应用日志">
  <defs>
    <marker id="a4" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto">
      <path d="M0,0 L10,4 L0,8 z" fill="#1d4ed8"/>
    </marker>
  </defs>

  <rect x="20" y="40" width="180" height="86" rx="12" fill="#eef4ff" stroke="#1d4ed8" stroke-width="2"/>
  <text x="110" y="65" text-anchor="middle" font-size="13" font-weight="700" fill="#17253a">HTTP 请求进来</text>
  <text x="110" y="85" text-anchor="middle" font-size="11" fill="#55667d">带 x-request-id 就复用</text>
  <text x="110" y="102" text-anchor="middle" font-size="11" fill="#55667d">否则 randomUUID()</text>
  <text x="110" y="118" text-anchor="middle" font-size="10.5" fill="#0f6251">genReqId: requestId</text>

  <rect x="240" y="40" width="200" height="86" rx="12" fill="#fff8eb" stroke="#b45309" stroke-width="2"/>
  <text x="340" y="65" text-anchor="middle" font-size="13" font-weight="700" fill="#92400e">响应头回写</text>
  <text x="340" y="85" text-anchor="middle" font-size="11" fill="#55667d">res.setHeader(TRACE_HEADER, id)</text>
  <text x="340" y="102" text-anchor="middle" font-size="11" fill="#55667d">前端/调用方拿到同一个 id</text>
  <text x="340" y="118" text-anchor="middle" font-size="10.5" fill="#0f6251">报障时能直接对上日志</text>

  <rect x="480" y="40" width="190" height="86" rx="12" fill="#f5f3ff" stroke="#6d28d9" stroke-width="2"/>
  <text x="575" y="65" text-anchor="middle" font-size="13" font-weight="700" fill="#3b0764">CLS 存储</text>
  <text x="575" y="85" text-anchor="middle" font-size="11" fill="#55667d">idGenerator 复用 req.raw.id</text>
  <text x="575" y="102" text-anchor="middle" font-size="11" fill="#55667d">全局 global: true</text>
  <text x="575" y="118" text-anchor="middle" font-size="10.5" fill="#0f6251">请求期与后台任务同一套 API</text>

  <rect x="710" y="40" width="170" height="86" rx="12" fill="#e8f6f2" stroke="#0f6251" stroke-width="2"/>
  <text x="795" y="65" text-anchor="middle" font-size="13" font-weight="700" fill="#0f6251">mixin 注入</text>
  <text x="795" y="85" text-anchor="middle" font-size="11" fill="#55667d">traceMixin() 每行都跑</text>
  <text x="795" y="102" text-anchor="middle" font-size="11" fill="#55667d">没有 id 就不写这个字段</text>
  <text x="795" y="118" text-anchor="middle" font-size="10.5" fill="#0f6251">缺失要可见地缺失</text>

  <rect x="20" y="190" width="270" height="120" rx="12" fill="#f8fafc" stroke="#475569" stroke-width="2"/>
  <text x="155" y="214" text-anchor="middle" font-size="13" font-weight="700" fill="#1e293b">一条 JSON 日志长这样</text>
  <text x="36" y="236" font-size="10.5" fill="#334155" font-family="monospace">{ "level":30, "time":"…",</text>
  <text x="36" y="252" font-size="10.5" fill="#334155" font-family="monospace">  "service":"squabble",</text>
  <text x="36" y="268" font-size="10.5" fill="#334155" font-family="monospace">  "trace_id":"a1b2…",</text>
  <text x="36" y="284" font-size="10.5" fill="#334155" font-family="monospace">  "msg":"…" }</text>
  <text x="36" y="300" font-size="10" fill="#0f6251">可被 jq / ClickHouse / Loki 直接索引</text>

  <rect x="320" y="190" width="250" height="120" rx="12" fill="#fff1f2" stroke="#be123c" stroke-width="2"/>
  <text x="445" y="214" text-anchor="middle" font-size="13" font-weight="700" fill="#881337">修复前：三套格式并存</text>
  <text x="336" y="238" font-size="11" fill="#881337">① Nest 默认 Logger：纯文本、无字段</text>
  <text x="336" y="258" font-size="11" fill="#881337">② 业务里 console.log：无法分级</text>
  <text x="336" y="278" font-size="11" fill="#881337">③ 崩溃只有 Node 默认单行</text>
  <text x="336" y="300" font-size="10.5" fill="#881337">同一请求的日志散落三处，无法聚合</text>

  <rect x="600" y="190" width="280" height="120" rx="12" fill="#f5f3ff" stroke="#6d28d9" stroke-width="2"/>
  <text x="740" y="214" text-anchor="middle" font-size="13" font-weight="700" fill="#3b0764">崩溃也要进同一条管道</text>
  <text x="616" y="238" font-size="11" fill="#55667d">unhandledRejection → fatal + exitCode=1</text>
  <text x="616" y="258" font-size="11" fill="#55667d">uncaughtException → fatal + exit(1)</text>
  <text x="616" y="278" font-size="11" fill="#55667d">先记录，再保留默认的「不继续服务」</text>
  <text x="616" y="300" font-size="10.5" fill="#3b0764">未知状态不硬撑，但死因必须可查</text>

  <line x1="203" y1="83" x2="237" y2="83" stroke="#1d4ed8" stroke-width="2" marker-end="url(#a4)"/>
  <line x1="443" y1="83" x2="477" y2="83" stroke="#1d4ed8" stroke-width="2" marker-end="url(#a4)"/>
  <line x1="673" y1="83" x2="707" y2="83" stroke="#1d4ed8" stroke-width="2" marker-end="url(#a4)"/>
  <line x1="795" y1="129" x2="160" y2="186" stroke="#0f6251" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#a4)"/>
</svg>
"""

SPEC = {
    "id": "04-structured-logging",
    "group": "第 0 波 · 地基与止血",
    "priority": "P0",
    "title": "结构化日志：为什么「打日志」是工程能力而不是体力活",
    "meta_note": "KNOWN_ISSUES F1 · common/platform/logging.ts",
    "one_line_soul": "日志的消费者不是人，是**下一分钟正在排障的你自己和日志系统**；所以每一行必须是可查询的结构，且必须带上能串起一次调用的 `trace_id`。",
    "reassurance": (
        "这一讲没有算法，全是「设计取舍」。但它是最容易在面试里拉开差距的一讲——"
        "大多数人只会说「我加了日志」，说不出**日志的字段设计、脱敏边界、级别语义和 id 传播**这四件事。"
        "听完这一讲，你讲日志就不是「我打了 console.log」，而是「我设计了一套可聚合、可脱敏、可关联的观测管道」。"
    ),
    "map_position": (
        "它在**整个服务的入口层**，不属于任何业务模块。`loggingModules()` 被放在 `AppModule` 的 `imports` 第一位，"
        "因为后面每个模块初始化时都要能拿到 logger。"
        "往上是进程启动（`main.ts` 的 `bufferLogs` + 崩溃钩子），往下是所有业务模块的日志调用。"
    ),
    "svg_diagram": SVG,
    "diagram_caption": "图 4-1　一个 trace id 从 HTTP 入口一路流到日志行；虚线是 mixin 把它注入每一行的路径。",
    "jargon_dict": [
        ("结构化日志（structured logging）", "人话就是：日志不是一句话，而是一个 JSON 对象，每个字段都能被查询和聚合。"),
        ("trace id", "人话就是：给一次调用发一个号码牌，这次调用产生的所有日志都印上同一个号。"),
        ("CLS（AsyncLocalStorage）", "人话就是：Node 的「隐式传参」机制，让深层函数不用一层层接收参数就能读到当前请求的上下文。"),
        ("mixin", "人话就是：pino 每次写日志前都会调用一次的小函数，用来往这一行里补字段。"),
        ("redact（脱敏）", "人话就是：在日志落盘之前，把密码、token 这类字段替换成 `[redacted]`。"),
        ("pino-http", "人话就是：pino 的 HTTP 中间件，负责给每个请求生成 id、记录请求/响应摘要。"),
        ("bufferLogs", "人话就是：Nest 启动期间先攒着日志，等自定义 logger 装好之后再一起输出，避免格式不统一。"),
    ],
    "core_triple": {
        "metaphor": (
            "把日志想成**医院的病历系统**。老式做法是每个医生在便签上写「病人不舒服，处理了」——"
            "字迹、格式、内容全凭个人，事后想统计「上周有多少例同类问题」根本做不到。"
            "结构化日志就是**换成电子病历表单**：每个字段有固定含义（时间、科室、病历号、处置），"
            "于是「按病历号串起一次就诊的全部记录」变成一次查询，而不是翻遍所有便签。"
            "`trace_id` 就是那个**病历号**。"
        ),
        "story": [
            "修复前的状态是**三套格式并存**：Nest 内置 `Logger` 打纯文本、业务代码里散着 `console.log`、"
            "崩溃时只有 Node 默认的一行。同一个请求的三段痕迹分散在三个地方，格式还都不一样——"
            "你想回答「这个 500 是哪个请求、走到哪一步挂的」，只能靠时间戳肉眼对齐。",
            "第一步统一出口：`app.useLogger(app.get(Logger))` 加上 `bufferLogs: true`。"
            "`bufferLogs` 这个细节很多人漏掉——Nest 在模块初始化期间就会打日志，"
            "如果不缓冲，那部分日志会走内置格式，和你后面装上的 pino 格式对不上。",
            "第二步给每次调用发号：`genReqId` 优先复用调用方传来的 `x-request-id`（用 `/^[\\w.:-]{8,128}$/` 校验，"
            "防止被塞进奇怪字符），没有就 `randomUUID()`，并且**回写到响应头**。"
            "回写这一步是关键：线上出问题时，用户能报出一个 id，你就能直接 `grep` 到那一串日志。",
            "第三步让 id 能「隐式」流动：CLS 的 `idGenerator` 复用 `pino-http` 已经生成的那个 id，"
            "于是 HTTP 请求期和后台任务期用的是同一套读取方式。"
            "`traceMixin()` 在每次写日志时读一次 CLS，读到就加 `trace_id`，读不到就**不加这个字段**——"
            "而不是写成 `trace_id: null`。理由是：缺失要可见地缺失，`null` 会让人以为「这里本该没有」。",
            "第四步是安全：`redact` 里列了 8 条路径，包括 `req.headers.authorization`、`req.headers.cookie`、"
            "`password`、`token`、`apiKey`、`secret`、`credential`。"
            "注释写得很直接：这些路径携带 bearer token、模型 API key 和加密的资料库凭据，"
            "而**日志汇正是它们最不该出现的地方**。注意测试里还断言了 `query: 'kept'` 存活——"
            "脱敏是精准打击，不是一刀切地把整行吞掉。",
        ],
        "eng_summary": (
            "记住这句话：**日志是给人排障用的数据结构，不是给机器刷屏的字符串**。"
            "四个要素缺一不可：统一出口、稳定字段、可传播的 trace id、明确的脱敏边界。"
        ),
    },
    "slow_dives": [
        {
            "title": "为什么成功请求的日志级别是 `debug` 而不是 `info`？",
            "spoken_walkthrough": [
                "看 `customLogLevel` 的实现：`error || statusCode >= 500` → `error`；`>= 400` → `warn`；其余 → `debug`。"
                "成功请求降到 `debug`，这个选择值得单独讲。",
                "因为**`info` 应该留给「真的发生了某件事」**。一个 200 的健康轮询不是事件，它是背景噪音。"
                "如果把每个成功请求都打成 `info`，线上 `info` 级别下你会被请求日志淹没，"
                "真正的业务事件（「迁移台账补登了 3 条」「团队快照重建完成」）反而找不到了。",
                "降级之后，日常看 `info` 就是一份「业务事件流」；需要排障时临时把 `LOG_LEVEL` 调到 `debug`，"
                "请求细节才浮现出来。这是**用级别做采样**，比事后过滤便宜得多。",
                "还有一处配套：`autoLogging.ignore` 排除了 `/api/health`。"
                "自托管部署通常有健康探针，几秒一次，不排除的话它会稳定占据日志的绝大多数行。"
                "所以验证 trace 传播时不能用 `/api/health`，要用 `/api/quote?ticker=AAPL` 这种真实业务路由。",
            ],
            "golden_quote": (
                "「成功请求记 debug、4xx 记 warn、5xx 记 error，把 info 留给真正的业务事件；"
                "再排除健康探针，日志的每一行才都有信息量。」"
            ),
        },
        {
            "title": "CLS 的 `idGenerator` 为什么要复用 `pino-http` 的 id，而不是自己生成一个？",
            "spoken_walkthrough": [
                "`clsModuleParams()` 里只有一行关键代码：`idGenerator: (request) => request.raw?.id ?? randomUUID()`。"
                "为什么不直接 `randomUUID()` 了事？",
                "因为那会造出**两个 id 描述同一次请求**。`pino-http` 的 `genReqId` 已经把 id 放在 `req.id` 上、"
                "写进了响应头、也写进了请求日志行；如果 CLS 再生成一个，"
                "那么「请求日志里的 id」和「业务日志里的 `trace_id`」就对不上——"
                "你想用响应头返回的 id 去 grep，只能捞到请求摘要那一行，业务日志全丢。",
                "复用之后，三类日志共享一个 id：`pino-http` 的请求行（通过 `customProps` 显式带上）、"
                "应用代码的行（通过 `traceMixin` 从 CLS 读）、异常响应的 `traceId` 字段（`exception.filter` 从响应头读）。"
                "注释里那句「名字和 mixin 保持一致，这样一次 grep 能找到两种行」就是这个意思。",
                "这体现一个通用原则：**同一个语义只能有一个权威来源**。id 的权威来源是 `pino-http` 的 `genReqId`，"
                "其他所有地方都应该是「读」而不是「再生成一个」。",
            ],
            "golden_quote": (
                "「trace id 必须只有一个权威来源：pino-http 生成、回写响应头、CLS 复用、mixin 注入；"
                "任何一处重新生成都会让日志断链。」"
            ),
        },
        {
            "title": "后台任务没有 HTTP 请求，trace id 从哪来？",
            "spoken_walkthrough": [
                "这是结构化日志最容易漏掉的一块。定时任务、同步租约、重试的研究任务——"
                "它们没有请求可继承，如果不特殊处理，这些日志行的 `trace_id` 就永远是空的，"
                "一次任务跑了十步，十行日志彼此无法关联。",
                "解法是 `runWithTrace(cls, work, traceId?)`：手动开一个 CLS store，把 id 放进去，"
                "再在里面跑业务。默认 `randomUUID()`，也允许调用方传入——"
                "这一点很重要，因为如果这个任务是从某个请求触发的，就应该传请求的 id，让整条链连起来。",
                "注意签名里 `cls` 是**注入**的，不是从模块里 import 一个单例。注释解释了原因："
                "一个从不启动 Nest 的脚本（比如数据库迁移工具）也应该能用这个函数，"
                "只要它自己 `new` 一个 `ClsService` 传进来。",
                "还有一个设计细节：`registerTraceStore(cls)` 把 CLS 服务登记到一个模块级变量 `activeCls`，"
                "`traceMixin` 从这个变量读。这样 mixin 既能被 Nest 实例用，也能被独立 logger 用，"
                "不必为了拿一个 CLS 引用而引入整个 Nest 容器。",
            ],
            "golden_quote": (
                "「后台任务没有请求可继承 id，必须用 `runWithTrace` 手动开作用域；"
                "从请求触发的任务要传入上游 id，否则整条链在这里断掉。」"
            ),
        },
    ],
    "tiny_code": {
        "real_files": [
            "server/common/platform/logging.ts",
            "server/main.ts",
            "server/app.module.ts",
        ],
        "intro": (
            "下面这段是 `loggerModuleParams` 的核心。注意四件事："
            "级别映射、id 生成与回写、请求行显式带 id、健康探针排除。"
        ),
        "snippet": """pinoHttp: {
  ...baseLoggerOptions(env),
  genReqId: requestId,
  // 请求行由 pino-http 在应用 logger 之外产生，所以显式带 id，
  // 而不是靠 CLS mixin。字段名与 mixin 一致，一次 grep 能找到两种行。
  customProps: (request) => ({ trace_id: request.id }),
  customLogLevel: (_request, response, error) => {
    if (error || response.statusCode >= 500) return 'error';
    if (response.statusCode >= 400) return 'warn';
    return 'debug';
  },
  serializers: {
    req: (request) => ({ method: request.method, url: request.url }),
    res: (response) => ({ statusCode: response.statusCode }),
  },
  autoLogging: { ignore: (request) => request.url?.startsWith('/api/health') ?? false },
  quietReqLogger: true,
}""",
        "line_by_line": [
            ("genReqId: requestId", "复用调用方的 x-request-id（正则校验 8–128 位），否则 randomUUID()；同时 res.setHeader 回写。"),
            ("customProps: (request) => ({ trace_id: request.id })", "请求行不在应用 logger 里产生，拿不到 CLS，所以显式带 id。"),
            ("customLogLevel", "成功降 debug、4xx 升 warn、5xx 升 error，把 info 留给真正的业务事件。"),
            ("serializers.req / res", "只保留 method、url、statusCode：默认序列化会把整个 header 打出来，既吵又泄密。"),
            ("autoLogging.ignore: /api/health", "健康探针几秒一次，不排除会淹没日志。"),
            ("quietReqLogger: true", "关掉 pino-http 的自动请求/响应双行输出，避免一次请求打两条。"),
            ("...baseLoggerOptions(env)", "共享 level、redact 8 条路径、base.service 和 mixin，Nest 与独立 logger 用同一套。"),
        ],
    },
    "recite_30s": (
        "结构化日志这一项解决的是「日志无法聚合」：原来 Nest 内置 Logger、散落的 console.log、崩溃默认输出三套格式并存，"
        "同一个请求的痕迹分散且无法按 id 串联。"
        "做法是统一出口（bufferLogs + useLogger 让启动日志也走 pino），给每次调用发 trace id"
        "（genReqId 优先复用 x-request-id 并回写响应头，CLS 的 idGenerator 复用它，mixin 把 trace_id 注入每一行），"
        "后台任务用 runWithTrace 手动开作用域。"
        "同时把级别语义定清楚：成功 debug、4xx warn、5xx error、info 留给业务事件，健康探针排除；"
        "并用 redact 对 authorization、cookie、password、token、apiKey、secret、credential 八条路径脱敏。"
    ),
    "followups": [
        {
            "q": "日志里 `trace_id` 缺失时，为什么选择「不写这个字段」而不是写 `null`？",
            "why_ask": "考你对「可观测数据里缺失语义」的理解，这是很细但很真实的设计判断。",
            "opening_line": "因为缺失要可见地缺失，`null` 会伪装成「这里本该没有值」。",
            "points": [
                "写 `null` 之后，查询时无法区分「这条日志确实没有 trace 上下文」和「有上下文但 id 恰好是空」。",
                "不写字段时，`trace_id` 的存在与否本身就是一条信息：没有它说明这行日志来自一个没开作用域的路径，那本身就是个待修的点。",
                "实现上就是 `return traceId ? { trace_id: traceId } : {}`，一行代码，语义干净。",
            ],
        },
        {
            "q": "脱敏为什么要精确到字段路径，而不是简单地把整行日志在敏感场景下丢掉？",
            "why_ask": "考你会不会做「安全与可用性」的权衡，而不是安全上过度保守导致日志失去价值。",
            "opening_line": "因为脱敏的目标是保留可诊断性，一刀切丢掉会让排障彻底失去信息。",
            "points": [
                "`redact.paths` 精确到 `req.headers.authorization` 这种路径，替换成 `[redacted]`，其余字段照常保留。",
                "测试里专门断言 `query: 'kept'` 存活，就是为了守住「脱敏不是全面抑制」这条线。",
                "如果整行丢弃，你会失去「谁在什么时候调了什么接口」这个最基础的上下文，而那个上下文本身并不敏感。",
                "更重要的原则：敏感数据根本不该进入日志的参数里——`redact` 是兜底，不是许可证。",
            ],
        },
        {
            "q": "`bufferLogs: true` 这行看起来无关紧要，去掉会怎样？",
            "why_ask": "考你有没有真正理解启动顺序，而不是照抄配置。",
            "opening_line": "去掉之后，Nest 模块初始化阶段的日志会走内置格式，和后面的 pino 行格式不一致。",
            "points": [
                "Nest 在 `NestFactory.create` 期间就会输出模块解析、路由注册等日志，那时 `app.useLogger` 还没执行。",
                "`bufferLogs` 把这些日志先缓起来，等 `app.useLogger(app.get(Logger))` 装好自定义 logger 后统一冲刷，格式才一致。",
                "代价是启动早期看不到实时输出；如果启动卡住，需要靠 `abortOnError` 和进程级钩子来暴露问题。",
            ],
        },
        {
            "q": "崩溃处理里 `unhandledRejection` 只设 `exitCode = 1`，而 `uncaughtException` 直接 `exit(1)`，为什么不一样？",
            "why_ask": "考你对 Node 进程语义的掌握，这两者的差别是真实存在的。",
            "opening_line": "因为未捕获异常之后进程状态未知，而未处理的 rejection 通常还能让事件循环跑到自然退出。",
            "points": [
                "`uncaughtException` 抛出后调用栈已断，内存和连接状态都不可信，继续服务是危险的，所以记录后立刻 `exit(1)`。",
                "`unhandledRejection` 大多来自某个忘了 `await` 的异步分支，进程本身往往还能正常工作；设 `exitCode = 1` 让它在处理完手头工作后以失败码退出，便于编排层识别。",
                "两者的共同点是**先 `fatal` 记录**：原来的行为是 Node 默认处理器写一行无结构文本，日志管道索引不到，死因查不出来。",
            ],
        },
    ],
    "red_lines": [
        "没有接 OpenTelemetry 和分布式追踪：`trace_id` 只在单进程内传播，跨服务调用不会自动续接，这部分留在后续波次。",
        "没有做日志采样和限流：高并发下 `debug` 级别全开仍然会打满磁盘，当前靠级别切换而不是采样器控制。",
        "`redact` 是路径名单制，新增敏感字段必须手工加进 `paths`，没有基于 schema 或注解的自动发现。",
        "没有接日志轮转和归档策略，落盘与清理交给部署层（Docker/系统日志）处理。",
    ],
}
