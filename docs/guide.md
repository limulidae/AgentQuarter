# Using Agent Quarter

[← Back to README](../README.md) · [繁體中文](guide.zh-TW.md)

## Two pages: the office and the management page

- **The office** (`/`) shows your company in 3D. You walk around, see who
  is busy, give work and read the answers.
- **The management page** (`/manage`) is where you run it: **Employees**
  (who is busy with what, add people, change roles, org chart), Tasks,
  Routines, Approvals, AI service and Organization.

The tabs at the top lead to both.

## An office of your own

The 3D office is only one way to look at your company. Any page or
program that follows the [office protocol](../protocol/SPEC.md) can be
your office: a castle, a list, an app on your phone.

1. Open **Organization → Offices of your own** and download the protocol.
2. Give that file to an AI and say what your office should look like.
3. Make a key there, and paste the address and the key into your office.

The key is shown once. Every office sees who works here and what they are
busy with. You decide for each one whether it may also read tasks and
results, and give work. **An office that has a key can never approve
anything**: when an AI with tools gets work from it, it only writes a
draft, and that waits for you under Approvals. Confidential work shows up
as "busy", without title or text. **Take back** ends an office at once.

An office with a key can use at most your daily limits, has at most 10
unfinished tasks and gives at most 30 tasks an hour.

[A tiny example](../examples/tiny-office/index.html) is one HTML file.

## Organization setup: floors, departments, people

Everything is configured in the **Organization** tab, no JSON editing. People can also be added and changed in the **Employees** tab.

- **Floors** are derived from each department's floor field. Set a department to a new floor number (e.g. 4) and you have opened a new floor; the 3D office floor switcher gains a 4F automatically. Moving a department moves its employees with it.
- **Departments**: add / edit / delete, with name, floor, description, and a "confidential department (internal models only)" flag. Deleting a department deletes its employees too, after a confirmation naming everyone affected; it is blocked while a member task is running.
- **Employees**: add / edit / delete, with name, title, department, **manager (reporting line)**, default model, allowed models, fallback models, and workspace directory. Deleting a manager reassigns their reports to the manager's own manager.
- The org chart, 3D office, and department cards reflect every change immediately. State is stored locally in `data/state.json` (gitignored). Finished tasks beyond the newest 500 are archived to `data/task-archive.jsonl` in the same folder — nothing is deleted, and task search still finds them — so the office stays fast however long routines have been running.
- **Import / export**: export the organization (departments / employees / model catalog / routines, without endpoints or keys) as JSON for backup or moving to another machine, and import it back. Locally configured endpoints are preserved on import. Routines whose employee is not in the import are dropped and named in the result (deleting an employee/department disables their routines, so your own export always re-imports), and old exports naming the legacy `setup-model` brain remap those employees to your connected service brain (or the default/demo brain), also named in the result. Imports that would orphan active (queued/running/awaiting-approval) tasks are refused; deleting an employee or department with active tasks is likewise blocked.

## Models and adapters

An adapter is a connector: **one adapter per runtime kind**, not one per model. An employee is bound to a model-catalog entry (adapter + model name) and can be switched at any time:

