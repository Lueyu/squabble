"""第 1 讲：启动迁移台账（E3）的教学数据。"""

SVG = """
<svg viewBox="0 0 900 300" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="启动迁移台账在系统中的位置">
  <defs>
    <marker id="a1" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto">
      <path d="M0,0 L10,4 L0,8 z" fill="#1d4ed8"/>
    </marker>
  </defs>
  <rect x="20" y="120" width="150" height="62" rx="12" fill="#eef4ff" stroke="#1d4ed8" stroke-width="2"/>
  <text x="95" y="146" text-anchor="middle" font-size="14" font-weight="700" fill="#17253a">Nest 启动</text>
  <text x="95" y="167" text-anchor="middle" font-size="12" fill="#55667d">main.ts → createDatabase</text>

  <rect x="215" y="105" width="190" height="92" rx="12" fill="#e8f6f2" stroke="#0f6251" stroke-width="2"/>
  <text x="310" y="130" text-anchor="middle" font-size="14" font-weight="700" fill="#0f6251">runStartupMigrations</text>
  <text x="310" y="151" text-anchor="middle" font-size="12" fill="#55667d">拿 pg_advisory_lock</text>
  <text x="310" y="170" text-anchor="middle" font-size="12" fill="#55667d">逐个比对台账</text>
  <text x="310" y="188" text-anchor="middle" font-size="12" fill="#55667d">只跑没记录的</text>

  <rect x="450" y="40" width="180" height="70" rx="12" fill="#fff8eb" stroke="#b45309" stroke-width="2"/>
  <text x="540" y="66" text-anchor="middle" font-size="13" font-weight="700" fill="#92400e">STARTUP_MIGRATIONS</text>
  <text x="540" y="87" text-anchor="middle" font-size="11.5" fill="#55667d">67 个文件名，顺序即顺序</text>
  <text x="540" y="103" text-anchor="middle" font-size="11.5" fill="#55667d">migration-runner.ts</text>

  <rect x="450" y="140" width="180" height="70" rx="12" fill="#f5f3ff" stroke="#6d28d9" stroke-width="2"/>
  <text x="540" y="166" text-anchor="middle" font-size="13" font-weight="700" fill="#3b0764">squabble_migrations</text>
  <text x="540" y="187" text-anchor="middle" font-size="11.5" fill="#55667d">name / checksum</text>
  <text x="540" y="203" text-anchor="middle" font-size="11.5" fill="#55667d">applied_by / duration_ms</text>

  <rect x="450" y="240" width="180" height="55" rx="12" fill="#f8fafc" stroke="#cbd5e1" stroke-width="2"/>
  <text x="540" y="264" text-anchor="middle" font-size="13" font-weight="700" fill="#17253a">scripts/db/*.sql</text>
  <text x="540" y="283" text-anchor="middle" font-size="11.5" fill="#55667d">真正干活的 SQL</text>

  <rect x="700" y="105" width="175" height="92" rx="12" fill="#fff1f2" stroke="#be123c" stroke-width="2"/>
  <text x="787" y="130" text-anchor="middle" font-size="13" font-weight="700" fill="#881337">三种结局</text>
  <text x="787" y="152" text-anchor="middle" font-size="11.5" fill="#55667d">跳过（已记账）</text>
  <text x="787" y="170" text-anchor="middle" font-size="11.5" fill="#55667d">执行（没记账）</text>
  <text x="787" y="188" text-anchor="middle" font-size="11.5" fill="#55667d">报错（文件变了）</text>

  <line x1="170" y1="151" x2="212" y2="151" stroke="#1d4ed8" stroke-width="2" marker-end="url(#a1)"/>
  <line x1="405" y1="140" x2="447" y2="80" stroke="#b45309" stroke-width="2" marker-end="url(#a1)"/>
  <line x1="405" y1="155" x2="447" y2="170" stroke="#6d28d9" stroke-width="2" marker-end="url(#a1)"/>
  <line x1="540" y1="210" x2="540" y2="237" stroke="#94a3b8" stroke-width="2" marker-end="url(#a1)"/>
  <line x1="405" y1="180" x2="697" y2="151" stroke="#be123c" stroke-width="2" marker-end="url(#a1)"/>
</svg>
"""

