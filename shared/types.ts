export type AdapterKind =
  | 'mock'
  | 'claude-code'
  | 'cursor'
  | 'antigravity'
  | 'gemini'
  | 'opencode'
  | 'muse-code'
  | 'codex'
  | 'copilot'
  | 'grok'
  | 'openai-compatible';

export interface Department {
  id: string;
  name: string;
  floor: number;
  color: string;
  description: string;
  /** When true, tasks in this department may only run on internal models. */
  confidentialOnlyInternal: boolean;
  /** Adapter kinds allowed in this department; empty means all allowed. */
  allowedAdapters: AdapterKind[];
  /**
   * Estimated task dispatches allowed per local day for the whole
   * department (all members combined). 0/unset = unlimited. This is
   * a dispatch count, not token billing — see shared/budget.ts.
   */
  dailyTaskCap?: number;
}

export type EmployeeStatus = 'idle' | 'working' | 'waiting' | 'error';

/**
 * One employee's continuing conversation with an AI, one per slot
 * (kept by AnyOwl; see server/ai). The id is a credential of
 * sorts — anyone local who knows it could resume that conversation —
 * so it lives only in the saved state file on this computer: it is
 * stripped from the browser push, config export/import, and the AI
 * architect's company summary (see shared/session.ts).
 *
 * A record is bound to exactly one brain + department + workspace:
 * switching brain, moving department, or changing workspace discards
 * it instead of resuming a conversation built under other rules.
 * Confidential work gets its own record, never shared with the
 * employee's ordinary work, and records are per employee, so a
 * handoff always runs in the receiving employee's own session.
 */
export interface CliSessionRecord {
  adapter: AdapterKind;
  /** ModelConfig id the session belongs to; a different brain starts fresh. */
  brainId: string;
  /** Specific model name in use when the session was made ('' = CLI default). */
  modelName: string;
  departmentId: string;
  /** Working directory the CLI session was created in. */
  cwd: string;
  /** Id of the conversation; '' only on an unsupported marker (below). */
  sessionId: string;
  /** True once the conversation has actually begun. */
  established: boolean;
  /**
   * Set when server/ai found that this setup cannot carry a session:
   * tasks run one-shot, honestly labeled, until the boss resets the
   * session or switches brain.
   */
  unsupported?: boolean;
  /** Runs that used (or tried to establish) this session. */
  runs: number;
  updatedAt: string;
}

/** Browser-safe session summary (never carries the session id). */
export interface EmployeeSessionState {
  status: 'active' | 'none' | 'unsupported';
  /** Adapter of the employee's default brain, for the plain label. */
  adapter: AdapterKind;
  /** Runs in the current ordinary session (0 when none/unsupported). */
  runs: number;
  /** A separate confidential session exists (its details stay hidden). */
  confidentialActive: boolean;
  updatedAt: string | null;
}

export interface Employee {
  id: string;
  name: string;
  title: string;
  departmentId: string;
  /** Employee id of the manager; null reports to the boss (Santino). */
  managerId: string | null;
  isLead: boolean;
  defaultModelId: string;
  /** Specific model within the default brain (e.g. a Grok variant via Cursor); passed as --model. */
  modelName?: string;
  allowedModelIds: string[];
  fallbackModelIds: string[];
  /** Working directory for CLI adapters; must be inside the workspace allowlist. */
  workspace: string;
  /**
   * Standing instructions from the boss (role, habits, what to check
   * first), sent to this employee's brain before every task. Optional:
   * state files written before this field existed simply have none.
   */
  instructions?: string;
  /**
   * Estimated task dispatches allowed per local day for this
   * employee. 0/unset = unlimited; the department cap applies on
   * top. A dispatch count, not token billing (shared/budget.ts).
   */
  dailyTaskCap?: number;
  /**
   * Continuing conversations (their ids), one ordinary + one
   * confidential, so the employee remembers earlier tasks. Absent
   * until the first CLI-brain run, and absent in older state files
   * (ids from before 0.4.0 are cleared by migration — they name
   * conversations that cannot be resumed).
   */
  cliSessions?: { normal?: CliSessionRecord; confidential?: CliSessionRecord };
  /**
   * Present only in the state pushed to the browser: the id-free
   * summary of cliSessions for the employee card. Never saved.
   */
  sessionState?: EmployeeSessionState;
  status: EmployeeStatus;
  currentTaskId: string | null;
  color: string;
}

