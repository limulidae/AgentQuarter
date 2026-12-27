# Continuation loop: work keeps going until it is actually done

One prompt rarely finishes real work. "Find a Neihu restaurant serving
lu rou fan today" may need a first search, then menu checks, then
opening-hours verification. Before this feature, whatever one prompt
returned was the end of the task — complete or not.

Now every employee reports whether the whole task is actually
finished, and unfinished work automatically continues.

## Architecture boundary: thin quarterd, policy in main

|            | Main program (the office)                                                                                                                         | quarterd (background daemon)                                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owns       | Policy: max rounds (per task / tier / company default), task tiering, verification rules, reviewer assignment, budget caps, approvals, task state | Mechanics: execution, session binding, continuation parsing/counting/cancel, budget counting on the host, deployment gatekeeping                                           |
| Per round  | Sends policy (`round` + `maxRounds`) with the dispatch; reserves budget before queueing; decides next round / approval / verification hold        | Enforces the cap (refuses a round past it or already cancelled), counts rounds executed per task, parses `AQ_STATUS`, returns the verdict, kills the current CLI on cancel |
| Completion | Decides whether a `complete` claim is trusted (evidence/reviewer gate)                                                                            | Never decides — a verdict is a claim report, not proof                                                                                                                     |

API-key and demo brains run in main (no host sign-in), so main parses
their markers with the same shared parser (`shared/continuation.ts`)
and applies the same policy. Remote-host brains get the same policy
over the tunnel and return the same verdict.

## The AQ_STATUS marker

Every task prompt instructs the employee to end its reply with
exactly one final line:

```text
AQ_STATUS: {"status": "complete", "nextStep": ""}
```

or, when more searching/checking/work remains:

```text
AQ_STATUS: {"status": "incomplete", "nextStep": "<the concrete next step>"}
```

Rules applied when reading it (`parseContinuation` in
`shared/continuation.ts`, run by quarterd for CLI/remote brains and
by main for API/demo brains):

- The marker must be in the trailing verdict block (the last
  non-empty lines, alongside the optional `AQ_HANDOFF:` and, for
  outward execute, `AQ_RESULT:` lines — instructed order is handoff,
  result, status last). A marker quoted mid-output with real text
  after it is content, not a verdict.
- **No marker = complete.** Brains that predate the protocol keep
  their old one-round behavior; the prompt still instructs every
  brain to always emit it.
- An unreadable or ambiguous trailing marker (bad JSON, unknown
  status, duplicated) is **never** read as complete. It counts as
  incomplete with a "restate your status" next step, so the loop
  continues — bounded by the round cap — instead of faking done.
- The marker line is stripped from the stored draft/result; the boss
  reads the work, not the protocol.

## The loop

When a round reports `incomplete`, the same task is re-dispatched to
the same employee for the next round:

- Same dispatch path as any task (queue, routing, budget, quarterd),
  so a supported CLI session continues the same conversation
  (Claude Code / Grok Build; see [cli-sessions.md](cli-sessions.md)).
  One-shot brains (API-key, demo, remote host, unsupported CLIs) get
  a context summary in the prompt instead: round x/y, the stated
  next step, and the partial result so far, with "do not redo work
  already done".
- **Round cap:** default **5 rounds** per task. The boss can set the
  cap per task in the dispatch form (More options) and change the
  company default in Organization settings. Hard ceiling 20.
- **Each round counts** against the per-employee / per-department
  daily budget caps, exactly like a fresh dispatch, checked _before_
  the round is queued. The boss's one-time over-cap allowance for the
  first dispatch does not silently cover later rounds.
- **Cancel stops the loop.** Cancelling queued/waiting work works as
  before. Cancelling while a round runs sets main's stop flag and
  tells quarterd (`cancel-task`): quarterd refuses further rounds
  for that task and stops the current CLI run for ordinary execute
  work; draft/review runs finish first, then main parks the task.
  Either way the partial result is preserved in `needs_attention`.
  A running outward execute keeps its hard no-cancel rule (the
  action may already be in flight).

## Stopping honestly: `needs_attention`

The loop stops while still incomplete when:

- the round cap is reached,
- today's budget cap refuses another round, or
- the boss stopped it.

The task then sits in **`needs_attention`** — never `done`. The final
partial result and the employee's next step are preserved on the
task, the reason is written in plain words, and a notification fires.
From the task detail the boss can:

- **Continue for more rounds** (same employee, partial result kept;
  counts against the daily budget, with the usual one-time override),
- **Pass it to a colleague** (the partial result goes with it), or
- **Cancel** it (partial result stays on record).

## Outward actions: the approval gate is per round

- **Draft phase incomplete** → another draft round. No approval is
  asked for a half-ready draft, and nothing outward has happened.
- **Execute phase** reports `AQ_RESULT` performed _and_ `AQ_STATUS`
  incomplete (the approved action happened, but the whole request is
  not finished) → the next round goes back to **draft phase**. More
  outward action needs a fresh draft and a fresh approval; the loop
  never silently executes twice. The prompt also tells the employee
  not to perform anything beyond the approved draft to chase
  completeness.
- Execute without proof (`performed` missing/false) is unchanged:
  `needs_verification`, no loop, no retry.

## Handoffs

Continuation comes before handoff. If an incomplete round also asks
to pass work to a colleague (`AQ_HANDOFF:`), the same employee
finishes their part first; the handoff fires only once the work
reports complete. Boss-specified flows and manual passing are
unchanged; the receiving colleague inherits the task's round cap and
starts at their own round 1.

## What the boss sees

- **Thread:** once the loop engages, every round is an entry in the
  task conversation — "Round 2 of 5 — incomplete. Next step: …" plus
  that round's output — and a note when the loop stops or the boss
  continues it. A one-round complete task keeps no thread clutter.
- **Task card:** round x/y, the next step, and a progress bar once
  past round 1 (or stopped).
- **Desk monitor (walk mode):** phase plus "Round x/y"; a stopped
  task reads "Stopped — needs you". Confidential work shows the
  round count only — never the title or next step.
- **Audit log:** `task.continuation`, `task.needs_attention`,
  `task.continued_by_boss`, `task.continuation_stop_requested`.
- **History export:** round cap, current round, status, and per-round
  next steps (redacted for confidential work, like the thread).

## Honest limits

- `AQ_STATUS` is the employee's self-report, like `AQ_RESULT` — a
  claim, not proof. For routine work that claim ends the task (the
  per-round thread makes it spot-checkable). When main policy
  requires evidence or a reviewer (important/critical tier, or a
  limited brain), the complete marker alone is **not** sufficient:
  main holds the task in verification instead of marking it done
  (see docs/verification.md). quarterd's verdict never bypasses
  that hold.
- A server restart mid-loop marks the task `interrupted` (the same
  rule as any running/queued task); rounds, partial result, and next
  step are preserved, and Dispatch again starts fresh.
- Demo (mock) employees always report complete in one round, labeled
  as pretend output as before.
