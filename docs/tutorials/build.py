"""构建第 0 波教程包：HTML 图文 + Markdown 学习指南。

运行：
    python docs/tutorials/build.py

产物：
    docs/tutorials/*.html        每讲一页 + index.html 目录
    docs/STUDY_GUIDE.md          纯文本学习指南（人类阅读用）
    docs/tutorials/careerpilot-qa.md  CareerPilot 资料库导入用的问答体（单独生成，见 build_careerpilot_md）

依赖本机 tech-tutor 技能自带的渲染器，零第三方包。
"""

from __future__ import annotations

import importlib.util
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
SKILL_RESOURCES = Path.home() / ".agents" / "skills" / "tech-tutor" / "resources"

if str(SKILL_RESOURCES) not in sys.path:
    sys.path.insert(0, str(SKILL_RESOURCES))

from html_renderer_template import build_tutorial_pack, verify_html_pack  # noqa: E402

PROJECT_TITLE = "Squabble 第 0 波 · 地基与止血（五讲精讲）"

PACK_SOUL = (
    "这五讲回答同一个问题：**一个会花钱、会调外部模型、进程随时可能死掉的服务，"
    "怎样才算「可信」**。四个局部修复（迁移台账、MCP 越权、检索授权、结构化日志）"
    "加一份全局总纲（四条核心链路），每一处改动背后都是同一条纪律："
    "先落库再产生副作用，权限在数据层生效，日志必须能被机器聚合。"
)

PACK_REASSURANCE = (
    "这五讲不需要你背任何 API。每一讲都是「一个真实 bug → 为什么它必然发生 → 修法背后的通用原则」。"
    "如果某一讲听不下去，只读它的「30 秒面试背诵版」和「必考追问」，你也能在面试里讲出结构。"
    "真正的目标不是记住这些行号，而是养成一个习惯：**写任何带 limit 的查询、任何发外部请求的路径时，"
    "先问一句「这一步挂了会怎样」**。"
)

ROADMAP_SVG = """
<svg viewBox="0 0 900 250" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="第 0 波五讲在全系统中的位置">
  <defs>
    <marker id="rm" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto">
      <path d="M0,0 L10,4 L0,8 z" fill="#1d4ed8"/>
    </marker>
  </defs>

  <rect x="16" y="86" width="150" height="80" rx="12" fill="#eef4ff" stroke="#1d4ed8" stroke-width="2"/>
  <text x="91" y="112" text-anchor="middle" font-size="12.5" font-weight="700" fill="#17253a">入口层</text>
  <text x="91" y="132" text-anchor="middle" font-size="10.5" fill="#55667d">第 4 讲 结构化日志</text>
  <text x="91" y="150" text-anchor="middle" font-size="10" fill="#0f6251">trace_id 贯穿全链</text>

  <rect x="196" y="86" width="150" height="80" rx="12" fill="#fff8eb" stroke="#b45309" stroke-width="2"/>
  <text x="271" y="112" text-anchor="middle" font-size="12.5" font-weight="700" fill="#92400e">数据地基</text>
  <text x="271" y="132" text-anchor="middle" font-size="10.5" fill="#55667d">第 1 讲 迁移台账</text>
  <text x="271" y="150" text-anchor="middle" font-size="10" fill="#0f6251">升级只发生一次</text>

  <rect x="376" y="26" width="170" height="80" rx="12" fill="#fff1f2" stroke="#be123c" stroke-width="2"/>
  <text x="461" y="52" text-anchor="middle" font-size="12.5" font-weight="700" fill="#881337">边界一：入站</text>
  <text x="461" y="72" text-anchor="middle" font-size="10.5" fill="#55667d">第 2 讲 MCP 越权</text>
  <text x="461" y="90" text-anchor="middle" font-size="10" fill="#881337">只读会话不能写实仓</text>

  <rect x="376" y="146" width="170" height="80" rx="12" fill="#f5f3ff" stroke="#6d28d9" stroke-width="2"/>
  <text x="461" y="172" text-anchor="middle" font-size="12.5" font-weight="700" fill="#3b0764">边界二：出站</text>
  <text x="461" y="192" text-anchor="middle" font-size="10.5" fill="#55667d">第 3 讲 检索授权</text>
  <text x="461" y="210" text-anchor="middle" font-size="10" fill="#3b0764">权限下推进 WHERE</text>

  <rect x="586" y="86" width="180" height="80" rx="12" fill="#e8f6f2" stroke="#0f6251" stroke-width="2"/>
  <text x="676" y="112" text-anchor="middle" font-size="12.5" font-weight="700" fill="#0f6251">全局总纲</text>
  <text x="676" y="132" text-anchor="middle" font-size="10.5" fill="#55667d">第 5 讲 四条核心链路</text>
  <text x="676" y="150" text-anchor="middle" font-size="10" fill="#0f6251">先落库，再做副作用</text>

  <rect x="796" y="86" width="88" height="80" rx="12" fill="#f8fafc" stroke="#475569" stroke-width="2"/>
  <text x="840" y="112" text-anchor="middle" font-size="12.5" font-weight="700" fill="#1e293b">下一波</text>
  <text x="840" y="132" text-anchor="middle" font-size="10" fill="#55667d">可观测性</text>
  <text x="840" y="150" text-anchor="middle" font-size="10" fill="#55667d">/metrics · OTel</text>

  <line x1="169" y1="126" x2="193" y2="126" stroke="#1d4ed8" stroke-width="2" marker-end="url(#rm)"/>
  <line x1="349" y1="118" x2="373" y2="80" stroke="#1d4ed8" stroke-width="2" marker-end="url(#rm)"/>
  <line x1="349" y1="134" x2="373" y2="176" stroke="#1d4ed8" stroke-width="2" marker-end="url(#rm)"/>
  <line x1="549" y1="70" x2="583" y2="110" stroke="#1d4ed8" stroke-width="2" marker-end="url(#rm)"/>
  <line x1="549" y1="182" x2="583" y2="142" stroke="#1d4ed8" stroke-width="2" marker-end="url(#rm)"/>
  <line x1="769" y1="126" x2="793" y2="126" stroke="#1d4ed8" stroke-width="2" marker-end="url(#rm)"/>
</svg>
"""