SPEC = {
    "id": "01-migration-ledger",
    "group": "第 0 波 · 地基与止血",
    "priority": "P0",
    "title": "启动迁移台账：让数据库升级只发生一次",
    "meta_note": "KNOWN_ISSUES E3 · migration-runner.ts",
    "one_line_soul": "每次启动都重放全部 SQL 的「无脑重播」，换成了「先查账本、只补欠账、账对不上就罢工」的**有据可查升级**。",
    "reassurance": (
        "这讲不考你写 SQL，考的是你有没有「状态」这个概念。你就想：一个没有记账习惯的会计，"
        "每天上班第一件事是把去年所有凭证重抄一遍——迟早把自己抄乱。这一讲就是把账本补上。"
        "听完你会明白为什么几乎所有生产系统都要一张 `migrations` 表，以及为什么它必须带校验和。"
    ),
    "map_position": (
        "它在**服务启动的最早阶段**，比任何业务模块都早：`main.ts` 建数据库连接时调用 "
        "`runStartupMigrations`，跑完才轮到 Nest 装配 Controller 和 Service。它下面压着 67 个 `.sql` 文件，"
        "上面顶着整张数据库的当前形态。这一层塌了，后面所有业务都会在错误表结构上运行。"
    ),
    "svg_diagram": SVG,
    "diagram_caption": "图 1-1　启动迁移台账的四条边：清单给顺序、账本给进度、SQL 干活、三种结局收场。",
    "jargon_dict": [
        ("迁移（migration）", "人话就是：一条「把数据库从旧样子改成新样子」的 SQL 脚本，比如加一列、建一张表。"),
        ("幂等（idempotent）", "人话就是：同一件事做一遍和做十遍，结果一样。`CREATE TABLE IF NOT EXISTS` 就是幂等的。"),
        ("台账 / 账本（ledger）", "人话就是：一本记录「哪些活儿已经干过了」的登记册，防止重复干。"),
        ("校验和（checksum）", "人话就是：给文件内容算一个指纹。内容改一个字，指纹就全变。"),
        ("advisory lock（咨询锁）", "人话就是：数据库提供的一把「排队号牌」，谁先拿到谁先干，别人在门口等着，不是锁表。"),
        ("重放（replay）", "人话就是：把之前跑过的脚本再跑一遍。没账本的系统每次启动都在重放。"),
        ("漂移（drift）", "人话就是：账本上记的是 A 版本，磁盘上的文件却被人偷偷改成了 B 版本。"),
    ],
    "core_triple": {
        "metaphor": (
            "把启动迁移想成**小区物业的年度检修**。老物业没有台账，每次换班都把所有住户的门锁重新装一遍——"
            "装到第三年，有户人家的门框已经被螺丝拧烂了。新物业进门先翻**检修登记本**：登记本上说 3 号楼去年换过锁，"
            "那就跳过；说 5 号楼没记录，那就去换；最狠的是——登记本上写的是「A 型锁」，现场一看装的是「B 型锁」，"
            "立刻停工上报，因为有人偷偷改过施工图。这本登记本，就是 `squabble_migrations` 表。"
        ),
        "story": [
            "旧代码长这样：`for (const name of [...67 个文件名]) { 读文件; 执行; }`。没有 if，没有查询，"
            "**每次启动无条件全跑一遍**。表结构类的语句因为写了 `IF NOT EXISTS` 所以看不出问题，"
            "但里面混着数据修正语句。",
            "`42_user_strategy_runtime.sql` 里有一句 `UPDATE investment_policies SET status = 'paused', revision = revision + 1`。"
            "它的本意是「把旧版遗留的运行中策略暂停掉」，只在升级那一次该生效。结果每次重启，"
            "所有符合条件的策略 `revision` 就 +1 一次。用户看到的是：策略莫名其妙被暂停，版本号一直涨，"
            "而且怎么改都改不回来——因为下次启动又给你 +1。",
            "更阴的是第二个坑：某天有人修了个 SQL 的笔误，直接改了这个文件。生产上早就跑过了，"
            "于是新代码启动时又把「改过的」SQL 跑了一遍，在已经有数据的表上执行了本该只对新库执行的语句。"
            "没有任何机制能发现「这个文件跟上个月跑的不是同一份」。",
        ],
        "eng_summary": (
            "记住这句话：**迁移系统的本质不是「执行 SQL」，而是「维护一个可验证的已执行状态」**。"
            "清单管顺序，账本管进度，校验和管完整性，咨询锁管并发——四样缺一，升级就不可重复、不可审计。"
        ),
    },
    "slow_dives": [
        {
            "title": "为什么「先写账本」和「先执行」的顺序不能反？",
            "spoken_walkthrough": [
                "你可能第一反应：当然是先执行 SQL，成功了再记账啊，失败就不记，多合理。",
                "但注意啊，重点来了——如果**先执行、后记账**，而进程恰好在两者之间被 kill（容器 OOM、发布滚动重启、机器掉电），"
                "那么 SQL 已经生效，账本上却没有这条记录。下次启动一看「没记录」，又跑一遍。"
                "对于 `CREATE TABLE IF NOT EXISTS` 无所谓，但对于 `UPDATE ... revision + 1` 就是重复扣款。",
                "反过来，如果**先记账、后执行**，进程在中间挂掉，账本说有、实际没跑，那就是「欠账不补」，"
                "表结构缺一块，业务直接 500。",
                "所以真正的答案是：**两件事必须在同一个事务里**。代码里是 `await sql.begin(async (tx) => { await tx.unsafe(migration.sql); await tx\\`INSERT INTO ...\\`; })`——"
                "SQL 和记账共用一个 `tx`，要么都成、要么都回滚。数据库事务在这里不是「顺手用一下」，"
                "它是这套机制唯一能自洽的支点。",
            ],
            "golden_quote": (
                "「迁移的执行和记账必须同事务，因为进程可以在任意指令处死亡；"
                "分两次提交就等于允许出现『改了库没记账』或『记了账没改库』两种不可能自愈的状态。」"
            ),
        },
        {
            "title": "为什么已有数据库第一次接入台账，不能「补跑一遍」？",
            "spoken_walkthrough": [
                "这是最反直觉的一处。你想想上线场景：老系统跑了一年，库里什么表都有，就是没有 `squabble_migrations` 这张表。"
                "新版本部署上去，台账是空的。这时候如果老老实实「台账空 → 那就全跑一遍」，会怎样？",
                "会炸。因为那 67 个文件里有大量 `ALTER TABLE ADD COLUMN`（虽然有 IF NOT EXISTS 兜着），"
                "还有数据修正语句——它们会在**已经修正过的数据上再修正一次**。",
                "所以代码里有个专门的判断：`const legacySchema = byName.size === 0 && (await hasBaseSchema(sql))`。"
                "翻译成人话：**账本是空的，但业务表已经存在 → 这是个老库**。这时候走 `adoptLegacy`："
                "把 67 个文件全部**登记为「已采用」但一条都不执行**，只算校验和。",
                "这相当于物业接手老小区时，不重新装锁，而是先做一遍全面勘察，把「现状」登记成基准。"
                "从此以后，账本只对**新增**的文件生效。这个分支是整个迁移器里最容易被写漏、也最容易在生产上炸库的地方。",
            ],
            "golden_quote": (
                "「空账本 + 非空业务表 = 老库接管，只能『登记现状』不能『重放历史』；"
                "否则升级动作会在已经升级过的数据上二次生效。」"
            ),
        },
        {
            "title": "为什么校验和要在「启动时」检查，而不是在 CI 里检查？",
            "spoken_walkthrough": [
                "有人会问：CI 里跑一下 lint 不就行了，干嘛每次启动都算 sha256，多浪费。",
                "因为 CI 管不住两件事。第一，**CI 检查的是代码，不是数据库**。CI 里没有生产库，"
                "它不知道生产上到底跑过哪些文件、跑的是哪个版本。第二，**改文件的可能不是代码提交**，"
                "而是运维手工 `psql -f` 执行过一次热修——这种情况 CI 完全看不见。",
                "只有启动时，代码（文件内容）和数据库（账本记录）**同时在场**，才能做这个比对。"
                "`if (known !== null && known !== migration.checksum) throw new MigrationDriftError(...)` "
                "这一行就是那道闸门：宁可启动失败、服务起不来，也不能带着一个「不知道被谁改过」的数据库继续跑。",
                "这就是所谓的 **fail fast（快速失败）**：让问题在启动的 3 秒内暴露，而不是在三天后某笔数据算错时才发现。",
            ],
            "golden_quote": (
                "「校验和必须在启动时比，因为只有那一刻代码和数据库状态同时在场；"
                "CI 只能验证代码一致，验证不了『生产库跑过哪个版本』。」"
            ),
        },
    ],
    "tiny_code": {
        "real_files": [
            "server/common/platform/migration-runner.ts",
            "scripts/db/02_migration_ledger.sql",
        ],
        "intro": (
            "下面这段是迁移器的主循环，去掉错误分支后大约 20 行。它同时体现了「查账 → 比对 → 同事务执行」三件事，"
            "是整个 E3 修复的心脏。"
        ),
        "snippet": """for (const migration of migrations) {
  const known = byName.get(migration.name);
  if (known !== undefined) {
    if (known !== null && known !== migration.checksum) {
      throw new MigrationDriftError(migration.name, known, migration.checksum);
    }
    skipped.push(migration.name);
    continue;
  }
  const startedAt = Date.now();
  await sql.begin(async (tx) => {
    await tx.unsafe(migration.sql);
    await tx`INSERT INTO ${tx(MIGRATION_LEDGER)}
      (name, checksum, applied_by, duration_ms, applied_at)
      VALUES (${migration.name}, ${migration.checksum}, ${appliedBy},
              ${Date.now() - startedAt}, ${now().toISOString()}::timestamptz)
      ON CONFLICT (name) DO NOTHING`;
  });
  applied.push(migration.name);
}""",
        "line_by_line": [
            ("for (const migration of migrations)", "按 STARTUP_MIGRATIONS 的书写顺序一个个来，顺序就是依赖顺序，不做拓扑排序。"),
            ("const known = byName.get(migration.name)", "先翻账本：这个名字有没有记录？byName 是启动时一次性把台账读进内存的 Map。"),
            ("if (known !== undefined)", "有记录 → 说明跑过，进跳过分支；没记录 → 往下走去执行。"),
            ("if (known !== null && known !== migration.checksum)", "账本上有指纹，且和磁盘文件算出来的不一致 → 文件被人改过，直接抛错停工。"),
            ("throw new MigrationDriftError(...)", "宁可服务起不来，也不带着来路不明的库继续跑。这就是 fail fast。"),
            ("skipped.push(migration.name); continue;", "跳过也要记一笔（只是内存里的统计），方便日志里看清楚这次跳过了哪些。"),
            ("await sql.begin(async (tx) => {", "关键：开一个事务。下面两件事要么都成、要么都回滚。"),
            ("await tx.unsafe(migration.sql);", "在事务里执行真正的 SQL 文件内容。unsafe 表示原样执行，不做参数化。"),
            ("INSERT INTO ... ON CONFLICT (name) DO NOTHING", "同事务内记账。ON CONFLICT 兜住极端并发下的重复插入。"),
            ("duration_ms: Date.now() - startedAt", "顺手记下这条迁移跑了多久，以后排查「启动为什么慢」有据可查。"),
        ],
    },
    "recite_30s": (
        "启动迁移这块，原来的问题是每次启动无条件重放全部 67 个 SQL，没有账本，所以数据修正语句会反复生效，"
        "而且文件被人改过也发现不了。我们的做法是加一张 `squabble_migrations` 台账，记名字和 sha256 校验和。"
        "启动时先拿 advisory lock 保证只有一个实例在跑，然后逐个比对：账本有且指纹一致就跳过，没记录就在事务里执行 SQL 并记账，"
        "指纹不一致就抛错让启动失败。老库接管时只登记不重放，避免在已升级的数据上二次生效。"
    ),
    "followups": [
        {
            "q": "为什么不用现成的迁移框架，比如 Flyway、Prisma Migrate 或 Knex？",
            "why_ask": "考你是不是「见框架就上」，还是真的理解这套机制的最小必要构件。",
            "opening_line": "我先说结论：这个项目的部署形态是「单容器 + 自托管」，引入外部迁移工具会带来额外的运行时依赖和版本耦合。",
            "points": [
                "这套机制的核心只有四样：有序清单、台账表、校验和、咨询锁。四样加起来不到 200 行，没有黑盒。",
                "自研的好处是 SQL 文件就是纯 SQL，DBA 可以直接审、可以直接手工执行，不依赖任何工具链。",
                "代价是要自己维护，所以必须有集成测试覆盖「全新安装」「增量升级」「并发启动」「文件漂移」四条路径——这四条我都有测试。",
            ],
        },
        {
            "q": "advisory lock 和普通的行锁、表锁有什么区别？为什么选它？",
            "why_ask": "考你对 Postgres 锁模型的真实理解，很多人只会说「加锁」但说不清锁在哪。",
            "opening_line": "关键区别是：advisory lock 锁的不是数据行，而是一个由应用自己约定的整数键。",
            "points": [
                "行锁和表锁要求「先有一行数据或一张表」才能锁，而迁移启动时可能连表都还没有，锁无可锁。",
                "advisory lock 是会话级的，`pg_advisory_lock(key)` 拿不到就阻塞等待，`pg_advisory_unlock(key)` 释放，正好匹配「多个实例同时启动、只让一个干活」的场景。",
                "它不会阻塞业务查询，因为它不锁任何业务对象——这是它比 `LOCK TABLE` 更合适的地方。",
            ],
        },
        {
            "q": "如果两个实例同时启动，第二个会一直等着吗？会不会超时？",
            "why_ask": "考你有没有想过「锁等待」这个副作用，以及分布式启动的实际行为。",
            "opening_line": "会等，而且这是刻意的——第二个实例等第一个跑完，然后发现账本已经齐了，直接跳过。",
            "points": [
                "`pg_advisory_lock` 是阻塞式获取，没有超时参数，所以第二个实例会一直排队到第一个释放。",
                "由于第一个实例跑完后账本已完整，第二个实例醒来后所有迁移都命中「已记录」，实际只花几毫秒。",
                "风险是如果第一个实例卡死，第二个会一直等。生产上通常配合容器启动超时（healthcheck / startupProbe）来兜底，而不是在锁上加超时。",
            ],
        },
        {
            "q": "校验和用的是文件原文的 sha256，那如果只是加了一行注释呢？",
            "why_ask": "考你知不知道「校验和太严格」带来的运维摩擦，这是真实落地时必然被问到的问题。",
            "opening_line": "加注释也会变指纹，也会触发 MigrationDriftError——这是有意的严格，不是 bug。",
            "points": [
                "因为校验和算的是文件字节内容，注释也是字节，所以任何改动都会变。",
                "这样设计的理由是：一旦允许「小改动不算」，就要定义什么叫小，而定义本身就是漏洞——有人会往注释里塞 SQL。",
                "正确的做法是「新增一个迁移文件去改」，而不是回头改已执行的文件。这也是所有迁移框架的通用纪律。",
            ],
        },
    ],
    "red_lines": [
        "这套台账是**自研**的，不是 Flyway / Prisma Migrate / Knex，面试时不要说成用了某个现成框架。",
        "它只覆盖**启动迁移**（`STARTUP_MIGRATIONS` 里的 67 个文件），基础 schema `01_schema.sql` 是单独执行并单独记账的，不是同一批。",
        "没有实现「回滚 / down 迁移」，只有向前。项目里也没有 `migrate:down` 这类命令，别说有。",
        "没有做迁移的依赖拓扑排序，顺序完全靠清单里手写的先后。",
    ],
}
