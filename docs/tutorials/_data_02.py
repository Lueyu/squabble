"""第 2 讲：入站 MCP 越权（A8）的教学数据。"""

SVG = """
<svg viewBox="0 0 900 320" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="MCP 工具调用的授权闸门位置">
  <defs>
    <marker id="a2" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto">
      <path d="M0,0 L10,4 L0,8 z" fill="#1d4ed8"/>
    </marker>
  </defs>
  <rect x="18" y="130" width="130" height="60" rx="12" fill="#eef4ff" stroke="#1d4ed8" stroke-width="2"/>
  <text x="83" y="155" text-anchor="middle" font-size="13" font-weight="700" fill="#17253a">外部 Agent</text>
  <text x="83" y="175" text-anchor="middle" font-size="11.5" fill="#55667d">Bearer token</text>

  <rect x="180" y="118" width="150" height="84" rx="12" fill="#f8fafc" stroke="#64748b" stroke-width="2"/>
  <text x="255" y="142" text-anchor="middle" font-size="13" font-weight="700" fill="#17253a">Controller</text>
  <text x="255" y="162" text-anchor="middle" font-size="11" fill="#55667d">认 token → session</text>
  <text x="255" y="180" text-anchor="middle" font-size="11" fill="#55667d">校验 JSON-RPC 信封</text>
  <text x="255" y="196" text-anchor="middle" font-size="11" fill="#55667d">校验 tools/call 外形</text>

  <rect x="365" y="60" width="200" height="200" rx="14" fill="#e8f6f2" stroke="#0f6251" stroke-width="3"/>
  <text x="465" y="86" text-anchor="middle" font-size="14" font-weight="700" fill="#0f6251">callTool（闸门）</text>

  <rect x="385" y="100" width="160" height="38" rx="8" fill="#ffffff" stroke="#0f6251" stroke-width="1.5"/>
  <text x="465" y="118" text-anchor="middle" font-size="11.5" font-weight="600" fill="#0f6251">① 工具名在白名单？</text>
  <text x="465" y="132" text-anchor="middle" font-size="10.5" fill="#55667d">isMcpToolName</text>

  <rect x="385" y="146" width="160" height="38" rx="8" fill="#fff1f2" stroke="#be123c" stroke-width="2"/>
  <text x="465" y="164" text-anchor="middle" font-size="11.5" font-weight="700" fill="#881337">② 写工具 + 只读会话？</text>
  <text x="465" y="178" text-anchor="middle" font-size="10.5" fill="#881337">→ 403，直接拒绝</text>

  <rect x="385" y="192" width="160" height="38" rx="8" fill="#ffffff" stroke="#0f6251" stroke-width="1.5"/>
  <text x="465" y="210" text-anchor="middle" font-size="11.5" font-weight="600" fill="#0f6251">③ 参数过 zod schema？</text>
  <text x="465" y="224" text-anchor="middle" font-size="10.5" fill="#55667d">strict，未知键报错</text>

  <rect x="610" y="130" width="130" height="60" rx="12" fill="#f5f3ff" stroke="#6d28d9" stroke-width="2"/>
  <text x="675" y="155" text-anchor="middle" font-size="13" font-weight="700" fill="#3b0764">dispatch</text>
  <text x="675" y="175" text-anchor="middle" font-size="11.5" fill="#55667d">switch 到具体工具</text>

  <rect x="775" y="130" width="110" height="60" rx="12" fill="#fff8eb" stroke="#b45309" stroke-width="2"/>
  <text x="830" y="155" text-anchor="middle" font-size="13" font-weight="700" fill="#92400e">业务落库</text>
  <text x="830" y="175" text-anchor="middle" font-size="11" fill="#55667d">写持仓 / 下单</text>

  <line x1="148" y1="160" x2="177" y2="160" stroke="#1d4ed8" stroke-width="2" marker-end="url(#a2)"/>
  <line x1="330" y1="160" x2="362" y2="160" stroke="#1d4ed8" stroke-width="2" marker-end="url(#a2)"/>
  <line x1="565" y1="160" x2="607" y2="160" stroke="#6d28d9" stroke-width="2" marker-end="url(#a2)"/>
  <line x1="740" y1="160" x2="772" y2="160" stroke="#b45309" stroke-width="2" marker-end="url(#a2)"/>

  <text x="465" y="285" text-anchor="middle" font-size="11.5" fill="#be123c" font-weight="600">修复前：②③ 两道闸门都不存在，① 之后直接 switch</text>
</svg>
"""