export interface ModelConfig {
  id: string;
  name: string;
  adapter: AdapterKind;
  /** Model name passed to the runtime/endpoint; may be empty for CLI defaults. */
  model: string;
  /** True for company-internal models; confidential tasks require this. */
  internal: boolean;
  /** OpenAI-compatible base URL, e.g. http://localhost:11434/v1 (local config only). */
  endpoint?: string;
  /** Name of the environment variable holding the API key; never the key itself. */
  apiKeyEnv?: string;
  /**
   * Boss-marked weaker brain. Its "complete" report is never trusted
   * alone: when the verification policy is on, work that ran on a
   * limited brain must show evidence and pass a reviewer employee,
   * whatever tier the task was dispatched at (shared/verification.ts).
   * Absent = standard.
   */
  capabilityTier?: 'standard' | 'limited';
}

export type TaskStatus =
  | 'queued'
  | 'awaiting_approval'
  | 'running'
  | 'done'
  | 'failed'
  | 'rejected'
  /** Closed by the boss from needs_verification without another attempt (#28). */
  | 'closed'
  | 'interrupted'
  /** Execute phase ended without proof the outward action happened; needs a human check. */
  | 'needs_verification'
  /**
   * Continuation loop stopped while the work was still incomplete
   * (round cap, daily budget cap, or the boss stopped the loop).
   * The partial result and the employee's next step are preserved;
   * the boss can continue for more rounds or cancel. Never "done".
   */
  | 'needs_attention';

/**
 * Statuses where a task still needs its employee/department and must
 * block deletion, import replacement, company replacement, and routine
 * overlap. needs_verification belongs here: the outward action may
 * already have happened, so refiring the routine could double-send,
 * and orphaning the task strands its approve-again path.
 */
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = [
  'queued',
  'running',
  'awaiting_approval',
  'needs_verification',
  // Still-unfinished work the boss must decide on (continue/cancel):
  // deleting its employee or refiring its routine would strand or
  // duplicate it, exactly like needs_verification.
  'needs_attention',
];

export const isActiveTask = (task: { status: TaskStatus }): boolean =>
  ACTIVE_TASK_STATUSES.includes(task.status);

/** Outward tasks run in two phases: draft (no outward action), then execute after approval. */
export type TaskPhase = 'draft' | 'execute';

/**
 * One line in a work chain's conversation: the boss handing work to
 * the first employee, an employee passing it to a colleague with a
 * note, a result summary, or a system note (chain stopped, cancelled).
 * Names are snapshotted so the record still reads after an employee
 * is renamed or deleted. The thread rides on every task in the chain
 * (bounded: at most MAX_CHAIN_HOPS hops), so whichever hop the boss
 * opens, the whole conversation is there.
 */
export interface ThreadMessage {
  id: string;
  at: string;
  kind: 'boss' | 'handoff' | 'result' | 'note' | 'round' | 'verification';
  fromEmployeeId: string | null;
  fromName: string;
  toEmployeeId: string | null;
  toName: string | null;
  message: string;
  /** The hop task this line belongs to. */
  taskId: string;
}

/** Hard cap on employee-to-employee hops in one work chain. */
export const MAX_CHAIN_HOPS = 8;

/**
 * Continuation loop: one prompt rarely finishes real work ("find a
 * Neihu restaurant serving lu rou fan today" may need several
 * searches). The employee ends every result with an AQ_STATUS marker
 * — complete, or incomplete with the next step — and incomplete work
 * is automatically re-dispatched to the same employee (same CLI
 * session where supported, plus a context summary in the prompt)
 * until it reports complete or the round cap stops it honestly in
 * needs_attention. See docs/continuation.md.
 */
/** Company default round cap when the boss does not pick one. */
export const DEFAULT_MAX_ROUNDS = 5;
/** Hard ceiling for a per-task/company round cap (quota guard). */
export const MAX_CONTINUATION_ROUNDS = 20;

/** A stored round-cap value, normalized: whole 1..20, else the default. */
export function maxRoundsOf(value: unknown, fallback: number = DEFAULT_MAX_ROUNDS): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    return Math.min(MAX_CONTINUATION_ROUNDS, Math.max(1, Math.floor(fallback) || DEFAULT_MAX_ROUNDS));
  }
  return Math.min(value, MAX_CONTINUATION_ROUNDS);
}

/** One finished continuation round, kept on the task for the thread/UI. */
export interface ContinuationRound {
  /** 1-based round number this entry records. */
  round: number;
  at: string;
  status: 'complete' | 'incomplete';
  /** Employee's stated next step ('' when complete or not given). */
  nextStep: string;
  /** Phase the round ran in (draft rounds never act outward). */
  phase: TaskPhase;
}

