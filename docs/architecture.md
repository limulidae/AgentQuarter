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

## Main program and the Paseo executor: who does what

Agent Quarter is one program that supervises a bundled background
daemon: [Paseo](paseo.md) (pinned version, isolated home under the
data directory, loopback only).

|                           | Main program (the office)                                                                                                                                                    | Bundled Paseo daemon (the executor)                                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owns                      | UI/server, org chart, tasks, approvals, routines, AI architect, notifications, and all policy (round caps, task tiers, verification rules, reviewer assignment, budget caps) | Running the subscription programs, per-employee agent sessions, cancel, timeouts, draft tool restrictions (best-effort — see [paseo.md](paseo.md)) |
| Runs                      | When you open the office                                                                                                                                                     | In the background, supervised by main; survives closing the browser tab                                                                            |
| Spawns subscription CLIs? | **Never** directly — it asks the executor (`server/paseoExecutor.ts`, the only importer of `@getpaseo/*`)                                                                    | Yes, through its providers, with a secret-stripped environment                                                                                     |

Mock/demo and API-key brains stay in main (they need no host sign-in). Everything else — local tasks, architect planning — goes through the executor's one execution path. The devices drawer shows the executor's plain status (running, version, restart) and the relay pairing controls; if it is stopped, AI work on that computer waits and says so.

Remote use is Paseo relay pairing, off by default and master-only to switch on: a paired device gets full control of this computer's AI, and switching relay off revokes it. There are no remote-host brains anymore. See [docs/paseo.md](paseo.md).

## Architecture

```
shared/types.ts     Types shared by frontend and backend
server/
  index.ts          Fastify API (127.0.0.1 only) + static frontend
  dispatch.ts       Dispatch, approvals, fallback, status updates
  routing.ts        Model routing and policy (allowlists / confidential / department rules)
  adapters.ts       Brain dispatch: mock/API in main, subscription CLIs via the executor
  paseoExecutor.ts  Supervises the bundled Paseo daemon; provider mapping, draft policy, sessions, relay
  scheduler.ts      Cron routines
  store.ts          JSON file store (data/state.json)
  seed.ts           Seed company (3 floors, 9 departments, 20 employees)
  config.ts         Local config and workspace allowlist
  security.ts       Origin/Host guard for the API and WebSocket
  setup.ts          First-run wizard: key storage, connection test, starter templates
src/
  App.tsx           Office / org chart / tasks / routines / approvals / models / organization
  Office3D.tsx      Three.js 3D office (floor switcher, department pods, employee status)
tests/              Unit + end-to-end tests (incl. executor policy and a real-daemon smoke)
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
- Subscription brains keep continuing Paseo agent sessions per employee, but there is no token-by-token streaming view in the office; employee status is idle / working / waiting / error.
- Draft-phase tool restrictions are best-effort (provider plan/read-only modes + tool policy), not a sandbox — see [paseo.md](paseo.md).
- No login system — security relies on localhost binding, the Origin/Host guard, and the optional token. Do not expose the port to your LAN or the public internet. See [SECURITY.md](../SECURITY.md) for supported versions and how to report a vulnerability privately.
- Each floor renders at most 8 department pods in 3D; additional departments appear in the cards below and in the org chart.
- Routines are scheduled patrols, not webhook-triggered.
- Download packages bundle the Node runtime and are smoke-tested in CI on Windows/macOS/Linux, but they are not code-signed yet (first launch shows the SmartScreen/Gatekeeper steps in Get started) and have not been tested on physical Windows/Mac machines.

## Roadmap

- SQLite storage, streaming CLI output
- Resident employee sessions and cross-department handoffs (automatic task reassignment)
- Budget / quota tracking, department policy editing UI (runtime allowlists)
- Signed installers (Microsoft/Apple code signing + notarization) so first launch has no SmartScreen/Gatekeeper warning
- Hosted cloud office (today the office is self-hosted; remote AI use is Paseo relay pairing — see [docs/paseo.md](paseo.md)); mTLS hardening for a public offering
