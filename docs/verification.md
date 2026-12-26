# Verification: "complete" is a claim, not proof

An employee ending a round with `AQ_STATUS: complete` is reporting
its own opinion — and a weaker model reports complete just as
confidently as a strong one. So the office does not have to take
that word for it. **Verification rules live in the main program's
Organization settings**; quarterd stays thin (execution, session
binding, continuation mechanics, cancel, host budget counting,
deployment gatekeeping) and simply runs the author and reviewer
runs main queues. See the division table in
[cloud-quarterd.md](cloud-quarterd.md).

## Task tiers

Every dispatch picks a tier (default **Routine**):

| Tier      | Default rule                                         |
| --------- | ---------------------------------------------------- |
| Routine   | No gate — finishes on the author's complete report   |
| Important | Evidence section required + reviewer must approve    |
| Critical  | Evidence + reviewer, and an 8-round continuation cap |

Organization settings can change each tier: evidence on/off,
reviewer on/off, who reviews (**automatic** — the author's manager,
else their department lead, else another lead; **their manager**;
or **a specific employee**), and a per-tier round cap (blank = the
company default; a cap picked in the dispatch form still wins).
The whole policy can be switched off, which restores the old
behavior exactly. Rules are **snapshotted onto the task at
dispatch**: changing settings mid-task never weakens work already
in flight.

## Limited brains

Mark a brain **Limited / weaker** in its model settings and its
complete report is never trusted alone: work that ran on it must
show evidence and pass a reviewer whatever tier it was dispatched
at — including when it only ran as a fallback. Automatic reviewer
picking also skips limited-brain employees while another candidate
exists; a reviewer the boss named explicitly is respected as chosen.

## The gate, step by step

1. The author reports complete. For gated tiers that does **not**
   finish the task.
2. **Evidence first.** The result must carry a section starting
   with `Evidence:` (證據： works too) listing the concrete links,
   files, or commands actually checked. A missing or placeholder
   section sends the work back to the author for another round with
   the plain reason in the thread. (For a performed outward action,
   the `AQ_RESULT` evidence counts; if even that is missing, the
   task parks for the boss instead of re-executing anything.)
3. **Then the reviewer.** The same task hands off to the reviewer
   employee, who gets the original request and the submitted result
   (fenced as untrusted content) and must check the evidence —
   opening cited links/files where their tools allow — and end with
   an `AQ_REVIEW:` approve/reject verdict with a concrete reason.
   Nobody reviews their own work, and confidential work only goes
   to a reviewer who can run it on an internal model.
4. **Approve → done** (the author's result is what counts, never
   the reviewer's text; any flow/handoff fires only now).
   **Reject → back to the author** with the reviewer's reason;
   outward work returns to draft phase, so a correction needs a
   fresh boss approval. An unreadable or incomplete verdict is
   never read as approval — the reviewer is re-asked, bounded.

Every step is in the task thread (bounce, handoff, verdict) and
the audit log (`task.verification_*`).

## Bounds: rounds, budget, cancel

Verification rounds are ordinary dispatches, so the existing
guardrails all apply: author rework consumes continuation rounds
(round cap parks the task in **Stopped — needs you** with the
reason preserved), every author and reviewer run counts against
the daily budget caps before it queues (a cap parks it; Continue
resumes with the right person), and Cancel stops the loop after
the running round — including during a review. A restart during
verification parks the work unverified for Continue; it is never
marked done and never treated as an outward action that may have
happened. If nobody can review (solo office, named reviewer gone,
confidential work with no internal reviewer), dispatch is refused
up front in plain words rather than stranding finished work.

Outward drafts still go through boss approval as before; the
verification gate applies at final completion, after the approved
action reports performed.

## Honest limits

- Evidence is checked for presence and substance, not truth — that
  is the reviewer's job, and a reviewer is another AI employee, not
  independent proof. Spot-check critical work yourself.
- Demo mode verification is pretend like everything demo: the mock
  reviewer approves with the label in the thread.
- Routines and AI-architect dispatches are routine tier for now;
  dispatch important work by hand to get the gate.

---

## 中文摘要

員工回報「完成」只是一種宣稱，弱模型也一樣自信。所以**驗證規則
放在主程式的組織設定**，quarterd 保持精簡（執行、session 綁定、
continuation 機制、取消、host 預算計數、部署把關），只負責跑主程式
排給它的作者／審查者任務。

派工時選等級（預設**一般**）：一般不設關卡；**重要**和**關鍵**
預設必須附證據段落（`Evidence:` 或「證據：」列出實際查過的連結／
檔案／指令），還要一位審查員工核准才算完成（關鍵預設上限 8 輪）。
組織設定可逐級調整證據／審查開關、審查者（自動＝主管，否則部門
主管；主管；或指定員工）和輪數上限，也可以整體關閉（完全回到舊
行為）。規則在派工時快照到任務上，中途改設定不會放寬已在跑的工作。

把大腦標記為**較弱的大腦**後，它回報完成永遠不能單獨採信：不論
哪一級都要附證據＋經審查（備援跑到它也一樣）。

流程：作者回報完成 → 沒證據就退回作者重做並在對話紀錄寫明原因 →
交給審查員工查證據、給出核准／退回與具體理由 → 核准才完成（交接
也在此時才發生），退回則帶理由回作者（對外工作回草稿階段，需老闆
重新批准）。沒人能審查時派工會直接明說拒絕，不會讓做完的工作卡住。
每一輪都受輪數上限、每日預算和取消約束；驗證中重啟會停在「需要你」
等你繼續，絕不假裝完成。Demo 模式的驗證也是假裝的，會明說。
