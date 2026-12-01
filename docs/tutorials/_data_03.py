"""第 3 讲：资料库检索授权（D3）的教学数据。"""

SVG = """
<svg viewBox="0 0 900 340" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="检索授权下推到 SQL 的位置">
  <defs>
    <marker id="a3" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto">
      <path d="M0,0 L10,4 L0,8 z" fill="#1d4ed8"/>
    </marker>
  </defs>
  <rect x="18" y="60" width="170" height="90" rx="12" fill="#e8f6f2" stroke="#0f6251" stroke-width="2"/>
  <text x="103" y="85" text-anchor="middle" font-size="13" font-weight="700" fill="#0f6251">团队成员</text>
  <text x="103" y="105" text-anchor="middle" font-size="11" fill="#55667d">member.sourceGrantIds</text>
  <text x="103" y="123" text-anchor="middle" font-size="11" fill="#55667d">= 被点名授权的 grant</text>
  <text x="103" y="140" text-anchor="middle" font-size="11" fill="#55667d">只有这些版本可读</text>

  <rect x="215" y="55" width="200" height="100" rx="12" fill="#fff8eb" stroke="#b45309" stroke-width="2"/>
  <text x="315" y="80" text-anchor="middle" font-size="13" font-weight="700" fill="#92400e">三重交集</text>
  <text x="315" y="100" text-anchor="middle" font-size="11" fill="#55667d">① sourceKind = document_version</text>
  <text x="315" y="117" text-anchor="middle" font-size="11" fill="#55667d">② 成员被授权了这个 grant</text>
  <text x="315" y="134" text-anchor="middle" font-size="11" fill="#55667d">③ 在成员工作范围内</text>

  <rect x="440" y="50" width="220" height="110" rx="12" fill="#f5f3ff" stroke="#6d28d9" stroke-width="2"/>
  <text x="550" y="75" text-anchor="middle" font-size="13" font-weight="700" fill="#3b0764">scope = { versionIds }</text>
  <text x="550" y="96" text-anchor="middle" font-size="11" fill="#55667d">versionIds = grants.map(g =&gt; g.sourceId)</text>
  <text x="550" y="114" text-anchor="middle" font-size="11" fill="#55667d">observedThrough = 数据截止时间</text>
  <text x="550" y="132" text-anchor="middle" font-size="11" fill="#55667d">latestOnly = true</text>
  <text x="550" y="150" text-anchor="middle" font-size="10.5" fill="#be123c">空数组 = 什么都没授权，不是不限</text>

  <rect x="690" y="50" width="195" height="110" rx="12" fill="#eef4ff" stroke="#1d4ed8" stroke-width="2"/>
  <text x="787" y="75" text-anchor="middle" font-size="13" font-weight="700" fill="#17253a">SQL WHERE 里生效</text>
  <text x="787" y="96" text-anchor="middle" font-size="11" fill="#55667d">inArray(versions.id, scope.versionIds)</text>
  <text x="787" y="114" text-anchor="middle" font-size="11" fill="#55667d">lte(versions.observedAt, cutoff)</text>
  <text x="787" y="132" text-anchor="middle" font-size="11" fill="#55667d">LIMIT 之前就过滤完</text>
  <text x="787" y="150" text-anchor="middle" font-size="10.5" fill="#0f6251">truncated 描述的是授权集</text>

  <rect x="300" y="230" width="300" height="80" rx="12" fill="#fff1f2" stroke="#be123c" stroke-width="2"/>
  <text x="450" y="256" text-anchor="middle" font-size="13" font-weight="700" fill="#881337">修复前：先查 latest 版本 → LIMIT → 再过滤</text>
  <text x="450" y="278" text-anchor="middle" font-size="11" fill="#881337">后果：旧版本授权失效、truncated 说谎</text>
  <text x="450" y="297" text-anchor="middle" font-size="11" fill="#881337">授权集为空时退化成「不限」，不是「查不到」</text>

  <line x1="188" y1="105" x2="212" y2="105" stroke="#1d4ed8" stroke-width="2" marker-end="url(#a3)"/>
  <line x1="415" y1="105" x2="437" y2="105" stroke="#1d4ed8" stroke-width="2" marker-end="url(#a3)"/>
  <line x1="660" y1="105" x2="687" y2="105" stroke="#1d4ed8" stroke-width="2" marker-end="url(#a3)"/>
  <line x1="550" y1="160" x2="490" y2="227" stroke="#be123c" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#a3)"/>
</svg>
"""

