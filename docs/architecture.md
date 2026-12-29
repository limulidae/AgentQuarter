# Architecture & development

[← Back to README](../README.md) · [繁體中文](architecture.zh-TW.md)

## For developers

Agent Quarter turns a group of AI agents into a company: a polished 3D office (multiple floors, department pods, live employee status), a complete org chart (you → chief of staff → department leads → staff), and per-employee model assignment — commercial CLIs (Claude Code, Grok Build (formerly Cursor), Antigravity, Gemini CLI, Muse Code, Codex, GitHub Copilot), OpenCode, or your company's internal OpenAI-compatible endpoint. Employees proactively patrol (email, GitHub issues, bug systems, code review, news), and outward actions (sending mail, commenting, merging, printing) wait in an approval queue.

Design premise: **runs locally, no Docker / VM required** — just Node ≥ 20 and the agent CLIs you want to use. The server binds to `127.0.0.1` only.

### Quick start (terminal)

```bash
npm install
npm run build
npm start
# open http://127.0.0.1:4600
```

The `start.bat` / `start.command` / `start.sh` scripts do exactly this
(check Node ≥ 20, install when dependencies changed since the last
install, build when the source changed since the last build) and open the
browser once the server answers. Set `AQ_NO_OPEN=1` to skip opening the
browser (and the press-Enter pause on failure) — that is how CI smoke-tests
`start.bat` on Windows and `start.command` on macOS.

Development mode (frontend hot reload, API + WebSocket proxied to port 4600; `npm run dev` sets `AQ_DEV=1` via cross-env so the Origin guard allows the Vite origin — production `npm start` does not):

```bash
npm run dev        # terminal 1: backend
npm run dev:web    # terminal 2: frontend at http://127.0.0.1:5173
```

On first start, a seed company is created: 3 floors, 9 departments, 20 employees. The UI is English by default with a Traditional Chinese switcher in the header (persisted locally). The seed company is English too; set `AQ_LOCALE=zh-TW` before first start for a Traditional Chinese seed. Existing data is never rewritten by locale changes. Several seed employees use the mock adapter, so you can dispatch tasks and see the whole flow with no API keys. Switch an employee's model to a real runtime to start real work.

### First-run setup API

The setup wizard is backed by local API endpoints (same Origin/Host guard and access token as every `/api/*` route):

| Endpoint                         | What it does                                                                                                                                                                                                                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/setup/status`          | `{ configured, demo, hasRealService, provider?, model?, keyMasked?, companyName? }` — the key is only ever shown as its last 4 characters                                                                                                                                                                                                |
| `POST /api/setup/save`           | Save provider (`openai` / `anthropic` / `gemini` / `openrouter` / `custom` / `cli` / `demo`), key, base URL, and model. The key is written only to `config.local.json` (mode `0600` where supported), never to `data/state.json` or the export. Creates/updates the `setup-model` catalog entry and moves mock-default employees onto it |
| `POST /api/setup/test`           | Tiny chat-completion probe (works with an unsaved key); returns `{ ok }` or a plain-language error                                                                                                                                                                                                                                       |
| `POST /api/setup/apply-template` | Replace the org with a starter template (`solo` / `small-business` / `newsroom` / `software` / `blank`) and set the company name; model catalog is kept, active tasks block the replace                                                                                                                                                  |
| `DELETE /api/setup/key`          | Remove the stored key; setup becomes unconfigured and setup-model employees return to mock                                                                                                                                                                                                                                               |

Anthropic and Gemini are reached through their OpenAI-compatible endpoints
(`https://api.anthropic.com/v1`, `https://generativelanguage.googleapis.com/v1beta/openai`);
OpenAI uses `https://api.openai.com/v1` and OpenRouter `https://openrouter.ai/api/v1`.
A custom base URL can override any of them (e.g. a company-internal endpoint).

## Who runs the AI

The office never starts a subscription's program for a task itself.
Everything it asks of a signed-in AI goes through one module,
`server/ai`, which has two ways behind it:

