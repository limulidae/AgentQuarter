# Agent Quarter

**English** | [繁體中文](README.zh-TW.md)

[![CI](https://github.com/limulidae/AgentQuarter/actions/workflows/ci.yml/badge.svg)](https://github.com/limulidae/AgentQuarter/actions/workflows/ci.yml)
[![License: AGPL-3.0-only](https://img.shields.io/badge/License-AGPL--3.0--only-blue.svg)](LICENSE)

**Your AI company, running on your own computer.**

Hire your AI subscriptions as employees — departments, floors, a real
org chart, proactive patrols, and approvals before anything leaves
the building. Every employee can run a different brain.

![Agent Quarter 3D office](docs/screenshot.png)

[Website](https://limulidae.github.io/AgentQuarter/) · [繁體中文](README.zh-TW.md) · [Changelog](CHANGELOG.md)

## Install in one line

**Windows** (PowerShell):

```powershell
irm https://limulidae.github.io/AgentQuarter/install.ps1 | iex
```

**Mac** (Homebrew):

```bash
brew tap limulidae/agent-quarter https://github.com/limulidae/AgentQuarter
brew trust limulidae/agent-quarter
brew install --cask agent-quarter
```

**Debian / Ubuntu** (our signed apt repo):

```bash
curl -fsSL https://limulidae.github.io/AgentQuarter/agent-quarter-archive-keyring.gpg | sudo tee /usr/share/keyrings/agent-quarter-archive-keyring.gpg >/dev/null
echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/agent-quarter-archive-keyring.gpg] https://limulidae.github.io/AgentQuarter/apt stable main' | sudo tee /etc/apt/sources.list.d/agent-quarter.list
sudo apt update && sudo apt install agent-quarter
```

No terminal? Download the double-click package for Windows, Mac
(Apple Silicon / Intel), or Linux from the
[latest release](https://github.com/limulidae/AgentQuarter/releases/latest)
— no Node, no npm, no Docker. First setup takes about a minute, on
your own computer; your subscriptions and keys never leave it.
Full install guide, upgrades, phone pairing: [docs/install.md](docs/install.md)

> First launch warning on Windows/Mac? The builds aren't signed with
> paid certificates yet — Windows: **More info → Run anyway**; Mac:
> **System Settings → Privacy & Security → Open Anyway** (macOS 15+)
> or right-click → **Open** (older). Once only.

## Every AI you already pay for

Connect them all at once — different employees, different brains:

- **Subscriptions:** Claude Code · Grok Build (formerly Cursor) ·
  Antigravity · Gemini CLI · Muse Code · Codex · GitHub Copilot · OpenCode
- **API keys:** OpenAI · Anthropic · Gemini · Meta Model API ·
  Llama API · OpenRouter
- **Your own server:** any OpenAI-compatible endpoint, including your
  company's internal model — marked internal-only for confidential work

Status is honest: nothing calls itself "connected" without a real
test, and model lineups are probed live from your account.
Details: [docs/guide.md](docs/guide.md)

## Why it's fun — and why you can trust it

- **A living 3D office** — multiple floors and departments, live
  status on every desk, walk inside at eye height, redesign the
  building (planet, castle, pirate ship…) by talking to the AI architect.
- **Employees pass work to each other** — fix → review → write-up,
  with the whole conversation on record.
- **Proactive patrols** — email, GitHub issues, bug systems, code
  review, news — on schedules you set.
- **Nothing leaves without you** — outward actions (mail, comments,
  merges) wait for your approval, draft visible first.
- **"Done" needs evidence** — incomplete work loops back, important
  work gets a stronger reviewer, weak models don't grade themselves.
- **Your phone is the boss remote** — QR pairing, approve from anywhere
  your phone can reach your office.
- **Private by design** — single-user, local-first, binds to
  `127.0.0.1`; no accounts, no cloud sync. See [SECURITY.md](SECURITY.md).

## Learn more

- [Install & upgrade](docs/install.md) — packages, data locations, phone pairing
- [Using your office](docs/guide.md) — org chart, models, routines, approvals, handoffs, architect
- [Architecture & development](docs/architecture.md) — how it is built, tests, honest limitations
- [AnyOwl](docs/anyowl.md) — how your Claude and Codex work here, and what you allow
- [Paseo](docs/paseo.md) — how the other subscriptions run
- [Verification](docs/verification.md) · [Continuation](docs/continuation.md)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## License

Copyright (C) 2026 Santino Wang. Agent Quarter is licensed under
the GNU Affero General Public License, version 3 only
(AGPL-3.0-only) — see [LICENSE](LICENSE). If you change it and let
others use it over a network, you must offer them your changed
source code. Versions up to and including 0.4.1 were released under
the MIT License and stay under it.

Agent Quarter bundles
[Paseo](docs/paseo.md) (Apache-2.0, by Mohamed Boudra and
contributors); thanks to the Paseo project.