| Adapter                              | How it runs                                                     | Notes                                                                      |
| ------------------------------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `mock`                               | Built-in fake reports                                           | Works out of the box, for validating the flow                              |
| `claude-code`                        | Your Claude subscription, through [AnyOwl](./anyowl.md)         | Requires Claude Code installed and signed in                               |
| `codex`                              | Your ChatGPT subscription, through [AnyOwl](./anyowl.md)        | It can write only in the employee's folder                                 |
| `openai-compatible`                  | `POST {endpoint}/chat/completions`                              | Endpoint and key stay on your machine; the way to a company-internal model |
| `copilot`                            | Your GitHub Copilot subscription, through [AnyOwl](./anyowl.md) | It runs no commands unless you allow it every one                          |
| `grok`, `opencode`                   | Your Grok or OpenCode, through [AnyOwl](./anyowl.md)            | They work in a folder only if you allow them every command                 |
| `antigravity`, `gemini`, `muse-code` | [Not available](./anyowl.md#not-available)                      | Their employees keep everything and take no tasks                          |

**Model routing** (enforced server-side): dispatch can specify a model, otherwise the employee's default is used; if the primary fails, the fallback list is tried automatically. An AI that is not available is no failure of one run: its employee's tasks stop with a note instead of going to another AI. Employee allowlists, department runtime restrictions, and "confidential tasks use internal models only" are all checked on the server — a violating assignment errors out instead of being silently swapped.

**No fake completion**: mock is never an implicit fallback. If a real model fails and no real fallback succeeds, the task ends as `failed` with the real error visible. Mock only runs when you explicitly configure it (default, override, or fallback list), and mock output is always labeled — including a warning when it follows a real failure.

**Running and stopping**: AnyOwl runs the AI's program; the office itself only asks an installed program for its version and account. A task may take `timeoutMs` (default 5 minutes, per adapter in the local config), then it is stopped. On server startup, tasks left running by a previous process are marked `interrupted` instead of stuck forever.

**Local config**: copy `config.example.json` to `config.local.json` (gitignored) to change CLI commands and the workspace allowlist (`workspaces`; employee workspace directories must be inside it). The setup-wizard API key lives only in this file (`setup` section, never committed); other keys live in environment variables and the model catalog stores just the variable name. See `.env.example`. **Never commit keys or company endpoints to the repo.**

Local access token (always on): the API requires a token so other programs on this computer — including an agent employee that was prompt-injected — cannot read pending drafts or approve outward work in your name. You normally never see it: if you do not set `AQ_TOKEN` (shell or `.env` next to the start files), one is generated into `data/.session-token`, the start files open the browser signed in once, and a session cookie keeps bookmarks working. Scripts can send `Authorization: Bearer <token>`. Opening the page signed-out asks you to reopen via the start file or paste the token. `AQ_NO_TOKEN=1` in the shell (never `.env`) disables it for trusted local scripts, accepting the self-approval risk. Honest limit: an agent running as your OS user can read the token file — this is defense in depth, not a sandbox; keep untrusted work in a sandboxed CLI/workspace. A specific model name typed for an employee belongs to that employee's brain service: switching brains clears it, and services with no model list (Claude Code, Codex) accept a typed name.

**Cross-site protection**: every `/api/*` route (including the WebSocket upgrade) validates `Host` and `Origin`. Host must be `localhost`/`127.0.0.1`/`[::1]`; a browser `Origin`, when present, must be the same local origin on the server's port (the Vite dev origin on 5173 is allowed only with `AQ_DEV=1`). A malicious webpage therefore cannot read state or approve tasks through your browser, even without a token. Extra hosts/origins can be allowlisted via `allowedHosts`/`allowedOrigins` in `config.local.json`.

**"My own AI service" is not internal by default**: an address
may point at an outside provider, so confidential work only
uses it after you tick **"This runs on my own machines; confidential work
may use it"** and enter the exact model name.

**Internal models must be configured**: seed internal entries start unconfigured (empty model name) and dispatch through them is refused with a clear error — an empty name could end at a default that is an external model. Set the exact internal model name (and endpoint for OpenAI-compatible) in the Models tab first. The API also refuses to clear an internal model's name back to empty.

## Proactive routines and approvals

- **Routines**: scheduled automatic dispatch (email digest, GitHub issues, code review, and news patrol are built in, disabled by default). The Routines tab shows human schedules ("Weekdays 9:00") with a visual picker — frequency, time, weekday chips; raw cron lives only under Advanced. Times are in the **server's time zone** (labelled on the page; "next run" is computed by the server), because that is when routines fire. Schedules that never run (reversed ranges, 30 February) are refused at save time; day-of-week 7 means Sunday. Enable with the switch or run now from the card. What an employee can actually do depends on their runtime's tools (e.g. Claude Code MCP connectors).
- **Approval queue (two-phase)**: outward actions (sending mail, commenting, merging, printing) first run in **draft phase** — the agent produces the exact draft/plan; the queue shows it verbatim; approving runs the **execute phase** with the approved draft, rejecting ends the task. You never approve blind. Every phase is written to the audit log.
- **What a draft may do**: mock and OpenAI-compatible calls have no tools at all. A Claude Code or Codex draft may read the employee's folder and nothing more; [AnyOwl](./anyowl.md) holds it to that, and files that hold keys stay unread. Where an AI cannot be held to that, it writes the draft without seeing any file. Drafts never use the employee's conversation. They see the employee's folder (allowlist-checked), so they know the repo; set `draftUseEmployeeWorkspace: false` to keep every draft away from the files.
- **Execute phase must prove it**: exit code 0 is not proof an outward action happened. The execute prompt requires a final `AQ_RESULT: {"performed": true, "evidence": "<link/id>"}` line; without `performed: true` the task ends as `needs_verification` (never `done`, and never auto-retried on a fallback model, which could act twice). This is the agent's self-report, not independent proof — check the evidence, then in the Approvals tab choose **It already happened — mark as done**, **Close without doing it**, or **Approve again** (only if it did not happen) to re-approve the same preserved draft. A pretend demo draft is never executed as written: approving it after connecting a real service writes a real draft first for your approval. A server restart during the execute phase also ends as `needs_verification` (check first); an approved task that was only queued returns to awaiting approval, since nothing had started. If no runtime can execute at all (chat-only API or demo mode), nothing is attempted: tool-less candidates are skipped in favor of a CLI fallback, and otherwise the task returns to awaiting approval with a fresh approval so you can fix the setup and approve again. With Claude Code and Codex, approved work may do what you allowed in AnyOwl, and by default AnyOwl asks you before each command. If AnyOwl is missing or refuses before anything ran, the approval is kept.
- **Daily budget guardrails**: each employee and each department can have a daily task limit (Organization → edit employee/department; 0 = unlimited; the AI architect can set them too). The counter is **estimated task dispatches**, not token billing — providers do not report per-task token cost — and counts each task, each hand-off hop, each outward draft/execute phase, and each fallback attempt, resetting at local midnight. Usage shows on employee/department cards, with a warning at 80%; at the limit, new dispatches (including routine firings, which skip with the reason on their card, and approval execute phases, which stay pending) stop until you raise the limit, allow one dispatch over it, or tomorrow comes. Enforcement sits in the main program before work is handed to any runtime — API brains in main or subscription brains through AnyOwl — so every execution is counted and capped the same way. Caps travel in config export/import; today's usage counts do not.
- **Continuing sessions**: one employee = one continuing conversation for every subscription brain (Claude Code, Codex); demo/API-key brains honestly run one task at a time, labeled on the employee card. Confidential work keeps its own separate background session (hidden, not erased: the records stay on this computer), a handoff runs in the receiving employee's own session, drafts never use the session, and switching brain, department, or workspace starts fresh. The card shows active / none yet / not available and offers Reset session (master key only); session ids never leave this computer. Details: [docs/cli-sessions.md](./cli-sessions.md).
- **One task per employee**: dispatches to the same employee (manual, routine, or approval execute phase) queue FIFO with visible `queued` status instead of running concurrently in one workspace. Different employees run in parallel.
- **Live updates**: state changes are pushed over WebSocket (`/api/ws`, respecting `AQ_TOKEN`). The client reconnects with backoff and falls back to 15-second polling only while disconnected. Updates never reset the 3D camera or wipe form drafts.

## Work continues until it is actually done

One prompt rarely finishes real work, so employees report their own
status at the end of every round with an `AQ_STATUS:` line — complete,
or incomplete with the concrete next step. Incomplete work is
automatically re-dispatched to the same employee (same continuing CLI
session where supported, otherwise a context summary with the partial
result and next step) for another round, up to a round cap you set per
task in the dispatch form (company default 5, in Organization
settings). Every round counts toward the daily budget caps, shows in
the task conversation ("Round 2 of 5 — incomplete. Next step: …"), on
the task card, and on the desk monitor. If the round cap, the daily
budget, or your Cancel stops the loop while work is still incomplete,
the task waits in **Stopped — needs you** with its partial result and
next step preserved — never marked done — and you can continue it for
more rounds, pass it to a colleague, or cancel it. Outward work keeps
its approval gate every round: an incomplete draft loops in draft
phase, and an execute that performed but is not finished drafts again
for a fresh approval instead of acting twice. Details:
[docs/continuation.md](./continuation.md).

## "Complete" is a claim, not proof

Dispatch picks a tier — **Routine** (default), **Important**, or
**Critical**. Important and critical work does not finish on the
employee's word alone: the result must carry an **Evidence**
section (the links, files, or commands actually checked), and a
**reviewer employee** must approve it before it counts as done.
Missing evidence bounces back to the author with the plain reason;
a reviewer rejection does the same with their concrete reason.
Rules per tier — evidence, reviewer (automatic / their manager / a
specific employee), round cap — live in Organization settings, are
snapshotted onto each task at dispatch, and can be switched off
entirely for the old behavior. Mark a brain **Limited / weaker**
and its complete report is never trusted alone, whatever the tier.
Verification rounds count toward the daily budget and round caps,
and Cancel stops them like any other work. Details:
[docs/verification.md](./verification.md).

## Employees pass work to each other

Work does not have to stop with one person. When you give a task, open
**More options → Then pass to** and pick the order — Cody fixes the
login bug, then Rhea reviews it, then Chad writes the release note.
Each colleague gets the work when the previous one finishes, with the
whole conversation so far (your request, handoff notes, result
summaries) in their prompt, and every hop is a real run on that
employee's own brain — outward hops still draft first and wait for
your approval, so a handoff never bypasses the gate. Employees can
also pass work on themselves: the prompt tells them they may end with
an `AQ_HANDOFF:` line naming a colleague and what to check next, and
the office validates it before dispatching. You can pass any task by
hand from its detail view (**Pass to a colleague**, with a note), and
the AI architect can set up a flow too ("Cody fixes it, then Rhea
reviews"). The full conversation — who passed what to whom, when, and
the note they left — is in the task detail, on each employee's card,
and in the task-history export. Chains stop visibly instead of
looping: at most 8 employees, no ping-pong, confidential work only
passes to colleagues who can run it on an internal model (refused in
plain words otherwise), and cancelling a step stops the chain.

## Walk inside your office

Tap **Walk inside** on the Office tab and you are on the floor at eye
height: **WASD / arrow keys** to walk, **drag** to look around,
**Shift** to hurry, **Esc** to leave; on a phone, a joystick walks
and dragging looks. Switch floors with the 1F/2F/3F pills while
inside. Every desk monitor is live — idle desktop when free, the
current task, its phase (drafting / executing / queued) and the brain
on it while working, amber **waiting for boss** when a draft needs
your approval. Confidential work shows only "Confidential work" on
screen, never the title or prompt. Walk up to someone and press
**E** (or tap them) to see their status, task, brain, start time,
latest draft/result and routines. The monitor shows the real
task/phase/brain; CLI output is not streamed token-by-token, so it
is not a live terminal.

## Run the company by chatting (AI architect)

Tap **Ask AI to redesign** (or press Cmd/Ctrl+J) and just say what you want:

- "Build a news department: a lead on Claude, two reporters on Codex, weekday 9am news patrol"
- "Make the office night-neon and put my name on the roof sign"
- "Turn the office into a planet" / "Make it a castle" / "Pirate ship office, please"
- "Move Kevin to Engineering and switch his brain to Codex"
- "Who is in Engineering right now?"

The AI proposes a structured plan and shows a preview diff in the chat — new
departments, hires, reporting lines, brains/models, routines, office design,
even dispatching or cancelling tasks. Nothing changes until you approve;
you can untick individual changes, keep chatting to revise the plan, and undo
the last applied plan. A backup is saved before every apply. The AI can never
connect services, touch API keys, mark anything internal/confidential-trusted,
or approve outward drafts — those stay manual, and every manual editing page
still works exactly as before for anything the AI cannot express. Demo mode
cannot make real plans; connect a real AI service first. Planning uses one
call to the brain you pick, with the same tool restrictions as an outward
draft, so the architect can only propose.

## Design your office

Click **🎨 Design my office** on the Office tab to open the scenery studio:
six presets (Warm Wood, Minimal White, Night Neon, Sakura, Ocean,
Industrial Loft) and custom controls — frame color, floor material/color,
glass tint, department palette, furniture style, plant density, time of
day (day/sunset/night), roof sign text/color, ground and tree colors —
all previewed live in 3D. The theme is saved locally, included in
config export/import, and can be copied as JSON to share. It contains no
secrets; invalid themes are rejected.

The building itself is parametric **blocks** you (or the AI architect)
compose, not a fixed preset list: what it stands on (garden plinth,
planet surface, floating island, ship hull, station deck), the roof
(pergola, glass dome, castle parapet, grand spire, sails, antenna +
dish, open), corner towers (0–4, adjustable height), a Saturn ring
(tilt/size/color), roofline spires, pillar material, and shell colors.
So "make it a planet" is planet surface + tilted ring + glass dome +
night; a castle is parapet + four stone towers; a pirate ship is hull

- sails. The floors, seats and nameplates never move, so every form
  stays fully usable. Compose one you love and save it under **My saved
  designs** (the architect can save its own creations too); saved designs
  travel with config export/import. Shapes beyond the blocks — a real
  animal, a moving machine — cannot be built, and the architect says so
  instead of pretending.

The org chart is a focused view (boss or anyone you click, two levels
below, breadcrumb + up-one-level) so it stays readable at any company
size; the Tasks tab is a status board, Approvals a grouped queue, and
the model catalog a searchable grid under AI service → Advanced.

> Service logos are shown only to identify compatible services and do not imply endorsement. All trademarks and logos belong to their respective owners.
