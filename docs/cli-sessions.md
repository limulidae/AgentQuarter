# Continuing sessions (one employee = one conversation)

Each employee keeps **one continuing conversation** with their AI
program, so an employee remembers earlier tasks instead of starting
cold every time. For Claude Code and Codex, [AnyOwl](anyowl.md) keeps
the conversation; for the other subscriptions, the bundled
[Paseo](paseo.md) does.

The employee card shows the state plainly (active / none yet / not
available for this brain) and offers **Reset session** (master key
on this computer only) to start fresh.

## Which brains support it

| Brain                                                                                                          | Continuing session                                          |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Claude Code, Grok Build (formerly Cursor), Antigravity, Gemini CLI, Codex, GitHub Copilot, OpenCode, Muse Code | Yes — one conversation per employee slot                    |
| Demo / API-key brains                                                                                          | No — one-shot; no local agent conversation exists to resume |

One-shot is always labeled on the employee card, never presented as
continuity. If a stored conversation is gone (AnyOwl keeps one for 60
days after its last use, and you can delete it there), the next task
starts a new one instead of failing forever.

## Rules that keep sessions safe

- **Per employee, never shared.** A handoff runs in the receiving
  employee's own session; nobody inherits a colleague's conversation.
- **Confidential work is separate.** Confidential tasks use their own
  conversation, never the employee's ordinary one, so
  confidential context cannot leak into ordinary work (or the
  reverse). Hidden is not erased: the AI's own program keeps its
  records on this computer.
- **Bound to brain + department + workspace.** Switching an
  employee's brain (or specific model), moving them to another
  department, or changing their workspace discards the session; the
  next task starts fresh under the new rules. Sessions never cross
  departments.
- **Drafts never use the session.** Draft-phase and
  architect-planning runs begin with nothing, have no right to act,
  and are not kept. Continuity into the execute phase rides in the
  prompt (the approved draft itself).
- **Session ids stay on this computer.** They are stored only in the
  office state file, stripped from the browser state push, config
  export/import, and the AI architect's company summary. Knowing an
  id would let a local program resume that conversation, so it is
  treated like a credential.

## Who does what

Main (the office) stores the per-employee session record and decides
which session a task belongs to. `server/ai` begins, continues, stops
and deletes the conversations, holds drafts to reading, and reports
the outcome back for main to store. Main never spawns a subscription CLI directly.

Pre-0.4.0 session ids (Claude conversation UUIDs, Cursor chat ids)
name conversations that cannot be resumed, so migration clears
them. The same is true for a Claude Code or Codex conversation that
Paseo kept: that employee begins a new one in AnyOwl.
