# The Paseo executor: how your subscriptions run

[← Back to README](../README.md) · [繁體中文](paseo.zh-TW.md)

Since 0.4.0, Agent Quarter runs your signed-in AI subscriptions
(Claude Code, Grok Build, Antigravity, Gemini CLI, Codex, GitHub
Copilot, OpenCode, Muse Code) through
[Paseo](https://github.com/getpaseo/paseo), a background program
Agent Quarter bundles and supervises for you. You do not install or
configure Paseo separately, and your sign-ins never leave this
computer. Demo and API-key brains still run in the main program.

## Who does what

|         | Main program (the office)                                                                                                                                                    | Bundled Paseo daemon (the executor)                                                                                               |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Owns    | UI/server, org chart, tasks, approvals, routines, AI architect, notifications, and all policy (round caps, task tiers, verification rules, reviewer assignment, budget caps) | Running the subscription programs, per-employee agent sessions, cancel, timeouts, and the draft tool restrictions described below |
| Runs    | When you open the office                                                                                                                                                     | In the background, started and supervised by the main program; closing the browser tab does not stop running work                 |
| Listens | `127.0.0.1` only                                                                                                                                                             | `127.0.0.1` on a free port, with a generated password stored `0600` in the data directory                                         |

The daemon's home is isolated under `<dataDir>/paseo`, so it never
touches a Paseo you run yourself. If you do run your own Paseo
(default port 6767), Agent Quarter detects and reports it in the
devices drawer — and keeps using its own, so versions and records
never mix. The bundled version is pinned (0.22.4 in 0.4.0) and shown
in the devices drawer next to a **Restart executor** button. If the
executor stops or fails to start, AI work waits and says so plainly;
nothing reports fake success.

## Sessions

Each employee keeps one continuing Paseo agent per slot — ordinary
and confidential are separate agents, and confidential agents run in
the background, hidden from listings. Draft-phase and
architect-planning runs deliberately use a fresh, single-use agent
with draft restrictions, deleted afterwards, so a draft can never
act through the employee's normal session before you approve it.
See [cli-sessions.md](cli-sessions.md).

Confidential work is hidden from the office, not erased: its records
live in the Paseo home on this computer, and anyone who can open
that folder can read them.

## Draft restrictions are best-effort

Outward actions still run draft-first, and you approve the exact
draft before anything is sent. Drafts run under each program's own
read-only/plan restrictions, chosen by the executor:

- **Claude Code**: plan mode, write/bash/web tools disallowed,
  credential files denied to read tools, and a deny-unlisted tool
  policy.
- **Codex**: read-only sandbox, approvals off, web search disabled.
- **OpenCode**: plan mode with edit/bash/web permission denied.
- **Antigravity, Grok Build, Gemini CLI, Copilot, Muse Code**: the
  program's plan/strict mode, checked with the provider at run
  time, plus a deny-unlisted tool policy. If no such mode exists,
  the draft is **blocked** — unless you explicitly list the adapter
  in `acknowledgeDraftRisk` in `config.local.json` to accept the
  risk.
- **Demo / API-key brains** have no tools at all.

This is best-effort, not a sandbox: enforcement is the provider's
own mode plus Paseo's tool policy, which only decides permission
requests the provider sends to the daemon. A program that ignores
its own plan mode could still act during a draft. That is why the
approval screen labels the restriction honestly, and why you should
still read every draft before approving. Draft permission requests
are never auto-approved; a draft that asks to act is stopped.

Execute-phase work (assigned by you, or an approved draft) runs
unattended: the executor prefers the provider's no-prompt mode when
it lists one, and otherwise approves that run's permission
requests, because nobody sits inside Agent Quarter to answer them.

## Remote use: Paseo relay pairing

By default nothing connects out. In **Connect phone → AI executor**
you can switch on **Paseo relay** and pair the Paseo app on your
phone or another computer, to run this computer's signed-in AI from
anywhere.

Read this before switching it on: **a paired device gets full
control of this computer's AI through Paseo** — it can start
agents, read their records (including confidential ones), and use
your subscriptions. Only pair devices you own, treat the pairing
link like a key, and switch relay off in the same drawer to revoke
remote pairing at once. The relay toggle and pairing code are
master-only: they need the master key on this computer, never a
paired phone. Switching relay on/off is written to the audit log;
the pairing link itself is never logged.

Relay replaces the old remote-host brains: another computer's
subscriptions no longer appear as employees in this office. To use
a second computer's AI, run Agent Quarter there (its own office),
or pair to that computer's Paseo from the Paseo app.

## Migrating from 0.3.x

Upgrading is automatic, with a backup taken before migration:

- Company data, employees, tasks, services, API keys, and setup
  carry over.
- Remote-host brains are removed. Employees who pointed at one fall
  back to the demo brain with an audit note — never silently to
  another real brain — so give them a real brain in Organization.
- Old CLI session ids cannot be resumed by the new executor, so
  session records are cleared; employees start fresh Paseo agents
  on their next task.
- The old daemon registration and draft command templates are
  dropped from `config.local.json`; `acknowledgeDraftRisk` and
  `draftReadOnlyTools` are kept.

**Downgrading:** 0.3.x refuses data written by a newer format, so
going back means restoring the pre-upgrade backup (taken
automatically at migration) rather than opening migrated data with
the old version. Work done after the upgrade will not be in that
backup.

## Known limits

- Claude Code cannot run as root/sudo (its own restriction, which
  the Paseo provider always triggers). Run Agent Quarter as a
  normal user; the error is surfaced plainly if you do not.
- Draft restrictions are best-effort (above), not a sandbox.
- Confidential records live in the Paseo home (above).
- One subscription serves its owner on this computer; Agent Quarter
  never extracts tokens, impersonates an official client, or pools
  accounts.

## Thanks and licenses

Agent Quarter is licensed under AGPL-3.0-only (see
[LICENSE](../LICENSE)); Paseo keeps its own license. Agent Quarter
bundles Paseo (`@getpaseo/cli`, `@getpaseo/client`, and their
`@getpaseo/*` dependencies, pinned at 0.22.4), created by Mohamed
Boudra and contributors, licensed under the Apache License 2.0.
Download packages ship Paseo's license as `PASEO-LICENSE.txt` with
an attribution note in `THIRD-PARTY-NOTICES.txt`. Thank you to the
Paseo project for making this possible.