ROADMAP_CAPTION = "图 0-1　第 0 波五讲的位置：入口、地基、两条数据边界，加一份全局总纲。"


def load_specs() -> list[dict]:
    """按编号顺序加载五讲的教学数据。"""
    specs: list[dict] = []
    for name in ("_data_01", "_data_02", "_data_03", "_data_04", "_data_05"):
        path = HERE / f"{name}.py"
        module_spec = importlib.util.spec_from_file_location(name, path)
        if module_spec is None or module_spec.loader is None:
            raise RuntimeError(f"cannot load {path}")
        module = importlib.util.module_from_spec(module_spec)
        module_spec.loader.exec_module(module)
        specs.append(module.SPEC)
    return specs


def build_html(specs: list[dict]) -> list[Path]:
    return build_tutorial_pack(
        specs=specs,
        output_dir=HERE,
        project_title=PROJECT_TITLE,
        pack_soul=PACK_SOUL,
        pack_reassurance=PACK_REASSURANCE,
        md_path=REPO / "docs" / "STUDY_GUIDE.md",
        roadmap_svg=ROADMAP_SVG,
        roadmap_caption=ROADMAP_CAPTION,
    )


def prettier_command() -> list[str] | None:
    """Locate Prettier without relying on `npx`.

    `npx` re-resolves the package from the network/cache and failed inside the
    Git Bash subprocess with MODULE_NOT_FOUND. Driving the repo-local install
    directly is both faster and offline-safe.
    """
    script = REPO / "node_modules" / "prettier" / "bin" / "prettier.cjs"
    node = shutil.which("node")
    if script.is_file() and node:
        return [node, str(script)]
    exe = REPO / "node_modules" / ".bin" / "prettier"
    if exe.is_file():
        return [str(exe)]
    return None


def normalize_markdown(path: Path) -> None:
    """Run Prettier over the generated Markdown so `prettier --check` stays green.

    The renderer emits `*emphasis*` and tighter list spacing; Prettier rewrites
    both. Formatting the output here keeps the build idempotent instead of
    leaving the repo in a state where CI flags the file the build just wrote.
    """
    command = prettier_command()
    if command is None:
        print("warning: prettier not installed, skipping format of generated Markdown")
        return
    result = subprocess.run(
        [*command, "--write", str(path)],
        cwd=REPO,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(f"prettier failed on {path}: {result.stderr.strip()}")


def main() -> int:
    specs = load_specs()
    written = build_html(specs)
    for path in written:
        print(f"wrote {path.relative_to(REPO)}")
    normalize_markdown(REPO / "docs" / "STUDY_GUIDE.md")
    pages = verify_html_pack(HERE)
    print(f"verify_html_pack: {pages} pages OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