SPEC = {
    "id": "03-retrieval-authorization",
    "group": "第 0 波 · 地基与止血",
    "priority": "P0",
    "title": "检索授权：为什么「查出来再筛」必然出错",
    "meta_note": "KNOWN_ISSUES D3 · data-library.service.ts",
    "one_line_soul": "权限过滤必须**下推进 SQL 的 WHERE**，而不是在结果集上做后置过滤——因为 `LIMIT` 在前，后置过滤必然既漏数据又说谎。",
    "reassurance": (
        "这一讲有个特别值得记住的思维习惯：**「先查后筛」在分页场景下几乎总是错的**。"
        "这不是 SQL 技巧，是顺序问题——你筛的对象和你要的集合不是同一个东西。"
        "听懂这一点，以后写任何带 limit 的列表接口，都会本能地问自己：权限过滤在哪一步生效？"
    ),
    "map_position": (
        "它在**团队研究链路的中段**：一个团队 Agent 要写研究报告，会调用 `search_data_library` 工具去资料库里找素材。"
        "这个工具必须先搞清楚「这个成员被授权读哪些文档版本」，再拿着这个集合去查。"
        "往上一层是团队成员的 grant 配置，往下一层是 `DataLibraryService.search` 的 SQL。"
    ),
    "svg_diagram": SVG,
    "diagram_caption": "图 3-1　授权集怎么算出来、怎么下推进 SQL；红色虚线是修复前的错误路径。",
    "jargon_dict": [
        ("grant（授权项）", "人话就是：一张「允许某人读某份材料」的凭证，存在 `team_source_grants` 表里。"),
        ("version（版本）", "人话就是：同一份资料的第 N 次抓取结果。重新同步一次就多一个版本。"),
        ("latestVersionId", "人话就是：这份资料「当前最新」那个版本的 id，存在 `sources` 表上。"),
        ("后置过滤（post-filter）", "人话就是：先把数据全查出来，再在内存里把没权限的删掉。"),
        ("下推（push down）", "人话就是：把过滤条件塞进 SQL 的 WHERE，让数据库在取数阶段就排除掉。"),
        ("数据截止（data cutoff）", "人话就是：团队快照那个时间点，之后才抓到的新版本还没被授权。"),
        ("truncated", "人话就是：返回结果是不是被 limit 截断了，用来告诉调用方「还有更多」。"),
    ],
    "core_triple": {
        "metaphor": (
            "把这件事想成**图书馆借书**。你有一张借书证，上面写着「可借 A 区 3 号架」。"
            "老管理员的做法很怪：他先把全馆最新的一批书搬到桌上（这一步就是 `LIMIT`），"
            "然后一本本对照你的证，把不属于 A 区 3 号架的挑出去。结果你借到 0 本——"
            "因为最新那批书里恰好没有 A 区 3 号架的，而那本书明明在架上、明明你有权借。"
            "新管理员的做法是：**先按你的证去 A 区 3 号架取书**（下推），取够 limit 本就停。"
            "同一张证、同一个书架，结果完全不同。"
        ),
        "story": [
            "旧 SQL 的 join 条件里写着 `eq(versions.id, sources.latestVersionId)`——它只 join「当前最新版本」。"
            "然后 `.limit(q.limit + 1)` 拿回一批。之后才在内存里按授权集合过滤。",
            "第一个坑：**重新同步后，旧版本授权失效**。假设成员被授权的是 v3，某天这份资料重新抓取产生了 v4。"
            "`latestVersionId` 变成 v4，join 只命中 v4，而授权集里只有 v3 → 过滤后为空。"
            "成员明明有权读 v3，却什么都查不到。这就是测试用例名 `an authorized older version stays searchable after a re-sync` 守的东西。",
            "第二个坑更阴：**`truncated` 说谎**。`truncated` 的语义是「还有更多结果」，"
            "但旧代码是先 limit 再过滤，所以 `truncated` 描述的是「过滤前有没有更多」，而不是「你被授权的结果里有没有更多」。"
            "调用方看到 `truncated: false` 以为查全了，其实只是「没权限的那些还有很多」。",
            "第三个坑最隐蔽，也最值得讲：**授权集为空时的语义反转**。"
            "旧代码在 `search_data_library` 里先算 `grants`，再拿 `grants.map(g => g.sourceId)` 去查版本表；"
            "一旦 `grants` 是空数组，`inArray(versions.id, [])` 这种写法在不同 ORM 版本下可能被优化掉，"
            "于是「这个成员什么都没被授权」悄悄变成了「这个成员不受限制」。"
            "修复时把这条边界写成了显式的第一行：空授权集直接返回 `RESEARCH_SOURCE_UNAVAILABLE`，"
            "而不是把空数组交给下游去猜。",
            "顺带澄清一个容易记混的类型事实：`DataLibrarySourceDetail`（`shared/data-library.interface.ts:89-92`）"
            "只有 `source` 和 `versions` 两个字段，`latestVersionId` 挂在 `DataLibrarySource` 上（同文件 `:63`）。"
            "所以「从 detail 上取 latestVersionId 拿到 undefined」这种说法在类型层面就不成立——"
            "真实缺陷是 SQL 的 join 条件本身只认最新版，加上过滤发生在 LIMIT 之后。",
        ],
        "eng_summary": (
            "记住这句话：**分页接口的权限过滤必须在 LIMIT 之前生效，否则它过滤的不是你要返回的集合**。"
            "「先查后筛」在无分页时只是浪费，在有分页时是功能错误。"
        ),
    },
    "slow_dives": [
        {
            "title": "为什么「空授权集」必须显式返回空，而不能让 SQL 自己处理？",
            "spoken_walkthrough": [
                "代码里有一行特别不起眼：`if (scope?.versionIds.length === 0) return { items: [], ... }`。"
                "为什么不直接让 `inArray(versions.id, [])` 去查？反正空数组也查不出东西。",
                "因为**「查不出东西」和「不限」在 SQL 里长得很像，但在语义上天差地别**。"
                "很多 ORM 或手写 SQL 会把「空数组条件」优化成「忽略这个条件」——"
                "`WHERE id IN ()` 在某些构造方式下会退化成 `WHERE TRUE`，"
                "于是一个「什么都没授权」的成员，突然能读到整个资料库。",
                "所以这里的选择是：**在进入 SQL 之前就短路返回**。这行代码的注释写得很准："
                "`An empty authorization set means \"nothing granted\", not \"unrestricted\".`",
                "这是一个通用的安全模式：**默认拒绝（deny by default）**。当「授权集为空」这种边界情况出现时，"
                "不要依赖下层组件的「合理推断」，要在这一层就明确地返回空。宁可多写一行 if，不要让语义交给运气。",
            ],
            "golden_quote": (
                "「空授权集必须在应用层短路返回空集，不能下推给 SQL 自行处理；"
                "因为『空 IN 子句』极易被优化成『无条件』，默认拒绝才是安全默认值。」"
            ),
        },
        {
            "title": "为什么授权要按「版本」而不是按「资料」？",
            "spoken_walkthrough": [
                "你会觉得奇怪：授权一份文档，为什么要精确到某个版本？直接授权「这份资料」不行吗？",
                "因为**资料是会变的**。同一份财报，v1 是原始抓取，v2 是修正了单位错误，v3 是补充了附注。"
                "如果只授权「资料」，那么资料一更新，之前基于 v1 写的结论就失去了可追溯性——"
                "你没法证明「当时我读到的是哪一版」。",
                "更关键的是**团队数据截止时间**。团队做研究时会冻结一个时间点，之后抓到的数据不算数（避免用未来信息作弊）。"
                "如果授权只到「资料」级，那么截止时间之后新抓的版本会自动进入授权范围，"
                "等于让团队偷看了未来数据。按版本授权 + `observedThrough` 才能把这条线划清楚。",
                "代价是复杂度：每次重新同步都要重新算授权集。但这是**可审计性**的必要成本——"
                "研究报告里的每一条引用都能追到「哪个版本的哪一段」，这在金融场景不是可选项。",
            ],
            "golden_quote": (
                "「授权必须精确到版本而不是资料，因为资料会更新、团队有数据截止时间；"
                "按资料授权等于让重新同步后的新版本自动获得权限，也等于允许偷看未来数据。」"
            ),
        },
        {
            "title": "为什么还要 `validateReferences` 再校验一次？SQL 不是已经过滤了吗？",
            "spoken_walkthrough": [
                "这是典型的「不信任自己的下游」问题。SQL 里已经有 `inArray(versions.id, scope.versionIds)` 了，"
                "为什么返回结果前还要再查一遍 `validateReferences`？",
                "因为**授权集和最终返回之间还隔着一层转换**。SQL 返回的是行，代码要把行映射成 `items`（含 excerpt、locator 等）。"
                "这个映射过程里如果有 bug，比如把 `version.id` 和 `source.id` 搞混了，就可能返回一个不在授权集里的引用。",
                "`validateReferences` 做的事很朴素：拿着返回的每个 `versionId`，"
                "重新按 `owner + deletedAt is null + enabled = true + versions.id in refs` 查一遍，确认它们真的存在且属于这个 owner。"
                "这是一次**独立的、用不同查询路径的复核**。",
                "这就是「纵深防御」在数据层的体现：不是不信任 SQL，而是不信任「SQL 到返回对象」这一段代码。"
                "代价是多一次查询，收益是任何映射 bug 都不会变成越权泄露。对于金融数据的检索，这个代价很值。",
            ],
            "golden_quote": (
                "「SQL 过滤之后仍要独立复核引用归属，因为『行到返回对象』的映射本身可能出错；"
                "纵深防御防的不是 SQL，是中间那段转换代码。」"
            ),
        },
    ],
    "tiny_code": {
        "real_files": [
            "server/modules/data-library/data-library.service.ts",
            "server/modules/research-tools/research-tools.service.ts",
        ],
        "intro": (
            "下面这段是 `search` 的核心。注意三件事：空集短路、join 条件随 scope 变化、"
            "`inArray` 和 `lte` 都在 `.where()` 里——也就是 LIMIT 之前。"
        ),
        "snippet": """const { scope } = options;
// 空授权集 = 什么都没授权，不是「不限」
if (scope?.versionIds.length === 0)
  return { items: [], asOf: new Date().toISOString(), truncated: false };

const rows = await this.db
  .select({ source: sourceMetadataColumns, version: versions })
  .from(sources)
  .innerJoin(versions, and(
    eq(versions.sourceId, sources.id),
    eq(versions.owner, owner),
    !scope || scope.latestOnly
      ? eq(versions.id, sources.latestVersionId)
      : undefined,
  ))
  .where(and(
    eq(sources.owner, owner),
    isNull(sources.deletedAt),
    eq(sources.enabled, true),
    match,
    scope ? inArray(versions.id, scope.versionIds) : undefined,
    scope?.observedThrough
      ? lte(versions.observedAt, scope.observedThrough)
      : undefined,
  ))
  .limit(q.limit + 1);""",
        "line_by_line": [
            ("if (scope?.versionIds.length === 0) return { items: [], ... }", "最关键的一行：空授权集在进 SQL 之前就返回空，杜绝「空 IN 变无条件」。"),
            ("!scope || scope.latestOnly ? eq(versions.id, sources.latestVersionId) : undefined", "没有 scope 或要求最新版时才 join 最新版；有精确 scope 时放开这个限制。"),
            ("scope ? inArray(versions.id, scope.versionIds) : undefined", "把授权集下推进 WHERE。这一句在 LIMIT 之前，所以过滤的是「要返回的集合」。"),
            ("scope?.observedThrough ? lte(versions.observedAt, ...) : undefined", "团队数据截止：截止之后抓的版本不算数，防止用未来信息。"),
            ("eq(versions.owner, owner)", "owner 隔离：连别人的版本都进不了结果集，这是第二道数据边界。"),
            ("isNull(sources.deletedAt) / eq(sources.enabled, true)", "软删除和停用的资料不参与检索，避免「删了还能被搜到」。"),
            (".limit(q.limit + 1)", "多取一条用来判断 truncated。因为前面的过滤已经生效，这个 truncated 描述的是授权集。"),
        ],
    },
    "recite_30s": (
        "资料库检索原来的问题是：SQL 只 join 每份资料的 `latestVersionId`，授权过滤放在 LIMIT 之后做。"
        "这导致两个后果：重新同步产生新版本后，成员被授权的旧版本查不到了；"
        "`truncated` 描述的是过滤前的集合，会说谎。"
        "还有一条边界：授权集为空时旧逻辑把空数组交给下游，语义上会从「什么都没授权」滑向「不受限制」。"
        "修法是把授权集作为 `scope.versionIds` 下推进 SQL 的 WHERE，在 LIMIT 之前生效；"
        "空授权集在应用层短路返回空，遵循默认拒绝；另外加一次 `validateReferences` 独立复核引用归属。"
    ),
    "followups": [
        {
            "q": "为什么 `truncated` 这个字段这么重要？它错了会怎样？",
            "why_ask": "考你知不知道「分页元数据说谎」在 AI Agent 场景下的实际危害。",
            "opening_line": "因为调用方是 Agent，它会根据 truncated 决定「要不要再查一轮」。",
            "points": [
                "`truncated: false` 意味着「你看到的就是全部」。如果这个判断错了，Agent 会认为已经查全，直接开始写报告。",
                "旧实现里 truncated 描述的是过滤前的集合，可能出现「truncated=false 但其实授权集里还有更多没返回」。",
                "后果不是报错，是**静默的结论偏差**——报告基于不完整的素材写出来，而且看起来完全正常。这比报错更危险。",
            ],
        },
        {
            "q": "如果团队有 500 个成员、每个成员授权 200 份文档，这个查询会不会很慢？",
            "why_ask": "考你有没有想过「授权集可能很大」这个规模化问题，以及索引设计。",
            "opening_line": "会有一个 IN 列表膨胀的问题，实际做法是靠索引和授权集规模控制来兜。",
            "points": [
                "`versions.id` 是主键，`inArray` 走的是索引扫描，单次查询在几百个 id 的量级是可接受的。",
                "真正的风险是授权集本身的计算成本：`listTeamSourceGrants` 要读整张 grant 表再在内存里三重交集。",
                "规模再大会需要把授权关系物化成表（比如 `member_visible_versions`），用 join 代替 IN 列表——这是明确的后续演进方向，当前没做。",
            ],
        },
        {
            "q": "`latestOnly` 这个开关为什么存在？直接总是精确版本不行吗？",
            "why_ask": "考你理解「个人场景」和「团队场景」的差异，不是所有调用方都有授权集。",
            "opening_line": "因为不是所有调用都有 scope——个人用户查自己的资料库时没有团队授权这回事。",
            "points": [
                "没有 scope 时（个人检索），语义是「查我自己的当前版本」，用 `latestVersionId` 是对的。",
                "有 scope 时（团队检索），语义是「查被授权的那些精确版本」，这时不能限制成最新版。",
                "`latestOnly: true` 是团队路径下的折中：仍然只取当前版本，但同时受 `versionIds` 约束，两者取交集。",
            ],
        },
        {
            "q": "`validateReferences` 多查一次，性能上值得吗？",
            "why_ask": "考你会不会做工程权衡，而不是无脑加校验。",
            "opening_line": "值得，因为这次查询是批量的、走主键的，成本远低于一次越权泄露的代价。",
            "points": [
                "它是一次 `inArray(versions.id, refs)` 的批量查询，不是 N+1，实测在毫秒级。",
                "它防的是「SQL 到返回对象」的映射 bug，这类 bug 用单元测试很难覆盖全，用运行时复核更可靠。",
                "如果将来结果集很大（比如 limit 上千），可以改成只在 debug 模式跑——但当前 limit 是几十的量级，没必要。",
            ],
        },
    ],
    "red_lines": [
        "没有实现「按资料授权 + 自动继承新版本」，当前是严格的按版本授权，重新同步后需要重新配置 grant。",
        "授权集的计算是在应用内存里做三重交集，没有物化成表，成员和文档数量很大时会成为瓶颈。",
        "`validateReferences` 只校验 owner 和存在性，不校验「这条引用是否在报告的允许范围内」——那是更上层的事。",
        "没有做检索结果的审计日志（谁在什么时候查了什么），只有授权判定。",
    ],
}
