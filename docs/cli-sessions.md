# Continuing CLI sessions (one employee = one session)

Each employee keeps **one continuing conversation** with their AI
program, where that program verifiably supports resuming one — so an
employee remembers earlier tasks instead of starting cold every time.
The employee card shows the state plainly (active / none yet / not
available for this brain) and offers **Reset session** (master key on
this computer only) to start fresh.

## Which brains support it

Checked against each CLI's own `--help` on a real machine
(2026-12-26) — flags are never guessed:

| Brain                              | Continuing session | How (verified `--help`)                                                                                                                                                                                                                                                                                               |
| ---------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code 2.1.355                | ✅                 | `--session-id <uuid>` creates the conversation under an id Agent Quarter mints; `-r, --resume [value]` resumes it by session ID                                                                                                                                                                                       |
| Cursor (`cursor-agent` 2026.12.15) | ✅                 | `create-chat` creates a new empty chat and returns its ID; `--resume [chatId]` continues it                                                                                                                                                                                                                           |
| Antigravity (`agy` 1.6.4)          | ❌ one-shot        | `--conversation` / `--resume` resume by ID, but print mode offers no verified way to learn a new conversation's ID (no create flag; the `--output-format json` shape is not documented in `--help`). Picking "the latest conversation" could steal a colleague's, so tasks run one at a time until this is verifiable |
| Gemini CLI                         | ❌ one-shot        | Not installed on the checking machine, so no resume flag could be verified                                                                                                                                                                                                                                            |
| OpenCode                           | ❌ one-shot        | Not installed on the checking machine, so no resume flag could be verified                                                                                                                                                                                                                                            |
| Demo / API-key brains              | ❌ one-shot        | No local CLI conversation exists to resume                                                                                                                                                                                                                                                                            |
| Remote-host brains                 | ❌ one-shot        | Sessions are not carried over the quarterd tunnel; the host's CLI runs each task on its own                                                                                                                                                                                                                           |

One-shot is always labeled on the employee card, never presented as
continuity. If a setup that should support sessions cannot (a custom
wrapper command instead of the standard `claude`/`cursor-agent`
program, a template that already sets its own session flags, or
Cursor refusing `create-chat`), the task still runs one-shot, the
card says sessions are not available, and resetting the session (or
switching brain) lets it try again.

## Rules that keep sessions safe

- **Per employee, never shared.** A handoff runs in the receiving
  employee's own session; nobody inherits a colleague's conversation.
- **Confidential work is separate.** Confidential tasks use their own
  session, never the employee's ordinary one, so confidential context
  cannot leak into ordinary work (or the reverse).
- **Bound to brain + department + workspace.** Switching an
  employee's brain (or specific model), moving them to another
  department, or changing their workspace discards the session; the
  next task starts fresh under the new rules. Sessions never cross
  departments.
- **Draft and execute share the session** when drafts run in the
  employee workspace (the default), so the execute phase remembers
  drafting. With `draftUseEmployeeWorkspace: false`, isolated drafts
  run one-shot and the execute phase carries the session.
- **No silent retry.** If resuming fails (for example the CLI's own
  history was cleaned up), the task fails plainly and is never
  auto-retried one-shot — an outward action must not run twice.
  Reset the session on the employee card to start fresh.
- **Session ids stay on this computer.** They are stored only in the
  office state file, stripped from the browser state push, config
  export/import, and the AI architect's company summary. Knowing an
  id would let a local program resume that conversation, so it is
  treated like a credential.

## Who does what (main vs quarterd)

Main (the office) stores the per-employee session record and decides
which session a task belongs to. quarterd (the background daemon)
owns execution: main passes the session descriptor over local IPC,
quarterd applies the CLI's resume flags (creating a Cursor chat
first when needed) with the same draft restrictions and
secret-stripped environment as every run, and reports the outcome
back for main to store. Main never spawns a subscription CLI to
manage sessions, and the remote tunnel never carries a session.