export interface TaskContinuation {
  /** Round cap for this task (boss-set, else the company default). */
  maxRounds: number;
  /** Current round, 1-based: the round running/queued, or last run. */
  round: number;
  /** Latest reported status; absent until the first round finishes. */
  status?: 'complete' | 'incomplete';
  /** Latest next step while incomplete (shown when the loop stops). */
  nextStep?: string;
  /** Finished rounds, oldest first (bounded by the round cap). */
  rounds: ContinuationRound[];
  /**
   * Rounds that server/ai reports having run for this task
   * (cross-checked against main's budget ledger). Absent in current
   * builds: continuation parsing/counting lives in main.
   */
  hostRoundsRun?: number;
  /**
   * Boss pressed Cancel while a round was running: the round is not
   * yanked mid-flight, but the loop stops after it instead of
   * re-dispatching. Cleared when the boss continues the task.
   */
  stopRequested?: boolean;
  /**
   * Handoff the employee asked for in an incomplete round: the loop
   * continues with the same employee first, and the handoff fires
   * only once the work actually reports complete.
   */
  pendingHandoff?: { to: string; note: string };
}

export interface Task {
  id: string;
  title: string;
  prompt: string;
  employeeId: string;
  departmentId: string;
  status: TaskStatus;
  /** Outward actions (send mail, comment, merge, print) need approval first. */
  outward: boolean;
  confidential: boolean;
  modelOverrideId: string | null;
  modelUsedId: string | null;
  /** Current/last phase for outward tasks; 'execute' for ordinary tasks. */
  phase: TaskPhase;
  /** Draft produced in the draft phase, shown verbatim in the approval queue. */
  draft: string | null;
  draftModelUsedId: string | null;
  /** True when the draft came from the mock adapter (never presented as real). */
  draftIsMock: boolean;
  /**
   * What the AI wants to do and may not without the person, who is
   * asked on AnyOwl's page. '' = asked, but the words are private.
   * Only while the task runs.
   */
  waitingFor?: string;
  /** What answered last, as people call it: "Claude · Opus 5.6". */
  ranAs?: string;
  /**
   * True once a tool-capable runtime has actually started the execute
   * phase, so the outward action may already have happened. Absent in
   * state files written before #28 (inferred on load for
   * needs_verification tasks).
   */
  executeAttempted?: boolean;
  result: string | null;
  /** True when the result came from the mock adapter (never presented as real). */
  resultIsMock: boolean;
  error: string | null;
  source: 'manual' | 'routine';
  routineId: string | null;
  /**
   * The office (a program with its own key, see server/office) that
   * gave this work. What such an office asks for never acts outward
   * before the boss approved it, however the request was worded.
   */
  givenByOffice?: { id: string; name: string; ref?: string };
  /**
   * Work chain (employee-to-employee passing): every hop is its own
   * real task sharing chainId (the first hop's id). hopIndex is
   * 0-based; flowEmployeeIds lists who still gets the work after this
   * hop, in order (boss-specified flow); thread is the conversation
   * so far. Absent on ordinary single tasks.
   */
  chainId?: string;
  hopIndex?: number;
  flowEmployeeIds?: string[];
  thread?: ThreadMessage[];
  /** The note the previous colleague passed with this hop, if any. */
  handoffNote?: string;
  /** Colleague names this employee may pass to (stamped at creation). */
  handoffCandidates?: string[];
  /**
   * Present only in the pushed state: a finished task's long text was
   * trimmed to a preview so one huge result cannot bloat every push.
   * The full text is fetched on demand (GET /api/tasks/:id) before
   * the detail view shows it. Never set in the saved state file.
   */
  historyTruncated?: boolean;
  /**
   * Budget reservation for a dispatch that was counted against
   * today's caps but has not started running yet. Cleared when the
   * run actually starts (the count is then spent); released if the
   * task is cancelled/passed/fails preflight before starting, so
   * work that never ran does not burn the day's budget.
   */
  budgetReservation?: { date: string; employeeId: string; departmentId: string };
  /**
   * Continuation-loop state (round x/y, per-round history, next
   * step). Stamped at creation; absent only on tasks written before
   * the loop existed, which dispatch treats as the company default.
   */
  continuation?: TaskContinuation;
  /**
   * Importance tier picked at dispatch (default routine). Drives the
   * verification gate below; absent on tasks written before tiers.
   */
  tier?: TaskTier;
  /**
   * Verification gate snapshot + state (evidence/reviewer policy in
   * force for this task, author/reviewer, attempts). Stamped at
   * creation; absent only on pre-policy tasks, which finish the old
   * way. See shared/verification.ts.
   */
  verification?: TaskVerification;
  createdAt: string;
  updatedAt: string;
}