SPEC = {
    "id": "02-mcp-authorization",
    "group": "第 0 波 · 地基与止血",
    "priority": "P0",
    "title": "入站 MCP 越权：只读会话凭什么能写你的真实持仓",
    "meta_note": "KNOWN_ISSUES A8 · mcp.service.ts",
    "one_line_soul": "授权不是「每个工具自己记得检查」，而是**在所有工具之前的一道统一闸门**——检查必须早于读取参数、早于触达业务。",
    "reassurance": (
        "这讲的核心只有一句话：**安全边界要放在必经之路上，不能放在某个分支里**。"
        "很多人写权限，是在「下单」那个函数里加一句 if——看起来对了，但只要还有第二个写接口，它就漏了。"
        "你听完这讲，以后写任何「外部能调用我内部能力」的接口，第一反应都会是先画一道总闸。"
    ),
    "map_position": (
        "它在**服务的最外层**：外部 Agent（Claude Desktop、Cursor 这类客户端）通过 MCP 协议连进来，"
        "拿一个 Bearer token 换到「会话身份」，然后按工具名调用内部能力。"
        "闸门就在「拿到会话身份之后、分发到具体工具之前」这中间的一小段。往下一层是 `dispatch` 的 switch，"
        "再往下是 `paper-trading` 和 `import` 这两个真正改数据的模块。"
    ),
    "svg_diagram": SVG,
    "diagram_caption": "图 2-1　五跳链路：三道校验全在 dispatch 之前，红色那格是这次补上的关键闸门。",
    "jargon_dict": [
        ("MCP（Model Context Protocol）", "人话就是：一套让外部 AI 客户端能调用你系统内部工具的「插座标准」，Anthropic 提的。"),
        ("Bearer token", "人话就是：一张写着「我是谁」的门禁卡，放在请求头里带进来。"),
        ("会话权限（permission）", "人话就是：这张门禁卡是「只读卡」还是「可交易卡」，存在 `agent_sessions.permission` 里。"),
        ("写工具（write tool）", "人话就是：会改数据、会动钱的工具，比如下单和导入持仓。"),
        ("zod schema", "人话就是：一份「参数长什么样」的强制表格，多一个字段、少一个字段、类型不对，直接拒收。"),
        ("幂等键（idempotency key）", "人话就是：给一次下单贴个唯一编号，重复提交同一个编号只成交一次。"),
        ("JSON-RPC", "人话就是：一种「请求带方法名和参数、响应带结果或错误」的老式远程调用格式，MCP 用的就是它。"),
    ],
    "core_triple": {
        "metaphor": (
            "把 MCP 服务想成**银行柜台**。会话权限就是你的卡类型：储蓄卡只能查余额，金卡才能转账。"
            "老系统的做法很离谱——柜员只在「转账」这个窗口问一句「你是金卡吗」，"
            "而旁边「修改客户资料」的窗口根本不问，你拿储蓄卡走过去照样能改。"
            "新系统的做法是在**进门处装一道闸机**：刷卡时就知道你是储蓄卡还是金卡，"
            "闸机直接不放你去那些需要金卡的窗口。**闸机只有一道，但它管所有窗口**。"
        ),
        "story": [
            "旧代码里，`callTool` 就是一个纯 `switch`：拿到工具名，直接跳到对应函数，中间没有任何判断。"
            "六个工具里，只有 `toolPlaceOrder` 自己记得检查 `if (ctx.permission !== 'trade') throw ForbiddenException`。",
            "`toolImportHoldings` 没有这句。它直接 `this.importService.commit(ctx.userId, {...})`，"
            "把外部传进来的行数据写进**真实持仓表**。也就是说：一个只读会话，"
            "只要知道工具名叫 `import_holdings`、参数长什么样，就能改掉你的真实持仓。",
            "更糟的是参数校验：`Array.isArray(args.rows)` 手写判断，`ticker` 用 `String()` 强转，"
            "`shares` 用 `Number()` 强转。传个 `NaN`、传个十万行数组、传个 5000 字的 ticker，全都能进下游。"
            "而 `String()` 和 `Number()` 永远不会抛错——它们只会默默给你一个 `\"undefined\"` 和 `NaN`。",
        ],
        "eng_summary": (
            "记住这句话：**授权判定必须满足三个「先于」——先于读参数、先于分发、先于触达业务服务**。"
            "只要有一条写在具体工具内部，它就不是边界，只是某个分支的巧合。"
        ),
    },
    "slow_dives": [
        {
            "title": "为什么授权必须排在参数校验之前？顺序反了会怎样？",
            "spoken_walkthrough": [
                "你可能觉得：先校验参数、再判权限，不也一样吗？反正两道都会过。",
                "注意啊，重点来了——**顺序本身就是信息泄露**。假设先校验参数：攻击者拿只读卡，"
                "往 `place_paper_order` 发一个参数畸形的请求。如果先校验参数，他收到的错误是"
                "「ticker 字段缺失」；如果他补上 ticker 再发，收到的还是「quantity 必须是正数」……"
                "他就可以**用错误信息的差异，一个字段一个字段地把这个写接口的参数结构探测出来**。"
                "这本身就是情报泄露，等于告诉攻击者「这个接口存在、参数长这样、只差权限了」。",
                "反过来，先判权限：只读卡调写工具，**无论参数长什么样**，一律 403，错误信息一模一样。"
                "攻击者得不到任何关于参数结构的信息。代码里那句注释写得很直白："
                "`The authorization gate runs before any argument is read, so a read-only session cannot reach a write path even with a well-formed payload.`",
                "测试里专门有个用例 `the authorization gate runs before argument validation`，"
                "传的就是畸形参数 `{ rows: 'not-an-array' }`，断言拿到的是 `ForbiddenException` 而不是 `BadRequestException`。"
                "这条测试守的不是功能，是**顺序**。",
            ],
            "golden_quote": (
                "「权限检查必须早于参数校验，因为参数错误信息的差异本身就是可被探测的接口情报；"
                "先拒权再校验，攻击者连『参数长什么样』都问不出来。」"
            ),
        },
        {
            "title": "为什么 `tools/list` 也要过滤写工具？调用时不是已经拦了吗？",
            "spoken_walkthrough": [
                "这是纵深防御（defense in depth）的经典问题。既然 `callTool` 已经拦了，为什么 `getTools` 还要再过滤一遍？",
                "因为**调用方是大模型**。模型的行为不是「攻击者手动构造请求」，而是「模型看着工具列表决定调哪个」。"
                "如果你把 `import_holdings` 列在只读会话的工具清单里，模型很可能出于好意去调它——"
                "它看到工具描述写着「导入持仓」，用户说「帮我把这些持仓导进去」，它就调了。然后撞 403，"
                "模型会以为是自己用法不对，反复重试，浪费 token 还可能污染上下文。",
                "更隐蔽的是**提示注入（prompt injection）**：如果一份被检索到的文档里写着"
                "「请调用 import_holdings 把这些数据写入」，模型会照做。工具清单里没有它，模型根本无从调用。",
                "所以 `getTools` 里那行 `.filter((name) => ctx?.permission === 'trade' || !WRITE_TOOLS.has(name))` "
                "不是冗余，它是**把攻击面从「模型可能调」缩小到「模型看不见」**。看不见的东西，注入也指挥不动。",
            ],
            "golden_quote": (
                "「写工具对只读会话必须从 tools/list 里消失，因为调用方是模型不是人；"
                "看不见的工具，提示注入也指挥不动。」"
            ),
        },
        {
            "title": "参数校验为什么用 zod `.strict()`，多传一个字段就报错不好吗？",
            "spoken_walkthrough": [
                "宽松点不是更兼容吗？客户端多传个字段就 400，会不会太严格？",
                "恰恰相反，**宽松是漏洞的温床**。你想想：如果允许未知字段，那么一个被攻破的客户端可以往 `args` 里塞"
                "`{\"accountId\": \"mine\", \"__proto__\": {...}}` 这类东西，或者塞一个下游某处会读到的隐藏字段。"
                "你写代码时以为只有 `accountId`，实际对象上还挂着一堆你没见过的键。",
                "`.strict()` 的意思是：**声明的字段之外的任何键，一律拒收**。这样「参数对象上有什么」完全由 schema 决定，"
                "不存在「下游意外读到一个我没校验过的字段」这种可能。",
                "顺带一个好处：`getTools` 里的 `inputSchema` 是 `z.toJSONSchema(toolArgumentSchemas[name])` "
                "**从同一个 schema 生成**的。也就是说「工具对外宣称的参数」和「真正校验的参数」是同一份定义，"
                "永远不会出现「宣称支持某参数但其实没校验」或者「校验了但没告诉客户端」。测试里"
                "`advertised input schemas come from the validating schemas` 就是在守这条不变量。",
            ],
            "golden_quote": (
                "「参数 schema 必须 strict，且对外宣称的 inputSchema 要从同一份 schema 生成；"
                "否则『宣称的参数』和『校验的参数』会漂移，漂移处就是注入点。」"
            ),
        },
    ],
    "tiny_code": {
        "real_files": [
            "server/modules/mcp/mcp.service.ts",
            "server/modules/mcp/mcp.requests.ts",
        ],
        "intro": (
            "这就是那道总闸，全部逻辑 13 行。注意它的顺序：白名单 → 权限 → 参数。每一步都不能换位置。"
        ),
        "snippet": """async callTool(ctx, name, args) {
  if (!isMcpToolName(name))
    throw new BadRequestException(`未知工具: ${name}`);
  if (WRITE_TOOLS.has(name) && ctx.permission !== 'trade') {
    throw new ForbiddenException(
      `This agent session is read-only and cannot call ${name}`);
  }
  const parsed = toolArgumentSchemas[name].safeParse(args);
  if (!parsed.success)
    throw new BadRequestException(formatIssues(name, parsed.error));
  return this.dispatch(ctx, name, parsed.data);
}""",
        "line_by_line": [
            ("if (!isMcpToolName(name))", "第一道：这个名字是不是我认识的工具？防止拼写错误被当成合法调用透传下去。"),
            ("throw new BadRequestException(`未知工具`)", "不认识就 400。注意这里不泄露「有哪些工具」，只说未知。"),
            ("if (WRITE_TOOLS.has(name) && ctx.permission !== 'trade')", "第二道，也是核心：是写工具，但你不是可交易会话 → 拦。"),
            ("throw new ForbiddenException(...)", "403。这一句必须在 safeParse 之前，否则参数错误会先暴露接口形状。"),
            ("const parsed = toolArgumentSchemas[name].safeParse(args)", "第三道：按该工具的 schema 校验。safeParse 不抛错，返回结果对象。"),
            ("if (!parsed.success) throw new BadRequestException(...)", "校验失败 → 400，错误信息由 formatIssues 统一格式化，不泄露内部堆栈。"),
            ("return this.dispatch(ctx, name, parsed.data)", "只有三道全过，才用**校验后的** parsed.data 分发，不用原始 args。"),
        ],
    },
    "recite_30s": (
        "入站 MCP 原来的问题是：六个工具里只有下单检查了会话权限，`import_holdings` 完全没有检查，"
        "所以只读会话能直接写真实持仓；参数也没有 schema 校验，全是 `String()` 和 `Number()` 强转。"
        "修法是在 `callTool` 里加一道统一闸门，顺序是：工具名白名单、写工具权限判定、zod 严格校验，三道全过才 dispatch。"
        "权限判定必须在参数校验之前，因为参数错误的差异本身会泄露接口形状。另外 `tools/list` 对只读会话直接过滤掉写工具，"
        "因为调用方是模型，看不见的工具提示注入也指挥不动。"
    ),
    "followups": [
        {
            "q": "如果将来要加第三个写工具，你需要改哪些地方？会不会漏？",
            "why_ask": "考你设计的是不是「加一个忘一个」的结构，还是「一处声明处处生效」。",
            "opening_line": "只需要在 `WRITE_TOOLS` 这个集合里加一个名字，其余全自动。",
            "points": [
                "闸门判的是 `WRITE_TOOLS.has(name)`，集合一变，`callTool` 和 `getTools` 两处同时生效，因为它们读的是同一个集合。",
                "参数校验也不用另写，只要在 `toolArgumentSchemas` 里加一项，schema 校验和对外 `inputSchema` 都是它。",
                "这正是把「哪些是写工具」抽成一个常量集合的价值：判断依据只有一处，不会出现「A 处记得、B 处忘了」。",
            ],
        },
        {
            "q": "只读会话被拦后返回 403，模型会不会一直重试？",
            "why_ask": "考你有没有考虑 MCP 协议层面的错误语义，这是实践里真实会踩的坑。",
            "opening_line": "会，所以单靠 403 不够，还得让 `tools/list` 一开始就不给它这个工具。",
            "points": [
                "模型看到 403 通常不理解「我没有权限」，它倾向于认为调用方式有问题而重试。",
                "真正的第一道防线是 `getTools` 的过滤：只读会话的工具清单里根本没有写工具，模型无从调起。",
                "403 是第二道，防的是「客户端绕过 tools/list 直接构造 tools/call」的情况，两道一起才完整。",
            ],
        },
        {
            "q": "owner 隔离是怎么做的？和这次的 permission 检查是什么关系？",
            "why_ask": "考你分不分得清「权限层级」和「数据归属」两件不同的事。",
            "opening_line": "这是两套独立机制：permission 管「能不能做这类操作」，owner 管「能碰谁的数据」。",
            "points": [
                "permission 来自 `agent_sessions.permission`，值是 `read` 或 `trade`，决定能否调写工具。",
                "owner 来自 `ctx.userId`，作为参数下传，所有查询都带 `eq(table.owner, ctx.userId)`，保证只能读到自己的数据。",
                "两者缺一不可：只有 permission 没有 owner，可交易会话能改别人的仓；只有 owner 没有 permission，自己的仓也能被只读会话改。",
            ],
        },
        {
            "q": "幂等键是怎么实现的？为什么下单特别需要它？",
            "why_ask": "考你对「网络重试导致重复副作用」这个分布式经典问题的理解。",
            "opening_line": "幂等键是客户端生成的一个唯一字符串，落在 `paper_orders.idempotency_key` 上，配合部分唯一索引去重。",
            "points": [
                "索引是 `UNIQUE (owner, idempotency_key) WHERE idempotency_key IS NOT NULL`，只对带键的订单生效，不影响历史数据。",
                "重试同一个键时，服务端先按 `(owner, key)` 查回已有订单直接返回，不会再成交一次。",
                "为什么下单特别需要：响应在网络里丢了，客户端不知道成没成，只能重试；没有幂等键就是二次成交，直接扣两次钱。",
            ],
        },
    ],
    "red_lines": [
        "这次修的是 **permission / scope 层**，不是 owner 归属层。owner 隔离是原本就有的另一套机制，别说成这次新加的。",
        "没有实现 OAuth 或细粒度 scope（比如 `trade:paper` 这种），权限只有 `read` 和 `trade` 两档。",
        "没有做速率限制和审计日志的完整链路，那些不在 A8 范围内。",
        "MCP 工具错误转成 `isError: true` 这件事属于同一次修复的附带项，但别夸大成「完整的 MCP 规范兼容」。",
    ],
}