|                               | [AnyOwl](anyowl.md)                                                    | [Paseo](paseo.md)                                                         |
| ----------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Runs                          | Claude Code, Codex                                                     | Grok Build, Antigravity, Gemini CLI, GitHub Copilot, OpenCode, Muse Code  |
| Is                            | The person's own program, installed and allowed once                   | Bundled, supervised by the office, started only when one of these is used |
| Who decides what an AI may do | The person, on AnyOwl's page                                           | The office's draft policy and each program's own modes                    |
| Reached at                    | `127.0.0.1`, with a proof that it is the person's AnyOwl and one token | `127.0.0.1` on a free port, with a generated password                     |

The office keeps all policy: approvals, round caps, task tiers,
verification rules, reviewers and budget caps. Demo and API-key
brains stay in the main program, because they need no sign-in.

From elsewhere, you use the office itself (pair a phone, or your own
tunnel). AnyOwl is never reachable from outside. For the AIs that run
through Paseo, its relay can be switched on; see [paseo.md](paseo.md).

## Architecture

```
shared/types.ts     Types shared by frontend and backend
server/
  index.ts          Fastify API (127.0.0.1 only) + static frontend
  dispatch.ts       Dispatch, approvals, fallback, status updates
  routing.ts        Model routing and policy (allowlists / confidential / department rules)
  adapters.ts       Prompts and brain dispatch: mock/API here, signed-in AI through ai/
  ai/index.ts       The one place that knows what runs a signed-in AI
  ai/anyowl.ts      AnyOwl: connecting, questions, stopping, conversations
  ai/paseo.ts       The bundled Paseo daemon, for the AIs that AnyOwl has no way for yet
  workFolders.ts    Moves the employees' folders out of the data folder
  scheduler.ts      Cron routines
  store.ts          JSON file store (data/state.json)
  seed.ts           Seed company (3 floors, 9 departments, 20 employees)
  config.ts         Local config and workspace allowlist
  security.ts       Origin/Host guard for the API and WebSocket
  setup.ts          First-run wizard: key storage, connection test, starter templates
src/
  App.tsx           Office / org chart / tasks / routines / approvals / models / organization
  Office3D.tsx      Three.js 3D office (floor switcher, department pods, employee status)
tests/              Unit + end-to-end tests (anyowl-real.mjs tries the real AnyOwl and AI programs)
```

The frontend receives live state over WebSocket and only polls (15s) while disconnected.

## Tests

```bash
npm test           # unit tests
npm run typecheck
npm run build
```

## MVP limitations (honest version)

- Storage is a JSON file — fine for one person on one machine. Concurrent multi-user editing and large task history need SQLite (the `store.ts` interface is isolated; roadmap uses `node:sqlite`, no native dependencies).
- Subscription brains keep one continuing conversation per employee, but there is no token-by-token streaming view in the office; employee status is idle / working / waiting / error.
- For the AIs that run through Paseo, draft restrictions are best-effort (each program's plan/read-only mode + tool policy), not a sandbox — see [paseo.md](paseo.md).
- No login system — security relies on localhost binding, the Origin/Host guard, and the optional token. Do not expose the port to your LAN or the public internet. See [SECURITY.md](../SECURITY.md) for supported versions and how to report a vulnerability privately.
- Each floor renders at most 8 department pods in 3D; additional departments appear in the cards below and in the org chart.
- Routines are scheduled patrols, not webhook-triggered.
- Download packages bundle the Node runtime and are smoke-tested in CI on Windows/macOS/Linux, but they are not code-signed yet (first launch shows the SmartScreen/Gatekeeper steps in Get started) and have not been tested on physical Windows/Mac machines.

## Roadmap

- SQLite storage, streaming CLI output
- Resident employee sessions and cross-department handoffs (automatic task reassignment)
- Budget / quota tracking, department policy editing UI (runtime allowlists)
- Signed installers (Microsoft/Apple code signing + notarization) so first launch has no SmartScreen/Gatekeeper warning
- Hosted cloud office (today the office is self-hosted); mTLS hardening for a public offering
