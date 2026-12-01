# Squabble Local Companion CLI (`agent/`)

An **optional local companion CLI scaffold (~730 lines of Python)** for local connectivity checks, append-only JSONL checkpoint logging, and authenticated HTTP bridging to the Squabble NestJS webapp ([`../`](../)).

> **Scope boundary:** Production-grade controlled tool loops, durable step/invocation state machines, transactional budget reservations, and HITL external-write approvals are **not** implemented here — they live server-side in [`../server/modules/research-runtime/`](../server/modules/research-runtime/) (see [`../docs/adr/0001-custom-durable-tool-loop.md`](../docs/adr/0001-custom-durable-tool-loop.md)). Starting or running the Squabble webapp does not require this directory.

The CLI never connects to PostgreSQL directly. Any business read goes through the webapp's HTTP API (`GET /api/quote/batch` or `GET /openapi/agent-gateway/holdings` with `x-agent-token`), keeping the NestJS server as the sole authority for authentication, ownership, and ledgers.

## What is actually implemented here

- **Typer CLI (`agent`)**: `agent init`, `agent health`, `agent quote`, `agent holdings`, and `agent modelping`
- **Webapp HTTP bridge (`runtime/webapp_client.py`)**: synchronous `httpx` + `tenacity` client with 5xx/transport retry and mockable transport for offline tests
- **Local JSONL checkpoint helper (`runtime/checkpoint.py`)**: append-only per-run event log and pure replay helper under `agent/data/checkpoints/`
- **Minimal model connectivity probe (`models/openai_compatible.py`)**: single-turn `ping` over an OpenAI-compatible endpoint (`flash` / `pro` tiers)

## Quick start

Requires Python 3.11+ and [uv](https://docs.astral.sh/uv/) (developed on 3.12).

```bash
uv sync --project agent                 # create .venv and install dependencies
cp agent/.env.example agent/.env        # optional: fill in local gateway / model keys
uv run --project agent agent init       # verify resolved local settings (keys masked)
uv run --project agent agent health     # probe webapp reachability via /api/quote/batch
uv run --project agent agent quote AAPL # fetch a quote through the webapp
uv run --project agent pytest agent/tests -q # run the offline test suite (no real network)
```

## Layout

```text
agent/
├── src/agent_core/
│   ├── cli.py                     # Typer CLI: init / health / quote / holdings / modelping
│   ├── config.py                  # pydantic-settings loaded from environment / .env
│   ├── logging_conf.py            # structured logging setup
│   ├── models/
│   │   └── openai_compatible.py   # single-request model connectivity ping (flash / pro)
│   ├── runtime/
│   │   ├── checkpoint.py          # local append-only JSONL event log and replay helper
│   │   └── webapp_client.py       # HTTP bridge to the NestJS webapp
│   └── tools/
│       └── __init__.py            # empty placeholder (production tools live in server/)
├── tests/
│   ├── test_checkpoint.py         # offline JSONL checkpoint & replay tests
│   ├── test_models.py             # offline OpenAI-compatible ping tests
│   └── test_smoke.py              # offline config & WebappClient mock-transport tests
├── data/checkpoints/              # local JSONL logs (git-ignored except .gitkeep)
├── .env.example                   # environment template
└── pyproject.toml
```

## Configuration

Values read by `agent_core.config.Settings` (from environment variables or `agent/.env`; secrets are git-ignored):

| Variable | Purpose |
|---|---|
| `WEBAPP_BASE_URL` | Base URL of the NestJS webapp (default `http://localhost:3000`) |
| `WEBAPP_AGENT_TOKEN` | Shared secret sent as `x-agent-token` to `/openapi/agent-gateway/*` |
| `WEBAPP_DEFAULT_USER_ID` | Optional user id sent as `x-agent-user-id` in local development |
| `MODEL_BASE_URL` | OpenAI-compatible base URL used by `agent modelping` |
| `DEFAULT_TIER` | Default tier for `modelping` (`flash` or `pro`) |
| `FLASH_API_KEY` / `FLASH_MODEL` | API key and model id for the `flash` tier |
| `PRO_API_KEY` / `PRO_MODEL` | API key and model id for the `pro` tier |
| `CHECKPOINT_DIR` | Directory for local JSONL event logs (default `data/checkpoints`) |
| `LOG_LEVEL` | Logging level (default `INFO`) |

## License

MIT
