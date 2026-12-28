# Continuing sessions (one employee = one Paseo agent)

Each employee keeps **one continuing conversation** with their AI
program, so an employee remembers earlier tasks instead of starting
cold every time. Since 0.4.0 that conversation is a Paseo agent
owned by the bundled executor (see [paseo.md](paseo.md)): Paseo
holds the provider conversation, so Agent Quarter no longer needs
per-CLI resume flags, and every subscription brain gets continuity
the same way.

The employee card shows the state plainly (active / none yet / not
available for this brain) and offers **Reset session** (master key
on this computer only) to start fresh.

## Which brains support it

| Brain                                                                                                          | Continuing session                                           |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Claude Code, Grok Build (formerly Cursor), Antigravity, Gemini CLI, Codex, GitHub Copilot, OpenCode, Muse Code | Yes — one Paseo agent per employee slot, resumed by agent id |
| Demo / API-key brains                                                                                          | No — one-shot; no local agent conversation exists to resume  |

One-shot is always labeled on the employee card, never presented as
continuity. If a stored agent is gone (deleted in Paseo, executor
home reset), the next task starts a fresh agent instead of failing
forever.

## Rules that keep sessions safe

- **Per employee, never shared.** A handoff runs in the receiving
  employee's own session; nobody inherits a colleague's conversation.
- **Confidential work is separate.** Confidential tasks use their own
  background agent, never the employee's ordinary one, so
  confidential context cannot leak into ordinary work (or the
  reverse). Hidden is not erased: confidential records live in the
  Paseo home on this computer.
- **Bound to brain + department + workspace.** Switching an
  employee's brain (or specific model), moving them to another
  department, or changing their workspace discards the session; the
  next task starts fresh under the new rules. Sessions never cross
  departments.
- **Drafts never use the session.** Draft-phase and
  architect-planning runs get a fresh, single-use agent created with
  the draft restrictions and deleted afterwards — the session
  agent's mode was fixed for normal work, so a draft on it could act
  before approval. Continuity into the execute phase rides in the
  prompt (the approved draft itself).
- **Session ids stay on this computer.** They are stored only in the
  office state file, stripped from the browser state push, config
  export/import, and the AI architect's company summary. Knowing an
  id would let a local program resume that conversation, so it is
  treated like a credential.

## Who does what (main vs the executor)

Main (the office) stores the per-employee session record and decides
which session a task belongs to. The executor
(`server/paseoExecutor.ts`) creates, resumes, cancels, and deletes
the Paseo agents, applies the draft restrictions and
secret-stripped environment, and reports the outcome back for main
to store. Main never spawns a subscription CLI directly.

Pre-0.4.0 session ids (Claude conversation UUIDs, Cursor chat ids)
name conversations the executor cannot resume, so migration clears
them; employees start fresh agents on their next task.
