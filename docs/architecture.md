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

## Main program and quarterd: who does what

Agent Quarter is two programs, packaged together at the same version:

|                           | Main program (the office)                                                                                                                                                    | quarterd (background daemon)                                                                                                                                                          |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owns                      | UI/server, org chart, tasks, approvals, routines, AI architect, notifications, and all policy (round caps, task tiers, verification rules, reviewer assignment, budget caps) | Execution, session binding, continuation mechanics, host budget counting, deployment gatekeeping: who may use this computer's AI, subscription CLI invocation, CLI probes, the tunnel |
| Runs                      | When you open the office                                                                                                                                                     | In the background, supervised by main; survives closing the browser tab                                                                                                               |
| Spawns subscription CLIs? | **Never** — it asks quarterd over local IPC                                                                                                                                  | Yes, with draft restrictions, timeouts, and a secret-stripped environment                                                                                                             |

Mock/demo and API-key brains stay in main (they need no host sign-in). Everything else — a local task in local-only mode, an architect planning call, a version/account probe, a task from a registered remote server — goes through quarterd's one execution path. The Connect screen shows quarterd's plain status and can start/stop it; if it is stopped, AI work on that computer waits and says so.

An office can also **be** the remote server: generate a pairing code in the Connect screen, paste it on another computer, and that computer's quarterd dials in over an encrypted tunnel (your own https domain/TLS in front of the office — Agent Quarter does not host a cloud for you). Its brains appear here as remote-host brains; online/offline is shown honestly, and revoking drops the tunnel and invalidates the pairing immediately. See [docs/cloud-quarterd.md](./cloud-quarterd.md).

## Architecture

```
shared/types.ts     Types shared by frontend and backend
server/
  index.ts          Fastify API (127.0.0.1 only) + static frontend
  dispatch.ts       Dispatch, approvals, fallback, status updates
  routing.ts        Model routing and policy (allowlists / confidential / department rules)
  adapters.ts       Brain dispatch: mock/API in main, CLI via quarterd IPC, remote via tunnel
  quarterdManager.ts Supervises quarterd, local IPC client (main side)
  remoteHosts.ts    This office as remote server: pairing, tunnel auth, host brains
  scheduler.ts      Cron routines
  store.ts          JSON file store (data/state.json)
  seed.ts           Seed company (3 floors, 9 departments, 20 employees)
  config.ts         Local config and workspace allowlist
  security.ts       Origin/Host guard for the API and WebSocket
  setup.ts          First-run wizard: key storage, connection test, starter templates
src/
  App.tsx           Office / org chart / tasks / routines / approvals / models / organization
  Office3D.tsx      Three.js 3D office (floor switcher, department pods, employee status)
quarterd/           Background daemon: CLI runner, draft policy, local IPC, tunnel client
tests/              Unit + end-to-end tests (incl. quarterd daemon and remote hosts)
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
- CLI adapters are "dispatch once, wait for the result", not resident sessions. Employee status is idle / working / waiting / error, with no token-by-token streaming view.
- No login system — security relies on localhost binding, the Origin/Host guard, and the optional token. Do not expose the port to your LAN or the public internet. See [SECURITY.md](../SECURITY.md) for supported versions and how to report a vulnerability privately.
- Each floor renders at most 8 department pods in 3D; additional departments appear in the cards below and in the org chart.
- Routines are scheduled patrols, not webhook-triggered.
- Download packages bundle the Node runtime and are smoke-tested in CI on Windows/macOS/Linux, but they are not code-signed yet (first launch shows the SmartScreen/Gatekeeper steps in Get started) and have not been tested on physical Windows/Mac machines.

## Roadmap

- SQLite storage, streaming CLI output
- Resident employee sessions and cross-department handoffs (automatic task reassignment)
- Budget / quota tracking, department policy editing UI (runtime allowlists)
- Signed installers (Microsoft/Apple code signing + notarization) so first launch has no SmartScreen/Gatekeeper warning
- Hosted cloud office (today you provide the server/domain/TLS and an office acts as the remote server for your own hosts — see [docs/cloud-quarterd.md](./cloud-quarterd.md)); mTLS hardening for a public offering