export interface Routine {
  id: string;
  name: string;
  cron: string;
  employeeId: string;
  title: string;
  prompt: string;
  outward: boolean;
  confidential: boolean;
  enabled: boolean;
  lastRunMinute: string | null;
  lastRunAt: string | null;
  /**
   * Firings missed while the app was closed, counted at startup and
   * shown on the routine card until the next run. Missed firings are
   * never auto-run on reopen: that could spend quota or start an
   * outward action the boss did not ask for at that moment.
   */
  missedCount?: number;
  lastMissedAt?: string | null;
  /**
   * Firings that did not start while the app was running: skipped
   * because the previous task was still in progress ('overlap'), or
   * refused at dispatch ('failed', with the plain reason kept).
   * Shown on the routine card until the next successful run, so an
   * enabled routine never silently does nothing (round 23).
   */
  skippedCount?: number;
  lastSkippedAt?: string | null;
  lastSkipReason?: 'overlap' | 'failed' | 'budget' | null;
  lastSkipError?: string | null;
}

export interface Approval {
  id: string;
  taskId: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  decidedAt: string | null;
}

export interface AuditEntry {
  id: string;
  at: string;
  action: string;
  detail: string;
}

import type { OfficeTheme, SavedThemePreset } from '../protocol/look.js';
import type { TaskTier, TaskVerification, VerificationPolicy } from './verification.js';
export type { TaskTier, TaskVerification, VerificationPolicy } from './verification.js';
import type { BudgetUsage } from './budget.js';

/**
 * Persisted daily budget ledger: estimated dispatches counted today
 * (server-local day). Replaced wholesale when the day rolls over —
 * yesterday's counts are not kept, the caps simply reset at local
 * midnight. Counts only; never task titles or prompts, so a
 * confidential department's ledger entry reveals nothing but volume
 * to the boss's own UI (and it is never sent to a planning brain).
 */
export type BudgetLedger = BudgetUsage;

export interface OfficeState {
  /** Scenery theme chosen in the Theme studio; absent = Warm Wood default. */
  theme?: OfficeTheme;
  /** Office designs the boss/AI composed and saved by name. */
  themePresets?: SavedThemePreset[];
  /** Company display name, set by the setup wizard (older state files may lack it). */
  companyName?: string;
  /** Brain new employees start with; absent = demo (mock). */
  defaultModelId?: string;
  /**
   * Company default continuation round cap for new tasks (the boss
   * can override per task in the dispatch form). Absent = 5.
   */
  defaultMaxRounds?: number;
  /**
   * Verification rules (task tiers, evidence, reviewer assignment),
   * set in Organization settings — main-program policy; the AI
   * never sees it. Absent = defaults (routine ungated, important /
   * critical gated). See shared/verification.ts.
   */
  verificationPolicy?: VerificationPolicy;
  /** One-time migrations applied to persisted state. */
  meta?: {
    /** On-disk format version of state.json (see server/migrate.ts). */
    schemaVersion?: number;
    /** App version that last opened this data (upgrade detection). */
    appVersion?: string;
    /**
     * Set on the first launch after the data was migrated/upgraded;
     * the UI shows a plain "updated, everything carried over" notice
     * until the boss dismisses it.
     */
    upgradeNotice?: { fromVersion: number; toVersion: number; at: string };
    mockFallbackStripped?: boolean;
    companyCreated?: boolean;
    lastSeenAt?: string;
    /** Set in memory when persisting failed; the UI warns instead of pretending it saved. */
    saveError?: string;
  };
  /** Today's budget ledger; absent until the first counted dispatch. */
  budget?: BudgetLedger;
  /**
   * AI architect planning calls counted today (server-local day).
   * Architect calls run a real brain but are not employee dispatches,
   * so they have their own daily cap (round 41) instead of the
   * dispatch budget. Count only — never message text.
   */
  architectUsage?: { date: string; count: number };
  departments: Department[];
  employees: Employee[];
  models: ModelConfig[];
  tasks: Task[];
  routines: Routine[];
  approvals: Approval[];
  audit: AuditEntry[];
  /**
   * Present only in the state pushed to the browser: the push keeps
   * active work plus the newest slice of history (see
   * server/publicState.ts), and these are the honest full totals so
   * counts never under-report. Absent in the saved state file.
   */
  history?: {
    tasksTotal: number;
    taskCounts: Record<string, number>;
    approvalsTotal: number;
    auditTotal: number;
  };
  /**
   * Present only in the state pushed to the browser: employees whose
   * chosen specific model is no longer in their account's last known
   * model list (round 22). Derived server-side from the model catalog
   * cache on every push, never saved — the employee's setting itself
   * is kept exactly as chosen, and every surface (org chart, employee
   * table/card, task form) warns instead of silently swapping.
   */
  /**
   * Present only in the state pushed to the browser: today's
   * estimated dispatch counts per employee/department, computed
   * server-side so the day boundary is the server's local midnight
   * even when the browser is in another timezone. Absent in the
   * saved state file (the ledger above is the saved form).
   */
  budgetUsage?: BudgetUsage;
  modelWarnings?: {
    employeeId: string;
    employeeName: string;
    modelName: string;
    suggestions: string[];
  }[];
}
