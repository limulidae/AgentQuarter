import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_MAX_ROUNDS,
  isActiveTask,
  MAX_CHAIN_HOPS,
  MAX_CONTINUATION_ROUNDS,
  maxRoundsOf,
  type Department,
  type Employee,
  type ModelConfig,
  type Task,
  type TaskContinuation,
  type TaskPhase,
  type ThreadMessage,
} from '../shared/types.js';
import {
  parseContinuation,
  parseExecuteReport,
  parseHandoff,
  parseReview,
  resolveDraftPlan,
  runAdapter,
  type ContinuationReport,
} from './adapters.js';
import {
  hasEvidenceSection,
  isTaskTier,
  reviewerCandidates,
  verificationPolicyOf,
  type TaskTier,
  type TaskVerification,
} from '../shared/verification.js';
import { demoteServiceVerified, markServiceVerified, missingSpecificModels } from './services.js';
import { ai } from './ai/index.js';
import { isDemoMode, isInsideAllowlist, workDirOf, type AppConfig } from './config.js';
import { resolveCandidates } from './routing.js';
import {
  budgetBlocks,
  BudgetCapError,
  countExtraRun,
  isBudgetCapError,
  releaseBudget,
  reserveBudget,
} from './budget.js';
import type { Store } from './store.js';

export function newId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** A runtime that can actually perform an outward action (has tools). */
function isToolCapable(model: ModelConfig): boolean {
  return model.adapter !== 'mock' && model.adapter !== 'openai-compatible';
}

/**
 * A real (non-mock) runtime that may write a draft: chat APIs have no
 * tools, Claude Code/Cursor drafts are tool-restricted, and
 * Antigravity/Gemini/OpenCode drafts are blocked by default (#25/#29).
 */
function isRealDraftCapable(config: AppConfig, model: ModelConfig): boolean {
  return model.adapter !== 'mock' && resolveDraftPlan(config, model).kind !== 'blocked';
}

function blockedDraftNames(config: AppConfig, candidates: ModelConfig[]): string {
  return [
    ...new Set(
      candidates.filter((m) => isToolCapable(m) && !isRealDraftCapable(config, m)).map((m) => m.name),
    ),
  ].join(', ');
}

const MOCK_DRAFT_WAITING =
  'nothing was actually sent, commented, merged, or printed. This draft is pretend (demo), so it will never be executed as written. Connect a real AI service with tools, then approve again \u2014 a real draft will be written first for your approval.';

export interface CreateTaskInput {
  title: string;
  prompt: string;
  employeeId: string;
  outward?: boolean;
  confidential?: boolean;
  modelOverrideId?: string | null;
  source?: 'manual' | 'routine';
  routineId?: string | null;
  /** Boss-specified flow: who gets the work after this employee, in order. */
  flowEmployeeIds?: string[];
  /** Chain bookkeeping for hops after the first (set by handoff code). */
  chainId?: string;
  hopIndex?: number;
  thread?: ThreadMessage[];
  handoffNote?: string;
  /**
   * Boss explicitly allowed this one dispatch over a daily cap.
   * Manual boss paths only — routines and architect dispatches
   * never set it, so scheduled/AI work always respects caps.
   */
  budgetOverrideOnce?: boolean;
  /**
   * Continuation round cap for this task (boss-set in the dispatch
   * form). Absent = the company default (state.defaultMaxRounds,
   * itself defaulting to 5). Clamped to 1..20.
   */
  maxRounds?: number;
  /**
   * Importance tier (dispatch form; default routine). Important /
   * critical tasks must show evidence and pass a reviewer employee
   * per the org verification policy before they count as done.
   */
  tier?: TaskTier;
  /**
   * Verification floor carried across a handoff: work that already
   * required evidence/a reviewer keeps requiring it on the next
   * employee, even if the policy was relaxed since. Attempts carry
   * too, so passing work around cannot reset the rework bound.
   */
  verificationFloor?: {
    evidenceRequired: boolean;
    reviewerRequired: boolean;
    attempts: number;
    reviewAttempts: number;
  };
  /** Injectable clock for budget day boundaries (tests/scheduler). */
  now?: Date;
}

function threadMessage(
  kind: ThreadMessage['kind'],
  from: Employee | null,
  to: Employee | null,
  message: string,
  taskId: string,
): ThreadMessage {
  return {
    id: newId('msg'),
    at: new Date().toISOString(),
    kind,
    fromEmployeeId: from?.id ?? null,
    fromName: from?.name ?? 'Boss',
    toEmployeeId: to?.id ?? null,
    toName: to?.name ?? null,
    message: message.slice(0, 4000),
    taskId,
  };
}

/**
 * Why this colleague may not receive the work, or null when they may.
 * Confidential work only passes to someone whose routing actually
 * lands on an internal model — checked with the real router, so a
 * confidential department, an internal brain, and demo mode all count
 * exactly as they would at dispatch time.
 */
export function handoffRefusal(
  store: Store,
  confidential: boolean,
  fromEmployeeId: string,
  to: Employee,
): string | null {
  if (to.id === fromEmployeeId) return `${to.name} already has this work — pass it to a colleague.`;
  const department = store.state.departments.find((d) => d.id === to.departmentId);
  if (!department) return `${to.name}'s department no longer exists.`;
  if (confidential) {
    const { candidates, error } = resolveCandidates(
      to,
      department,
      { confidential: true, modelOverrideId: null },
      store.state.models,
    );
    if (error || candidates.length === 0) {
      return `This is confidential work, and ${to.name} cannot run it on an internal model (${error ?? 'no usable model'}), so it was not passed to them.`;
    }
  }
  return null;
}

/** Colleague names this employee may pass to, for the prompt. */
function handoffCandidateNames(store: Store, confidential: boolean, employee: Employee): string[] {
  return store.state.employees
    .filter((e) => !handoffRefusal(store, confidential, employee.id, e))
    .map((e) => e.name)
    .slice(0, 50);
}

/**
 * Create a task. Ordinary tasks dispatch immediately. Outward actions
 * (send mail, comment, merge, print) run in two phases:
 *   1. draft   — the agent produces the exact draft/plan, no outward effect
 *   2. execute — only after the boss approves the visible draft
 */
/** Hard ceiling on waiting/running work, enforced for every entry point. */
export const MAX_ACTIVE_TASKS = 500;

export function createTask(store: Store, config: AppConfig, input: CreateTaskInput): Task {
  const employee = store.state.employees.find((e) => e.id === input.employeeId);
  if (!employee) throw new Error(`Employee not found: ${input.employeeId}`);
  // The cap lives here, not in one route: redispatch, routines and
  // architect dispatches all funnel through createTask, so none of
  // them can pile up unbounded queued (quota-spending) work.
  if (store.state.tasks.filter(isActiveTask).length >= MAX_ACTIVE_TASKS) {
    throw new Error(
      `Too many tasks are already waiting or running (${MAX_ACTIVE_TASKS}). Let some finish, or cancel queued ones, then try again.`,
    );
  }
  const now = new Date().toISOString();
  const outward = input.outward ?? false;
  // Stamp the department's internal-only rule onto the task itself
  // (#94): the rule must survive the employee moving departments, the
  // department being relaxed/deleted, and "Dispatch again" on a
  // finished task — all of which look at the task, not the department
  // it was created in. Routing/export already treat dept-confidential
  // as confidential, so this only makes the saved record honest.
  const homeDepartment = store.state.departments.find((d) => d.id === employee.departmentId);
  const confidential = (input.confidential ?? false) || homeDepartment?.confidentialOnlyInternal === true;
  // Boss-specified flow is validated up front, all of it: a chain that
  // would break at hop 3 (deleted colleague, confidential work headed
  // outside) is refused now, in plain words, not discovered mid-chain.
  const flow = input.flowEmployeeIds ?? [];
  const hopIndex = input.hopIndex ?? 0;
  if (flow.length > 0) {
    if (hopIndex + flow.length >= MAX_CHAIN_HOPS) {
      throw new Error(
        `That flow is too long: work can pass through at most ${MAX_CHAIN_HOPS} employees in one chain.`,
      );
    }
    let previousId = employee.id;
    for (const nextId of flow) {
      const next = store.state.employees.find((e) => e.id === nextId);
      if (!next) throw new Error('Someone in that flow no longer exists. Pick the flow again.');
      const refusal = handoffRefusal(store, confidential, previousId, next);
      if (refusal) throw new Error(refusal);
      previousId = nextId;
    }
  }
  // Daily budget guardrail, enforced here in the main program
  // before the task exists and before any runtime (local adapter
  // or signed-in AI) is handed the work. Counting at
  // acceptance means queued work already holds its slot, so a
  // burst cannot queue past the cap; a task cancelled before it
  // starts releases the reservation (see cancelTask/passTask).
  // Verification policy snapshot (main-program org settings;
  // the executor never sees it): the tier's evidence/reviewer rules are
  // stamped on the task now, so changing settings mid-task cannot
  // weaken a task already in flight. A limited (weaker) brain
  // upgrades any tier to evidence + reviewer — its "complete"
  // report is never trusted alone.
  const policy = verificationPolicyOf(store.state);
  const tier: TaskTier = isTaskTier(input.tier) ? input.tier : 'routine';
  const tierPolicy = policy.tiers[tier];
  const chosenBrain = store.state.models.find(
    (m) => m.id === (input.modelOverrideId ?? employee.defaultModelId),
  );
  const limitedBrainUpgrade = policy.enabled && chosenBrain?.capabilityTier === 'limited';
  const floor = input.verificationFloor;
  const verification: TaskVerification = {
    tier,
    policyEnabled: policy.enabled,
    // A handoff floor survives a relaxed policy: the snapshot the
    // boss dispatched under cannot be weakened by passing the work.
    evidenceRequired:
      (policy.enabled && (tierPolicy.evidenceRequired || limitedBrainUpgrade)) ||
      floor?.evidenceRequired === true,
    reviewerRequired:
      (policy.enabled && (tierPolicy.reviewerRequired || limitedBrainUpgrade)) ||
      floor?.reviewerRequired === true,
    reviewerMode: tierPolicy.reviewerMode,
    policyReviewerEmployeeId: tierPolicy.reviewerEmployeeId,
    authorEmployeeId: employee.id,
    authorName: employee.name,
    authorDepartmentId: employee.departmentId,
    reviewerEmployeeId: null,
    reviewerName: null,
    state: 'not_required',
    attempts: floor?.attempts ?? 0,
    reviewAttempts: floor?.reviewAttempts ?? 0,
    ...(limitedBrainUpgrade ? { limitedBrainUpgrade: true } : {}),
  };
  if (verification.evidenceRequired || verification.reviewerRequired) {
    verification.state = 'awaiting_evidence';
  }
  if (verification.reviewerRequired) {
    // Refuse up front, in plain words, when nobody could review:
    // running the work first and stranding it unverified is worse.
    const refusal = reviewerRefusal(store, verification, employee, confidential);
    if (refusal) throw new Error(refusal);
  }
  const budgetReservation = reserveBudget(store.state, employee, homeDepartment, {
    now: input.now,
    overrideOnce: input.budgetOverrideOnce,
    audit: (action, detail) => store.audit(action, detail),
  });
  const task: Task = {
    id: newId('task'),
    title: input.title,
    prompt: input.prompt,
    employeeId: employee.id,
    departmentId: employee.departmentId,
    status: 'queued',
    outward,
    confidential,
    modelOverrideId: input.modelOverrideId ?? null,
    modelUsedId: null,
    phase: outward ? 'draft' : 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    executeAttempted: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: input.source ?? 'manual',
    routineId: input.routineId ?? null,
    budgetReservation,
    continuation: {
      // Per-task cap wins, then the tier's cap, then company default.
      maxRounds: maxRoundsOf(
        input.maxRounds,
        tierPolicy.maxRounds ?? store.state.defaultMaxRounds ?? DEFAULT_MAX_ROUNDS,
      ),
      round: 1,
      rounds: [],
    },
    tier,
    verification,
    createdAt: now,
    updatedAt: now,
  };
  // Chain fields: a flow, or a hop after the first, makes this a work
  // chain with a conversation thread the boss can read end to end.
  if (flow.length > 0 || hopIndex > 0 || input.chainId) {
    task.chainId = input.chainId ?? task.id;
    task.hopIndex = hopIndex;
    task.flowEmployeeIds = flow;
    task.handoffNote = input.handoffNote;
    task.thread = input.thread ?? [
      threadMessage('boss', null, employee, input.prompt || input.title, task.id),
    ];
  }
  task.handoffCandidates = handoffCandidateNames(store, confidential, employee);
  if (outward) {
    // Warn up front when this employee could never execute the outward
    // action (chat-only/mock only, #20) or could never write a real
    // draft because every tool-capable runtime's drafts are blocked by
    // default (Antigravity/Gemini/OpenCode, #29), instead of failing
    // right after creation or after approval.
    const department = store.state.departments.find((d) => d.id === employee.departmentId);
    const demoMode = isDemoMode(config);
    const { candidates, error: routingError } = department
      ? resolveCandidates(employee, department, task, store.state.models)
      : { candidates: [] as ModelConfig[], error: 'Department not found' };
    const toolCapable = candidates.filter(isToolCapable);
    const realDraftCapable = candidates.filter((m) => isRealDraftCapable(config, m));
    if (demoMode) {
      task.error =
        'Heads-up: demo mode cannot perform outward actions, and its draft is pretend. After a real AI service with tools is connected, approving writes a real draft first for your approval.';
    } else if (routingError || candidates.length === 0) {
      task.error = `Heads-up: ${routingError ?? 'No usable model'}. Fix the setup before this outward task can draft or execute.`;
    } else if (toolCapable.length === 0) {
      task.error = candidates.every((m) => m.adapter === 'mock')
        ? `Heads-up: ${employee.name} only has Mock (demo), so this outward action cannot be executed yet and the draft will be pretend. Give the employee a CLI runtime (Claude Code or Grok Build), then approve \u2014 a real draft will be written first.`
        : `Heads-up: ${employee.name} runs on a chat-only AI service with no tools, so this outward action cannot be executed yet. The draft will wait until the employee gets a CLI runtime (Claude Code or Grok Build).`;
    } else if (realDraftCapable.length === 0) {
      task.error =
        `Heads-up: ${employee.name}'s only tool-capable runtime(s) (${blockedDraftNames(config, candidates)}) ` +
        'have drafts blocked by default, because their draft tool restriction cannot be guaranteed, so this outward task cannot write a real draft yet. ' +
        'Add the runtime to acknowledgeDraftRisk in config.local.json, or give the employee Claude Code, Codex, or OpenCode.';
    }
  }
  store.state.tasks.unshift(task);
  store.audit(
    'task.created',
    `${employee.name} ← 「${task.title}」${outward ? ' (outward action, draft first)' : ''}${
      tier !== 'routine' ? ` (${tier} tier${verification.reviewerRequired ? ', reviewer required' : ''})` : ''
    }${
      flow.length > 0
        ? ` (flow: ${[employee, ...flow.map((id) => store.state.employees.find((e) => e.id === id))]
            .map((e) => e?.name ?? '?')
            .join(' → ')})`
        : hopIndex > 0
          ? ` (hop ${hopIndex + 1} of a work chain)`
          : ''
    }`,
  );
  store.save();
  void runTask(store, config, task.id);
  return task;
}

/**
 * Dispatch queue with two bounds:
 * - per-employee FIFO: one running task per employee, so two runs never
 *   share a workspace at once;
 * - a global cap (default 4, AQ_MAX_CONCURRENT overrides, clamped
 *   1..32): a burst of manual/routine dispatches must not spawn dozens
 *   of CLI/API runs at once and burn quota or memory.
 * Excess tasks stay visibly `queued`. Slots are released in dispatch
 * (creation) order, skipping only entries whose employee is still busy
 * — a later task for a free employee may pass a blocked one, but never
 * an earlier task for its own employee. Draft and execute phases share
 * the same gate, so approvals cannot burst past the cap either.
 */
export function maxConcurrentRuns(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AQ_MAX_CONCURRENT;
  if (raw === undefined || raw.trim() === '') return 4;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 4;
  return Math.min(32, Math.max(1, Math.floor(parsed)));
}

interface QueuedRun {
  store: Store;
  config: AppConfig;
  taskId: string;
  employeeId: string;
  resolve: () => void;
}

const pendingRuns: QueuedRun[] = [];
const activeRuns: QueuedRun[] = [];
const scheduledTasks = new Map<string, Promise<void>>();

export function runTask(store: Store, config: AppConfig, taskId: string): Promise<void> {
  const existing = scheduledTasks.get(taskId);
  if (existing) return existing;
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task || task.status === 'running') return Promise.resolve();
  let resolve!: () => void;
  const next = new Promise<void>((r) => {
    resolve = r;
  });
  scheduledTasks.set(taskId, next);
  pendingRuns.push({ store, config, taskId, employeeId: task.employeeId, resolve });
  pumpRuns();
  return next;
}

function pumpRuns(): void {
  while (activeRuns.length < maxConcurrentRuns()) {
    const index = pendingRuns.findIndex(
      (entry) => !activeRuns.some((a) => a.store === entry.store && a.employeeId === entry.employeeId),
    );
    if (index < 0) return;
    const [entry] = pendingRuns.splice(index, 1);
    activeRuns.push(entry);
    void executeRun(entry);
  }
}

async function executeRun(entry: QueuedRun): Promise<void> {
  const { store, taskId } = entry;
  try {
    await runTaskNow(store, entry.config, taskId);
  } catch (err) {
    const t = store.state.tasks.find((x) => x.id === taskId);
    if (t && (t.status === 'running' || t.status === 'queued')) {
      releaseBudget(store.state, t);
      // An outward execute phase that already started may have acted:
      // "check first", never plain "failed" inviting a resend (#44).
      const mayHaveActed = t.outward && t.executeAttempted;
      t.status = mayHaveActed ? 'needs_verification' : 'failed';
      t.error = mayHaveActed
        ? `Dispatch error after the execute phase started (${String(err instanceof Error ? err.message : err)}). The outward action may already have happened, so it was NOT retried automatically. Check whether it went through before approving or dispatching again.`
        : `Dispatch error: ${String(err instanceof Error ? err.message : err)}`;
      t.updatedAt = new Date().toISOString();
      const employee = store.state.employees.find((e) => e.id === t.employeeId);
      if (employee && employee.currentTaskId === t.id) {
        employee.status = 'error';
        employee.currentTaskId = null;
      }
      store.audit(mayHaveActed ? 'task.needs_verification' : 'task.failed', `"${t.title}": ${t.error}`);
      store.save();
    }
  } finally {
    const index = activeRuns.indexOf(entry);
    if (index >= 0) activeRuns.splice(index, 1);
    scheduledTasks.delete(taskId);
    entry.resolve();
    pumpRuns();
    // Continuation loop: an incomplete round re-queues the same task
    // for its next round (same employee, same session path). It can
    // only be scheduled now that this run has released its slot;
    // runTask dedupes, and a task cancelled while queued simply
    // never starts (runTaskNow refuses non-queued tasks).
    const settled = store.state.tasks.find((x) => x.id === taskId);
    if (settled?.status === 'queued') void runTask(store, entry.config, taskId);
  }
}

/**
 * The round's continuation report. AQ_STATUS parsing and round
 * counting live in main (server/ai only runs one prompt and
 * returns text); main policy decides what the claim means (next
 * round, budget, verification hold).
 */
function continuationReport(task: Task, result: { output: string }): ContinuationReport {
  void task;
  return parseContinuation(result.output);
}

/** Continuation state, created on first use for pre-loop tasks. */
export function ensureContinuation(store: Store, task: Task): TaskContinuation {
  if (!task.continuation || typeof task.continuation !== 'object') {
    task.continuation = {
      maxRounds: maxRoundsOf(undefined, store.state.defaultMaxRounds ?? DEFAULT_MAX_ROUNDS),
      round: 1,
      rounds: [],
    };
  }
  const cont = task.continuation;
  cont.maxRounds = maxRoundsOf(cont.maxRounds, store.state.defaultMaxRounds ?? DEFAULT_MAX_ROUNDS);
  if (!Number.isInteger(cont.round) || cont.round < 1) cont.round = 1;
  if (!Array.isArray(cont.rounds)) cont.rounds = [];
  return cont;
}

/**
 * Record a finished round on the task (and in the thread once the
 * loop has engaged, so the boss reads round 1, 2, 3… with each next
 * step in the conversation view). A one-round complete task keeps
 * no thread clutter; its round is still in continuation.rounds.
 */
function recordRound(
  task: Task,
  employee: Employee,
  report: ContinuationReport,
  phase: TaskPhase,
  cleaned: string,
): void {
  const cont = task.continuation!;
  cont.status = report.status;
  cont.nextStep = report.status === 'incomplete' ? report.nextStep : '';
  cont.rounds = [
    ...cont.rounds.filter((r) => r.round !== cont.round),
    {
      round: cont.round,
      at: new Date().toISOString(),
      status: report.status,
      nextStep: report.status === 'incomplete' ? report.nextStep : '',
      phase,
    },
  ].slice(-MAX_CONTINUATION_ROUNDS);
  const loopEngaged = report.status === 'incomplete' || cont.round > 1;
  if (!loopEngaged) return;
  if (!task.thread || task.thread.length === 0) {
    task.thread = [threadMessage('boss', null, employee, task.prompt || task.title, task.id)];
  }
  const headline =
    report.status === 'incomplete'
      ? `Round ${cont.round} of ${cont.maxRounds} — incomplete${report.nextStep ? `. Next step: ${report.nextStep}` : ''}`
      : `Round ${cont.round} of ${cont.maxRounds} — complete`;
  task.thread = [
    ...task.thread,
    threadMessage('round', employee, null, `${headline}\n${cleaned.slice(0, 1200)}`, task.id),
  ];
}

/**
 * An incomplete round: re-dispatch the same task to the same
 * employee for the next round (the run goes through the ordinary
 * queue/adapter path, so a supported CLI session continues and the
 * prompt carries the partial result + next step), or stop honestly
 * in needs_attention when the boss stopped the loop, the round cap
 * is reached, or today's budget cap refuses another dispatch.
 * The caller has already preserved the partial draft/result.
 * Each continuation round is counted against the daily budget caps
 * before it is queued, exactly like a fresh dispatch; the boss's
 * one-time over-cap allowance for the first dispatch does not
 * silently cover later rounds.
 */
function settleIncomplete(
  store: Store,
  task: Task,
  employee: Employee,
  department: Department,
  options: {
    report: ContinuationReport;
    phase: TaskPhase;
    /** Phase the next round runs in (execute-incomplete drafts again). */
    nextPhase: TaskPhase;
    cleaned: string;
    handoff?: { to: string; note: string } | null;
    routingWarning: string | null;
  },
): void {
  const cont = ensureContinuation(store, task);
  if (options.handoff) {
    // Continuation before handoff: finish your own part first; the
    // colleague gets it only once the work reports complete.
    cont.pendingHandoff = { to: options.handoff.to, note: options.handoff.note };
  }
  recordRound(task, employee, options.report, options.phase, options.cleaned);
  const nextStepText = options.report.nextStep
    ? ` Next step: ${options.report.nextStep}`
    : ' The employee did not state a next step.';
  let stopReason: 'cancelled' | 'cap' | 'budget' | null = cont.stopRequested
    ? 'cancelled'
    : cont.round >= cont.maxRounds
      ? 'cap'
      : null;
  let budgetMessage = '';
  if (!stopReason) {
    try {
      task.budgetReservation = reserveBudget(store.state, employee, department, {
        audit: (action, detail) => store.audit(action, detail),
      });
    } catch (err) {
      if (!isBudgetCapError(err)) throw err;
      stopReason = 'budget';
      budgetMessage = err.message;
    }
  }
  task.updatedAt = new Date().toISOString();
  employee.currentTaskId = null;
  if (!stopReason) {
    cont.round += 1;
    task.phase = options.nextPhase;
    task.status = 'queued';
    task.error = options.routingWarning;
    employee.status = store.state.tasks.some(
      (t) => t.employeeId === employee.id && t.id !== task.id && t.status === 'awaiting_approval',
    )
      ? 'waiting'
      : 'idle';
    store.audit(
      'task.continuation',
      `"${task.title}" round ${cont.round - 1} of ${cont.maxRounds} incomplete; ${employee.name} continues with round ${cont.round}.${nextStepText}`,
    );
    store.save();
    return;
  }
  // Stopped while still incomplete: never fake done. Partial result
  // and next step stay on the task; the boss can Continue (more
  // rounds) or Cancel from the task detail.
  task.phase = options.nextPhase;
  task.status = 'needs_attention';
  employee.status = 'waiting';
  const partialNote =
    options.phase === 'draft'
      ? 'The partial draft is preserved below.'
      : 'The partial result is preserved below.';
  task.error =
    stopReason === 'cancelled'
      ? `You stopped this after round ${cont.round} of ${cont.maxRounds}; it is still incomplete.${nextStepText} ${partialNote} Continue it for more rounds, pass it to a colleague, or cancel it.`
      : stopReason === 'cap'
        ? `Stopped at the round limit (${cont.round} of ${cont.maxRounds}) and still incomplete — not marked done.${nextStepText} ${partialNote} Continue it for more rounds, pass it to a colleague, or cancel it.`
        : `Stopped before round ${cont.round + 1} of ${cont.maxRounds}: ${budgetMessage} The work is still incomplete — not marked done.${nextStepText} ${partialNote} Continue it tomorrow, raise the limit, or cancel it.`;
  if (task.thread) {
    task.thread = [...task.thread, threadMessage('note', employee, null, task.error, task.id)];
  }
  store.audit(
    'task.needs_attention',
    `"${task.title}" stopped incomplete after round ${cont.round} of ${cont.maxRounds} (${stopReason}); partial result preserved.${nextStepText}`,
  );
  store.save();
}

/**
 * Verification gate (main-program policy; see shared/verification.ts
 * and docs/verification.md). The author's AQ_STATUS complete is a
 * claim, not proof: when the task's tier (or a limited brain)
 * requires it, the result must carry an Evidence section and a
 * reviewer employee must approve before the task finishes.
 * The executor is not involved in any of this decision-making — it
 * only executes the author/reviewer runs main queues, exactly like any
 * other dispatch, so budget caps, the queue, sessions, and cancel
 * all apply to verification rounds too.
 */

function isReviewRun(task: Task): boolean {
  return task.verification?.state === 'awaiting_review';
}

function ensureThread(task: Task, employee: Employee): ThreadMessage[] {
  if (!task.thread || task.thread.length === 0) {
    task.thread = [threadMessage('boss', null, employee, task.prompt || task.title, task.id)];
  }
  return task.thread;
}

function verificationNote(task: Task, from: Employee | null, to: Employee | null, message: string): void {
  const anchor = from ?? to;
  if (anchor) ensureThread(task, anchor);
  task.thread = [...(task.thread ?? []), threadMessage('verification', from, to, message, task.id)];
}

function idleAfterRun(store: Store, employee: Employee, exceptTaskId: string): void {
  employee.currentTaskId = null;
  employee.status = store.state.tasks.some(
    (t) => t.employeeId === employee.id && t.id !== exceptTaskId && t.status === 'awaiting_approval',
  )
    ? 'waiting'
    : 'idle';
}

/**
 * Reviewer who may actually take this task: policy candidates in
 * order, confidential eligibility checked with the real router
 * (handoffRefusal), and — unless the boss named a specific
 * reviewer — a limited-brain employee is skipped while another
 * candidate exists, since a weak reviewer would weaken the gate.
 */
function pickReviewer(store: Store, task: Task, author: Employee): Employee | null {
  const verification = task.verification;
  if (!verification) return null;
  const candidates = reviewerCandidates(
    verification.reviewerMode,
    verification.policyReviewerEmployeeId,
    author,
    store.state.employees,
  )
    .map((c) => store.state.employees.find((e) => e.id === c.id)!)
    .filter((e) => !handoffRefusal(store, task.confidential, author.id, e))
    // Round 37: real submitted work must be verified by a real,
    // non-limited brain. A mock reviewer always approves, and a
    // limited reviewer is exactly the weak judge the gate exists to
    // distrust — named reviewers included. Demo work
    // (submittedIsMock) keeps the pretend check, labelled as demo.
    .filter((e) => {
      if (verification.submittedIsMock !== false) return true;
      const brain = store.state.models.find((m) => m.id === e.defaultModelId);
      return brain !== undefined && brain.adapter !== 'mock' && brain.capabilityTier !== 'limited';
    });
  if (verification.reviewerMode !== 'employee') {
    const strong = candidates.find((e) => {
      const brain = store.state.models.find((m) => m.id === e.defaultModelId);
      return brain?.capabilityTier !== 'limited';
    });
    if (strong) return strong;
  }
  return candidates[0] ?? null;
}

/** Why nobody could review this work, or null when someone can. */
function reviewerRefusal(
  store: Store,
  verification: TaskVerification,
  author: Employee,
  confidential: boolean,
): string | null {
  const probe = { confidential, verification } as Task;
  if (pickReviewer(store, probe, author)) return null;
  const named =
    verification.reviewerMode === 'employee'
      ? store.state.employees.find((e) => e.id === verification.policyReviewerEmployeeId)
      : undefined;
  if (verification.reviewerMode === 'employee' && !named) {
    return `This ${verification.tier} task needs a reviewer, but the reviewer named in Organization settings no longer exists. Pick a reviewer there, or dispatch it as routine. Nothing was started.`;
  }
  if (named && named.id === author.id) {
    return `This ${verification.tier} task needs a reviewer, but the named reviewer is ${author.name} — nobody verifies their own work. Pick a different reviewer in Organization settings, or dispatch it to someone else. Nothing was started.`;
  }
  if (verification.submittedIsMock === false) {
    return `This ${verification.tier} task needs a reviewer on a real, full-strength brain — a demo or limited brain cannot verify real work. Give a colleague (or the named reviewer) a real brain in Organization, then Continue. The work is preserved and not marked done.`;
  }
  return `This ${verification.tier} task needs a reviewer employee, but nobody else in the office can take it${confidential ? ' on an internal model (confidential work)' : ''}. Add a colleague or manager, change the reviewer rule in Organization settings, or dispatch it as routine. Nothing was started.`;
}

/**
 * Stop the gate honestly in needs_attention: work is preserved,
 * never marked done, and Continue resumes from resumeState with
 * whoever task.employeeId now points at.
 */
function parkVerification(
  store: Store,
  task: Task,
  currentRunner: Employee | null,
  options: {
    resumeState: 'awaiting_evidence' | 'awaiting_review';
    nextEmployee: Employee | null;
    phase: TaskPhase;
    reason: string;
  },
): void {
  const verification = task.verification!;
  verification.state = 'needs_attention';
  verification.resumeState = options.resumeState;
  verification.lastReason = options.reason;
  task.phase = options.phase;
  task.status = 'needs_attention';
  if (options.nextEmployee) {
    task.employeeId = options.nextEmployee.id;
    task.departmentId = options.nextEmployee.departmentId;
  }
  task.error = `${options.reason} The work is preserved and not marked done. Continue it, pass it to a colleague, or cancel it.`;
  task.updatedAt = new Date().toISOString();
  if (currentRunner) idleAfterRun(store, currentRunner, task.id);
  const next = options.nextEmployee;
  if (next && next.id !== currentRunner?.id) next.status = 'waiting';
  verificationNote(task, currentRunner, next, task.error);
  store.audit('task.needs_attention', `"${task.title}" verification stopped: ${options.reason}`);
  store.save();
}

/**
 * Send the work back to its author for another round (evidence
 * missing or reviewer rejected). Bounded exactly like the
 * continuation loop: boss cancel, round cap, and today's budget
 * each park it in needs_attention instead of looping or faking
 * done. The next round is queued on the same task; executeRun
 * re-dispatches it once this run releases its slot.
 */
function queueAuthorRework(
  store: Store,
  task: Task,
  author: Employee,
  options: { phase: TaskPhase; feedback: string; routingWarning: string | null },
): void {
  const verification = task.verification!;
  const cont = ensureContinuation(store, task);
  verification.feedback = options.feedback;
  verification.lastReason = options.feedback;
  verification.attempts += 1;
  const department = store.state.departments.find((d) => d.id === author.departmentId);
  if (!department) {
    parkVerification(store, task, author, {
      resumeState: 'awaiting_evidence',
      nextEmployee: author,
      phase: options.phase,
      reason: `${author.name}'s department no longer exists, so the verification feedback could not be sent back.`,
    });
    return;
  }
  if (cont.stopRequested) {
    parkVerification(store, task, author, {
      resumeState: 'awaiting_evidence',
      nextEmployee: author,
      phase: options.phase,
      reason: `You stopped this before verification finished. ${options.feedback}`,
    });
    return;
  }
  if (cont.round >= cont.maxRounds) {
    parkVerification(store, task, author, {
      resumeState: 'awaiting_evidence',
      nextEmployee: author,
      phase: options.phase,
      reason: `Stopped at the round limit (${cont.round} of ${cont.maxRounds}) before verification passed. ${options.feedback}`,
    });
    return;
  }
  try {
    task.budgetReservation = reserveBudget(store.state, author, department, {
      audit: (action, detail) => store.audit(action, detail),
    });
  } catch (err) {
    if (!isBudgetCapError(err)) throw err;
    parkVerification(store, task, author, {
      resumeState: 'awaiting_evidence',
      nextEmployee: author,
      phase: options.phase,
      reason: `Stopped before the verification rework round: ${err.message} ${options.feedback}`,
    });
    return;
  }
  cont.round += 1;
  cont.status = 'incomplete';
  cont.nextStep = options.feedback.slice(0, 2000);
  verification.state = 'awaiting_evidence';
  verification.resumeState = undefined;
  task.employeeId = author.id;
  task.departmentId = author.departmentId;
  task.phase = options.phase;
  task.status = 'queued';
  task.error = options.routingWarning;
  task.updatedAt = new Date().toISOString();
  idleAfterRun(store, author, task.id);
  store.audit(
    'task.verification_rework',
    `"${task.title}" sent back to ${author.name} (round ${cont.round} of ${cont.maxRounds}): ${options.feedback}`,
  );
  store.save();
}

/**
 * Hand the submitted result to the reviewer employee: same task,
 * assignee switches to the reviewer for one review run (their own
 * brain/session/budget), then back to the author on rejection.
 * The submitted text is snapshotted so the review run can never
 * overwrite the work under review.
 */
function queueReview(
  store: Store,
  task: Task,
  author: Employee,
  options: { text: string; isMock: boolean; routingWarning: string | null },
): void {
  const verification = task.verification!;
  const cont = ensureContinuation(store, task);
  verification.submittedKind = 'result';
  verification.submittedText = options.text;
  verification.submittedIsMock = options.isMock;
  verification.attempts += 1;
  const reviewer = pickReviewer(store, task, author);
  if (!reviewer) {
    parkVerification(store, task, author, {
      resumeState: 'awaiting_review',
      nextEmployee: author,
      phase: 'execute',
      reason:
        reviewerRefusal(store, verification, author, task.confidential) ??
        'No reviewer employee is available for this work.',
    });
    return;
  }
  verification.reviewerEmployeeId = reviewer.id;
  verification.reviewerName = reviewer.name;
  if (cont.stopRequested) {
    parkVerification(store, task, author, {
      resumeState: 'awaiting_review',
      nextEmployee: reviewer,
      phase: 'execute',
      reason: `You stopped this before ${reviewer.name} could verify it.`,
    });
    return;
  }
  const reviewerDepartment = store.state.departments.find((d) => d.id === reviewer.departmentId);
  if (!reviewerDepartment) {
    parkVerification(store, task, author, {
      resumeState: 'awaiting_review',
      nextEmployee: reviewer,
      phase: 'execute',
      reason: `${reviewer.name}'s department no longer exists, so the review could not start.`,
    });
    return;
  }
  try {
    task.budgetReservation = reserveBudget(store.state, reviewer, reviewerDepartment, {
      audit: (action, detail) => store.audit(action, detail),
    });
  } catch (err) {
    if (!isBudgetCapError(err)) throw err;
    parkVerification(store, task, author, {
      resumeState: 'awaiting_review',
      nextEmployee: reviewer,
      phase: 'execute',
      reason: `Stopped before ${reviewer.name} could verify this: ${err.message}`,
    });
    return;
  }
  verification.state = 'awaiting_review';
  verification.resumeState = undefined;
  verification.feedback = undefined;
  // The author's per-task brain override must not steer the
  // reviewer's run (routing prefers the override); stash and clear.
  verification.authorModelOverrideId = task.modelOverrideId ?? null;
  task.modelOverrideId = null;
  task.employeeId = reviewer.id;
  task.departmentId = reviewer.departmentId;
  task.phase = 'execute';
  task.status = 'queued';
  task.error = options.routingWarning;
  task.updatedAt = new Date().toISOString();
  idleAfterRun(store, author, task.id);
  verificationNote(
    task,
    author,
    reviewer,
    `${author.name} reported this ${verification.tier} task complete. ${reviewer.name} verifies the evidence before it counts as done.`,
  );
  store.audit(
    'task.verification_review',
    `"${task.title}" (${verification.tier}) handed to reviewer ${reviewer.name}; not done until approved`,
  );
  store.save();
}

/** Finalize a completed result as done and pass the chain on. */
function finalizeDone(
  store: Store,
  config: AppConfig,
  task: Task,
  author: Employee,
  options: {
    text: string;
    isMock: boolean;
    modelName: string;
    routingWarning: string | null;
    handoff: { to: string; note: string } | null;
  },
): void {
  task.status = 'done';
  task.result = options.text;
  task.resultIsMock = options.isMock;
  task.error = options.routingWarning;
  task.employeeId = author.id;
  task.departmentId = author.departmentId;
  idleAfterRun(store, author, task.id);
  task.updatedAt = new Date().toISOString();
  store.audit(
    options.isMock && options.text.startsWith('[Warning:') ? 'task.done_mock_fallback' : 'task.done',
    `"${task.title}" completed by ${author.name} via ${options.modelName}${options.isMock ? ' (mock, fake)' : ''}${
      task.verification?.state === 'approved' && task.verification.reviewerName
        ? `; verified by ${task.verification.reviewerName}`
        : ''
    }`,
  );
  store.save();
  const pendingHandoff = task.continuation?.pendingHandoff;
  if (task.continuation) task.continuation.pendingHandoff = undefined;
  passOnAfterDone(
    store,
    config,
    task,
    author,
    options.handoff ?? (pendingHandoff ? { ...pendingHandoff } : null),
  );
}

/**
 * The author reported complete. Policy decides whether that is
 * enough: evidence first, then reviewer approval, then done.
 * A complete marker from any brain — weak or strong — never
 * finalizes a gated task by itself.
 */
function settleComplete(
  store: Store,
  config: AppConfig,
  task: Task,
  author: Employee,
  options: {
    text: string;
    isMock: boolean;
    model: ModelConfig;
    routingWarning: string | null;
    handoff: { to: string; note: string } | null;
    /** AQ_RESULT evidence for a performed outward action. */
    outwardEvidence?: string | null;
  },
): void {
  const verification = task.verification;
  // A limited brain discovered only at run time (fallback) upgrades
  // the gate now, before anything is marked done.
  if (
    verification?.policyEnabled &&
    options.model.capabilityTier === 'limited' &&
    (!verification.evidenceRequired || !verification.reviewerRequired)
  ) {
    verification.evidenceRequired = true;
    verification.reviewerRequired = true;
    verification.limitedBrainUpgrade = true;
    verificationNote(
      task,
      author,
      null,
      `This ran on ${options.model.name}, a limited brain, so its complete report is not trusted alone: evidence and a reviewer are required.`,
    );
  }
  if (!verification || (!verification.evidenceRequired && !verification.reviewerRequired)) {
    if (verification) verification.state = 'not_required';
    finalizeDone(store, config, task, author, {
      text: options.text,
      isMock: options.isMock,
      modelName: options.model.name,
      routingWarning: options.routingWarning,
      handoff: options.handoff,
    });
    return;
  }
  task.result = options.text;
  task.resultIsMock = options.isMock;
  if (options.handoff) verification.pendingHandoff = { ...options.handoff };
  const outwardEvidence = (options.outwardEvidence ?? '').trim();
  const evidenceOk =
    !verification.evidenceRequired ||
    hasEvidenceSection(options.text) ||
    (task.outward && outwardEvidence.length >= 8 && !/mock/i.test(outwardEvidence));
  if (!evidenceOk) {
    const feedback =
      `Verification: this is ${verification.tier} work and the result has no Evidence section, so it is not done yet. ` +
      `Add a section starting with "Evidence:" listing the concrete links, files, or commands you actually checked and what they showed, then report complete again.`;
    verificationNote(task, author, author, feedback);
    store.audit('task.verification_evidence_missing', `"${task.title}": ${feedback}`);
    if (task.outward) {
      // The approved action already happened; re-running execute to
      // collect evidence could repeat it. Park for the boss:
      // Continue drafts an evidence/corrective report for fresh
      // approval instead of executing anything again.
      verification.feedback = `${feedback} The outward action already happened — do not repeat it; draft the evidence report (or a correction) for the boss to approve.`;
      parkVerification(store, task, author, {
        resumeState: 'awaiting_evidence',
        nextEmployee: author,
        phase: 'draft',
        reason: feedback,
      });
      return;
    }
    queueAuthorRework(store, task, author, {
      phase: 'execute',
      feedback,
      routingWarning: options.routingWarning,
    });
    return;
  }
  verification.feedback = undefined;
  if (verification.reviewerRequired) {
    queueReview(store, task, author, {
      text: options.text,
      isMock: options.isMock,
      routingWarning: options.routingWarning,
    });
    return;
  }
  verification.state = 'approved';
  finalizeDone(store, config, task, author, {
    text: options.text,
    isMock: options.isMock,
    modelName: options.model.name,
    routingWarning: options.routingWarning,
    handoff: options.handoff,
  });
}

/**
 * The reviewer finished a review run. Approve finalizes the
 * author's submitted result (never the reviewer's text); reject
 * sends it back to the author with the reviewer's reason; an
 * unreadable/incomplete verdict re-asks the reviewer, bounded by
 * the round cap, budget, and boss cancel like everything else.
 */
function settleReview(
  store: Store,
  config: AppConfig,
  task: Task,
  reviewer: Employee,
  options: { output: string; isMock: boolean; model: ModelConfig; routingWarning: string | null },
): void {
  const verification = task.verification!;
  const cont = ensureContinuation(store, task);
  verification.reviewAttempts += 1;
  const report = parseReview(options.output);
  const continuation = parseContinuation(options.output);
  const author = store.state.employees.find((e) => e.id === verification.authorEmployeeId);
  const submitted = verification.submittedText ?? task.result ?? '';
  const submittedIsMock = verification.submittedIsMock === true;

  // Round 37, defence in depth behind pickReviewer: a verdict that
  // actually ran on mock/limited (fallback, brain changed mid-review)
  // never approves real work. Park honestly for the boss instead.
  if (
    !submittedIsMock &&
    (options.isMock || options.model.adapter === 'mock' || options.model.capabilityTier === 'limited')
  ) {
    const why =
      `${reviewer.name}'s review ran on ${options.model.name}` +
      `${options.isMock || options.model.adapter === 'mock' ? ' (demo)' : ' (a limited brain)'}, ` +
      `so its verdict cannot verify real work. Give the reviewer a real, full-strength brain ` +
      `in Organization, then Continue.`;
    verificationNote(task, reviewer, author ?? null, why);
    store.audit('task.verification_reviewer_too_weak', `"${task.title}": ${why}`);
    parkVerification(store, task, reviewer, {
      resumeState: 'awaiting_review',
      nextEmployee: reviewer,
      phase: 'execute',
      reason: why,
    });
    return;
  }

  if (report.verdict === null || continuation.status === 'incomplete') {
    const why =
      continuation.status === 'incomplete'
        ? `${reviewer.name} reported the review itself incomplete${continuation.nextStep ? `: ${continuation.nextStep}` : ''}.`
        : `${reviewer.name}'s review had no readable approve/reject verdict, so it was not trusted.`;
    verificationNote(task, reviewer, reviewer, why);
    store.audit('task.verification_verdict_invalid', `"${task.title}": ${why}`);
    if (cont.stopRequested || verification.reviewAttempts >= cont.maxRounds) {
      parkVerification(store, task, reviewer, {
        resumeState: 'awaiting_review',
        nextEmployee: reviewer,
        phase: 'execute',
        reason: cont.stopRequested
          ? `You stopped this during verification. ${why}`
          : `Stopped after ${verification.reviewAttempts} review attempts without a readable verdict. ${why}`,
      });
      return;
    }
    const department = store.state.departments.find((d) => d.id === reviewer.departmentId);
    if (!department) {
      parkVerification(store, task, reviewer, {
        resumeState: 'awaiting_review',
        nextEmployee: reviewer,
        phase: 'execute',
        reason: `${reviewer.name}'s department no longer exists, so the review could not continue.`,
      });
      return;
    }
    try {
      task.budgetReservation = reserveBudget(store.state, reviewer, department, {
        audit: (action, detail) => store.audit(action, detail),
      });
    } catch (err) {
      if (!isBudgetCapError(err)) throw err;
      parkVerification(store, task, reviewer, {
        resumeState: 'awaiting_review',
        nextEmployee: reviewer,
        phase: 'execute',
        reason: `Stopped before ${reviewer.name} could re-review this: ${err.message}`,
      });
      return;
    }
    verification.feedback = `${why} End with exactly one AQ_REVIEW approve/reject line with a concrete reason.`;
    task.status = 'queued';
    task.error = options.routingWarning;
    task.updatedAt = new Date().toISOString();
    idleAfterRun(store, reviewer, task.id);
    store.save();
    return;
  }

  const reason = report.reason || (report.verdict === 'approve' ? 'evidence checked' : 'needs fixing');
  // Review is over: the author's brain override belongs to the task again.
  if (verification.authorModelOverrideId !== undefined) {
    task.modelOverrideId = verification.authorModelOverrideId;
    verification.authorModelOverrideId = undefined;
  }
  verification.submittedText = undefined;
  verification.lastReason = reason;
  verification.feedback = undefined;
  verificationNote(
    task,
    reviewer,
    author ?? null,
    report.verdict === 'approve'
      ? `${reviewer.name} verified this ${verification.tier} work and approved it: ${reason}${options.isMock ? ' (demo — pretend check)' : ''}`
      : `${reviewer.name} rejected this ${verification.tier} work: ${reason}`,
  );
  store.audit(
    report.verdict === 'approve' ? 'task.verification_approved' : 'task.verification_rejected',
    `"${task.title}" ${report.verdict === 'approve' ? 'approved' : 'rejected'} by reviewer ${reviewer.name}: ${reason}`,
  );

  if (report.verdict === 'approve') {
    if (cont.stopRequested) {
      parkVerification(store, task, reviewer, {
        resumeState: 'awaiting_review',
        nextEmployee: reviewer,
        phase: 'execute',
        reason: `You stopped this during verification, so ${reviewer.name}'s approval was recorded but the task was not finished.`,
      });
      return;
    }
    verification.state = 'approved';
    verification.resumeState = undefined;
    const handoff = verification.pendingHandoff ?? null;
    verification.pendingHandoff = undefined;
    idleAfterRun(store, reviewer, task.id);
    if (!author) {
      // Author deleted mid-review: the verified result still counts,
      // recorded under the author's snapshot name in the thread.
      task.status = 'done';
      task.result = submitted;
      task.resultIsMock = submittedIsMock;
      task.error = options.routingWarning;
      task.updatedAt = new Date().toISOString();
      store.audit(
        'task.done',
        `"${task.title}" verified by ${reviewer.name}; author no longer in the office`,
      );
      store.save();
      return;
    }
    finalizeDone(store, config, task, author, {
      text: submitted,
      isMock: submittedIsMock,
      modelName: options.model.name,
      routingWarning: options.routingWarning,
      handoff,
    });
    return;
  }

  // Reject: back to the author with the reviewer's concrete reason.
  // Outward work returns to draft phase — any correction needs a
  // fresh boss approval, never a silent second execute.
  const feedback = `Reviewer ${reviewer.name} rejected this ${verification.tier} work: ${reason} Fix that, keep the Evidence section current, then report complete again.`;
  if (!author) {
    verification.feedback = feedback;
    parkVerification(store, task, reviewer, {
      resumeState: 'awaiting_evidence',
      nextEmployee: reviewer,
      phase: task.outward ? 'draft' : 'execute',
      reason: `${feedback} ${verification.authorName} is no longer in the office, so pass it to a colleague to fix.`,
    });
    return;
  }
  idleAfterRun(store, reviewer, task.id);
  queueAuthorRework(store, task, author, {
    phase: task.outward ? 'draft' : 'execute',
    feedback,
    routingWarning: options.routingWarning,
  });
}

async function runTaskNow(store: Store, config: AppConfig, taskId: string): Promise<void> {
  const task = store.state.tasks.find((t) => t.id === taskId);
  // Only a queued task may start: a task cancelled/closed/rejected while
  // waiting in the per-employee chain must not run when its turn comes.
  if (!task || task.status !== 'queued') return;
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  const department = store.state.departments.find((d) => d.id === task.departmentId);
  if ((!employee || !department) && isReviewRun(task)) {
    // The reviewer (or their department) vanished while the review
    // was queued: the submitted work is preserved unverified, never
    // failed away or marked done. Continue re-picks a reviewer.
    releaseBudget(store.state, task);
    parkVerification(store, task, employee ?? null, {
      resumeState: 'awaiting_review',
      nextEmployee: employee ?? null,
      phase: 'execute',
      reason: `The reviewer for this ${task.verification!.tier} task no longer exists, so it could not be verified.`,
    });
    return;
  }
  if (!employee || !department) {
    // Never leave a task queued forever because its employee/department was
    // deleted or removed by an import: fail it visibly and close approvals.
    const missing = !employee ? `employee ${task.employeeId}` : `department ${task.departmentId}`;
    task.status = 'failed';
    task.error = `Cannot run: ${missing} no longer exists (deleted or removed by config import)`;
    task.updatedAt = new Date().toISOString();
    for (const approval of store.state.approvals) {
      if (approval.taskId === task.id && approval.status === 'pending') {
        approval.status = 'rejected';
        approval.decidedAt = task.updatedAt;
      }
    }
    releaseBudget(store.state, task);
    store.audit('task.failed', `"${task.title}": ${task.error}`);
    store.save();
    return;
  }
  let phase: TaskPhase = task.phase;

  const fail = (message: string) => {
    if (isReviewRun(task)) {
      // A reviewer run failing must not fail the author's work:
      // park unverified with the submitted result preserved.
      releaseBudget(store.state, task);
      parkVerification(store, task, employee, {
        resumeState: 'awaiting_review',
        nextEmployee: employee,
        phase: 'execute',
        reason: `Verification by ${employee.name} could not run: ${message}`,
      });
      return;
    }
    // A failure before the run started releases the reservation;
    // after it started the count is spent (reservation cleared).
    releaseBudget(store.state, task);
    task.status = 'failed';
    task.error = message;
    task.updatedAt = new Date().toISOString();
    employee.status = 'error';
    employee.currentTaskId = null;
    store.audit('task.failed', `"${task.title}"${phase === 'draft' ? ' (draft phase)' : ''}: ${message}`);
    store.save();
  };

  const needsVerification = (message: string, result: string | null, resultIsMock: boolean) => {
    task.status = 'needs_verification';
    task.result = result;
    task.resultIsMock = resultIsMock;
    task.error = message;
    task.updatedAt = new Date().toISOString();
    employee.status = 'error';
    employee.currentTaskId = null;
    store.audit('task.needs_verification', `"${task.title}": ${message}`);
    store.save();
  };

  // Nothing was attempted: park the task back in the approval queue with
  // a fresh pending approval instead of spending the approval (#20/#26).
  const returnToApproval = (message: string, auditDetail: string) => {
    // Nothing ran in this attempt: the execute reservation is
    // released, and approving again re-checks the cap then.
    releaseBudget(store.state, task);
    task.status = 'awaiting_approval';
    task.error = message;
    task.updatedAt = new Date().toISOString();
    employee.status = 'waiting';
    employee.currentTaskId = null;
    if (!store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending')) {
      store.state.approvals.unshift({
        id: newId('approval'),
        taskId: task.id,
        status: 'pending',
        createdAt: task.updatedAt,
        decidedAt: null,
      });
    }
    store.audit('task.awaiting_approval', auditDetail);
    store.save();
  };

  // Preflight failures (routing, workspace) happen before any runtime
  // starts, so nothing was attempted in this attempt. For an approved
  // outward draft that must not burn the approval and kill the draft:
  // park it back in the approval queue so the boss can fix the setup
  // and approve the same draft again. When a previous attempt may
  // already have acted, say so instead of promising nothing was sent.
  const preflightFail = (message: string) => {
    if (isReviewRun(task)) {
      releaseBudget(store.state, task);
      parkVerification(store, task, employee, {
        resumeState: 'awaiting_review',
        nextEmployee: employee,
        phase: 'execute',
        reason: `Verification by ${employee.name} could not start: ${message}`,
      });
      return;
    }
    if (task.outward && phase === 'execute' && task.draft !== null && !task.draftIsMock) {
      returnToApproval(
        task.executeAttempted
          ? `${message} Nothing was attempted this time, but an earlier attempt may already have acted — check before approving again. Your approved draft is preserved.`
          : `${message} Nothing was sent. Your approved draft is preserved: fix the setup, then approve again.`,
        `"${task.title}" could not start executing (${message}); draft preserved, awaiting a fresh approval`,
      );
      return;
    }
    fail(message);
  };

  const demoMode = isDemoMode(config);
  let {
    candidates,
    error,
    warning: routingWarning,
  } = resolveCandidates(employee, department, task, store.state.models);
  // #91: a specific modelName on an internal brain is overridden for
  // safety — say so on the task and in the audit log instead of
  // silently running a different model than the one picked. Kept in
  // task.error through completion (done/draft paths below preserve a
  // routing warning instead of clearing it).
  // Round 22: a chosen specific model that vanished from the
  // account's last known list is still sent exactly as chosen (never
  // silently swapped) — but the task says so up front, with the
  // closest current alternatives, instead of failing mysteriously.
  // Only when the default brain will actually run: an override to a
  // different brain does not use the specific model at all.
  const missingWarning =
    !demoMode && !error && candidates.some((m) => m.id === employee.defaultModelId)
      ? missingSpecificModels(config, store.state).find((w) => w.employeeId === employee.id)
      : undefined;
  const missingText = missingWarning
    ? `Note: ${employee.name}'s chosen model "${missingWarning.modelName}" is no longer in this account's model list. It was sent exactly as chosen — nothing was swapped — so this task may fail until you pick another model in Organization.${missingWarning.suggestions.length > 0 ? ` Closest now: ${missingWarning.suggestions.join(', ')}.` : ''}`
    : null;
  const combinedWarning = [routingWarning, missingText].filter(Boolean).join(' ') || null;
  if (combinedWarning && !demoMode && !error) {
    if (task.error !== combinedWarning) {
      task.error = combinedWarning;
      store.audit('task.model_name_ignored', `"${task.title}": ${combinedWarning}`);
      store.save();
    }
    routingWarning = combinedWarning;
  } else {
    routingWarning = null;
  }
  if (demoMode) {
    // Demo mode must never run a real agent, spend quota, or act outward,
    // no matter what model each employee is assigned to (seed employees
    // ship assigned to real CLIs). Force the mock adapter for everyone.
    const mock =
      store.state.models.find((m) => m.adapter === 'mock') ??
      ({ id: 'mock', name: 'Mock (demo)', adapter: 'mock', model: '', internal: true } as const);
    candidates = [mock];
    error = null;
  }
  if (error || candidates.length === 0) {
    preflightFail(error ?? 'No usable model');
    return;
  }
  // A pretend (mock/demo) draft must never be executed by a real runtime
  // (#26): approving it after connecting a real service writes a real
  // draft first and asks for approval of that. This guard covers every
  // path into the execute phase (approval, approve-again, restart
  // recovery, legacy state), not just decideApproval.
  if (!isReviewRun(task) && task.outward && task.draftIsMock && (phase === 'execute' || !demoMode)) {
    const realDraftCapable = demoMode ? [] : candidates.filter((m) => isRealDraftCapable(config, m));
    if (phase === 'execute' && realDraftCapable.length > 0) {
      task.phase = 'draft';
      phase = 'draft';
      candidates = realDraftCapable;
      task.error =
        'That draft was pretend (demo), so it will not be executed. A real draft is being written first; approve the real draft before anything is sent.';
      store.audit(
        'task.redraft',
        `"${task.title}": pretend demo draft will not be executed; writing a real draft for a fresh approval`,
      );
      store.save();
    } else if (phase === 'draft' && realDraftCapable.length > 0) {
      // Re-drafting after a mock draft: never fall back to mock again.
      candidates = realDraftCapable;
    } else {
      task.phase = 'draft';
      const blocked = blockedDraftNames(config, candidates);
      returnToApproval(
        blocked
          ? `Nothing was sent. This draft is pretend (demo), and drafts are blocked by default for ${blocked}, so a real draft cannot be written yet. Add the runtime to acknowledgeDraftRisk in config.local.json, or give this employee Claude Code, Codex, or OpenCode, then approve again \u2014 a real draft will be written first for your approval.`
          : `Demo mode: ${MOCK_DRAFT_WAITING}`,
        `"${task.title}" cannot execute a pretend demo draft yet; awaiting a fresh approval to write a real draft first`,
      );
      return;
    }
  }
  // Outward execute phase: exactly one attempt, never a fallback retry.
  // If the first runtime fails or times out, the action may already have
  // happened; retrying on another model could send/comment/merge twice.
  const outwardExecute = task.outward && phase === 'execute' && !isReviewRun(task);
  if (outwardExecute) {
    // Tool-less runtimes (chat API, mock/demo) cannot perform an outward
    // action at all. Skipping them BEFORE anything runs is safe — nothing
    // has been attempted yet — so an employee whose default is chat-only
    // but whose fallback is a CLI still executes via the CLI (#20).
    const toolCapable = candidates.filter((m) => m.adapter !== 'mock' && m.adapter !== 'openai-compatible');
    if (toolCapable.length === 0) {
      // Nothing was attempted and nothing was sent. Do not spend the
      // approval into a dead end: return the task to awaiting_approval
      // with a fresh pending approval so the user can fix the setup
      // (connect a CLI runtime / leave demo mode) and approve the same
      // draft again. The draft is preserved verbatim.
      const first = candidates[0];
      const realDraft = task.draft !== null && !task.draftIsMock;
      returnToApproval(
        first?.adapter === 'mock'
          ? realDraft
            ? 'This approved draft was written by a real AI, but only demo mode is available now, so nothing was sent. Your draft is preserved: reconnect your AI service, then approve again.'
            : `Demo mode: ${MOCK_DRAFT_WAITING}`
          : `"${first?.name ?? 'This AI service'}" is a chat-only AI service with no tools, so it cannot actually send, comment, merge, or print. Nothing was performed. Give this employee a CLI runtime (Claude Code or Grok Build), then approve again.`,
        `"${task.title}" cannot execute yet (no tool-capable runtime); draft preserved, awaiting a fresh approval`,
      );
      return;
    }
    if (toolCapable[0].id !== candidates[0].id) {
      store.audit(
        'task.execute_model_skipped',
        `"${task.title}": skipped tool-less "${candidates[0].name}" for execute phase, using "${toolCapable[0].name}" (nothing had been attempted yet)`,
      );
    }
    candidates = toolCapable.slice(0, 1);
  }

  // Draft phase runs in the employee workspace by default (allowlist-checked,
  // read-only tools) so it can see the repo/PR context it must draft about.
  // Set draftUseEmployeeWorkspace:false in config.local.json to isolate
  // drafts in an empty directory instead.
  const useIsolatedDraftDir = phase === 'draft' && !config.draftUseEmployeeWorkspace;
  const cwd = useIsolatedDraftDir
    ? join(config.dataDir, 'draft-workspaces', task.id)
    : employee.workspace || join(workDirOf(config), employee.id);
  if (!useIsolatedDraftDir && !isInsideAllowlist(cwd, config.workspaces)) {
    preflightFail(
      `Employee workspace is not in the allowlist: ${cwd} (add it to workspaces in config.local.json)`,
    );
    return;
  }
  try {
    mkdirSync(cwd, { recursive: true });
  } catch (err) {
    preflightFail(
      `Could not prepare the workspace folder ${cwd}: ${String(err instanceof Error ? err.message : err)}`,
    );
    return;
  }

  // The run is really starting (next stop: the adapter, local or
  // signed-in AI). The reservation counted at dispatch is now
  // spent; a task with none (queued before guardrails existed, or
  // approved in an older version) is counted now so usage stays
  // honest — the cap stops the next dispatch, not this one.
  if (task.budgetReservation) {
    task.budgetReservation = undefined;
  } else {
    countExtraRun(store.state, employee.id, department.id);
  }
  task.status = 'running';
  employee.status = 'working';
  employee.currentTaskId = task.id;
  task.updatedAt = new Date().toISOString();
  store.save();

  const failures: string[] = [];
  let outwardEvidence: string | null = null;
  // Marking a service verified writes config.local.json; a failure there
  // must never lose a finished result or mislabel an outward action (#44).
  // It runs only after the result is stored, and errors are logged only.
  const markVerifiedSafely = (modelId: string, isMock: boolean) => {
    if (isMock) return;
    try {
      markServiceVerified(config, modelId);
    } catch (err) {
      console.error(
        `Could not mark service verified for ${modelId}: ${String(err instanceof Error ? err.message : err)}`,
      );
    }
  };
  // Mirror image: a failure that proves the service itself can no
  // longer run (key/sign-in rejected, allowance used up) demotes its
  // "verified working" label at once, with an audit entry naming the
  // reason. Ordinary failures carry no failureKind and change
  // nothing. Writing config must never lose the task outcome.
  const demoteVerifiedSafely = (modelId: string, kind: 'auth' | 'quota' | undefined) => {
    if (!kind) return;
    try {
      const name = demoteServiceVerified(config, modelId, kind);
      if (name) {
        store.audit(
          'service.verified_demoted',
          `${name} is no longer marked "verified working": a task just proved ${
            kind === 'auth' ? 'its key/sign-in is being rejected' : 'its allowance is used up'
          }. It verifies again when a task or test next succeeds.`,
        );
      }
    } catch (err) {
      console.error(
        `Could not demote service verified for ${modelId}: ${String(err instanceof Error ? err.message : err)}`,
      );
    }
  };
  for (const [candidateIndex, model] of candidates.entries()) {
    if (candidateIndex > 0 && task.continuation?.stopRequested) {
      // Boss cancelled mid-round: no fallback brain may start.
      break;
    }
    if (candidateIndex > 0 && !demoMode) {
      // A fallback attempt has not started yet, so current policy —
      // not the policy at run start — decides whether it may run
      // (round 27). Candidates were resolved as live state objects:
      // un-marking a brain internal, repointing its endpoint, or
      // deleting it while the primary was in flight used to be
      // ignored, and a confidential task's fallback then ran on a
      // brain the boss had just stopped trusting. Re-resolve against
      // current state and require the same brain, unchanged.
      const currentEmployee = store.state.employees.find((e) => e.id === task.employeeId);
      const currentDepartment = store.state.departments.find((d) => d.id === task.departmentId);
      const fresh =
        currentEmployee && currentDepartment
          ? resolveCandidates(currentEmployee, currentDepartment, task, store.state.models).candidates.find(
              (m) => m.id === model.id,
            )
          : undefined;
      const unchanged =
        fresh !== undefined &&
        fresh.adapter === model.adapter &&
        fresh.model === model.model &&
        (fresh.endpoint ?? '') === (model.endpoint ?? '') &&
        fresh.internal === model.internal;
      if (!unchanged) {
        const message =
          `${model.name}: skipped — this AI service was changed or removed while the previous ` +
          'attempt was running, so the fallback was not started under the old setup';
        failures.push(message);
        store.audit('task.fallback_skipped', `「${task.title}」${message}`);
        store.save();
        continue;
      }
    }
    task.modelUsedId = model.id;
    // Remember the marker from any earlier attempt (#89): restoring
    // a blanket false after a failed save would erase the warning
    // that an earlier attempt may already have sent this.
    const executeAttemptedBefore = task.executeAttempted;
    if (outwardExecute) {
      task.executeAttempted = true;
      // The attempt marker must be on disk before the action runs: if
      // saving is failing (full disk, read-only folder) and the server
      // restarts, the approval would resurrect as pending and the boss
      // could approve the same outward action twice. Nothing has been
      // attempted yet, so park it back in the approval queue instead.
      if (!store.save()) {
        task.executeAttempted = executeAttemptedBefore;
        returnToApproval(
          executeAttemptedBefore
            ? 'Nothing was attempted this time, but an earlier attempt may already have acted — check before approving again. Agent Quarter could not save its data just now (see the save warning), so executing could not be recorded safely. Free up disk space or fix the folder first.'
            : 'Nothing was sent: Agent Quarter could not save its data just now (see the save warning), so executing could not be recorded safely. Free up disk space or fix the folder, then approve again.',
          `"${task.title}" not executed: state could not be saved first; draft preserved, awaiting a fresh approval${executeAttemptedBefore ? '; an earlier attempt may already have acted' : ''}`,
        );
        return;
      }
    } else {
      store.save();
    }
    const result = await runAdapter(config, model, employee, task, cwd, {
      // An isolated draft folder is per-task and throwaway; the
      // employee's continuing CLI session belongs to their workspace.
      sessionEligible: !useIsolatedDraftDir,
      onWaiting: (what) => {
        task.waitingFor = what ?? undefined;
        store.save();
      },
    });
    task.waitingFor = undefined;
    task.ranAs = result.ranAs;
    if (result.ok) {
      const isMock = model.adapter === 'mock';
      // Mock output is always labeled, and a mock fallback after a real
      // failure says so explicitly — never a silent fake completion.
      const mockNote =
        isMock && failures.length > 0
          ? `[Warning: real model failed (${failures.join('; ')}). Below is fake output from your explicitly configured mock fallback, not real work.]\n`
          : '';
      if (isReviewRun(task)) {
        settleReview(store, config, task, employee, {
          output: mockNote + result.output,
          isMock,
          model,
          routingWarning,
        });
        markVerifiedSafely(model.id, isMock);
        return;
      }
      if (phase === 'draft') {
        const redraftedReal = task.draftIsMock && !isMock;
        const continuation = continuationReport(task, result);
        task.draft = mockNote + continuation.cleaned;
        task.draftModelUsedId = model.id;
        task.draftIsMock = isMock;
        if (continuation.status === 'incomplete') {
          // Draft not ready: another draft round with the same
          // employee. Nothing outward has happened and no approval
          // is asked for a half-ready draft.
          settleIncomplete(store, task, employee, department, {
            report: continuation,
            phase: 'draft',
            nextPhase: 'draft',
            cleaned: continuation.cleaned,
            routingWarning,
          });
          markVerifiedSafely(model.id, isMock);
          return;
        }
        ensureContinuation(store, task);
        recordRound(task, employee, continuation, 'draft', continuation.cleaned);
        if (redraftedReal) task.error = routingWarning;
        task.status = 'awaiting_approval';
        employee.status = 'waiting';
        employee.currentTaskId = null;
        task.updatedAt = new Date().toISOString();
        store.state.approvals.unshift({
          id: newId('approval'),
          taskId: task.id,
          status: 'pending',
          createdAt: new Date().toISOString(),
          decidedAt: null,
        });
        store.audit(
          'task.draft_ready',
          `"${task.title}" draft ready (${model.name}${isMock ? ', mock' : ''}), awaiting approval`,
        );
        store.save();
        markVerifiedSafely(model.id, isMock);
        return;
      }
      if (task.outward) {
        // Exit code 0 is not proof the outward action happened (a CLI can
        // exit 0 after reporting permission denied). Require the explicit
        // AQ_RESULT marker; without performed:true the task needs human
        // verification and must NOT fall back to another model (that could
        // perform the action twice).
        const report = parseExecuteReport(result.output);
        if (report.performed !== true) {
          task.status = 'needs_verification';
          task.result = mockNote + result.output;
          task.resultIsMock = isMock;
          task.error =
            report.performed === false
              ? `Execute phase reported the outward action did NOT happen${report.evidence ? `: ${report.evidence}` : ''}. Verify manually before retrying.`
              : 'Execute phase ended without an AQ_RESULT performed:true marker, so there is no proof the outward action happened. Verify manually; not marked done.';
          employee.status = 'error';
          employee.currentTaskId = null;
          task.updatedAt = new Date().toISOString();
          store.audit('task.needs_verification', `"${task.title}": ${task.error}`);
          store.save();
          markVerifiedSafely(model.id, isMock);
          return;
        }
        outwardEvidence = report.evidence;
        const continuation = continuationReport(task, result);
        if (continuation.status === 'incomplete') {
          // The approved action happened, but the whole request is
          // not finished. The next round goes back to DRAFT phase:
          // more outward action needs a fresh draft and a fresh
          // approval, never a silent second execute.
          task.result = mockNote + continuation.cleaned;
          task.resultIsMock = isMock;
          settleIncomplete(store, task, employee, department, {
            report: continuation,
            phase: 'execute',
            nextPhase: 'draft',
            cleaned: continuation.cleaned,
            routingWarning,
          });
          markVerifiedSafely(model.id, isMock);
          return;
        }
      }
      // Continuation verdict first (its marker line is not part of
      // the work product), then a handoff request riding before it.
      const continuation = continuationReport(task, result);
      const handoffRequest = parseHandoff(continuation.cleaned);
      const cleanedResult = handoffRequest ? handoffRequest.cleaned : continuation.cleaned;
      if (continuation.status === 'incomplete') {
        task.result = mockNote + cleanedResult;
        task.resultIsMock = isMock;
        settleIncomplete(store, task, employee, department, {
          report: continuation,
          phase: 'execute',
          nextPhase: 'execute',
          cleaned: cleanedResult,
          handoff: handoffRequest,
          routingWarning,
        });
        markVerifiedSafely(model.id, isMock);
        return;
      }
      ensureContinuation(store, task);
      recordRound(task, employee, continuation, 'execute', cleanedResult);
      // Verification gate: complete is a claim. Evidence/reviewer
      // policy decides whether this finishes, bounces back to the
      // author, or hands off to a reviewer — handoffs and flows
      // fire only after the gate passes (finalizeDone).
      settleComplete(store, config, task, employee, {
        text: mockNote + cleanedResult,
        isMock,
        model,
        routingWarning,
        handoff: handoffRequest ? { to: handoffRequest.to, note: handoffRequest.note } : null,
        outwardEvidence,
      });
      // A real task completing is the proof a CLI is signed in / an API
      // key works — only now may the service call itself verified.
      markVerifiedSafely(model.id, isMock);
      return;
    }
    const message = `${model.name}: ${result.error ?? 'adapter failed'}`;
    failures.push(message);
    demoteVerifiedSafely(model.id, model.adapter === 'mock' ? undefined : result.failureKind);
    if (outwardExecute && result.spawned === false) {
      // It is certain that nothing ran (AnyOwl is not there, not
      // connected, or refused before it asked the AI): the approval is
      // not spent, and nobody has to go and check anything.
      task.executeAttempted = executeAttemptedBefore;
      returnToApproval(
        executeAttemptedBefore
          ? `Nothing was attempted this time, but an earlier attempt may already have acted — check before approving again. ${message}`
          : `Nothing was sent. Your draft is kept: fix this, then approve again. ${message}`,
        `"${task.title}" not executed: ${message}; draft preserved, awaiting a fresh approval`,
      );
      return;
    }
    if (outwardExecute) {
      // Ambiguous outcome: the action may or may not have happened before
      // the failure/timeout. Do not retry on another model (could repeat
      // the outward action); a human must check first.
      needsVerification(
        `The execute phase failed (${message}). The outward action may already have happened, so it was NOT retried automatically. Check whether it went through before approving or dispatching again.`,
        result.output || null,
        model.adapter === 'mock',
      );
      return;
    }
    store.audit('task.fallback', `「${task.title}」${message}`);
    // Stopped by the person where the AI runs: they want it to end, not
    // another AI to go on in the same half-changed folder.
    if (result.stopped) break;
    // The fallback is another real run spending quota: count it.
    // No cap check mid-task — the cap stops the next dispatch.
    if (candidates.indexOf(model) < candidates.length - 1) {
      countExtraRun(store.state, employee.id, department.id);
    }
    store.save();
  }

  if (task.continuation?.stopRequested && !outwardExecute) {
    // The boss cancelled mid-round (the executor stopped the agent, or an
    // API/demo run failed after the stop flag): park honestly with
    // the partial result preserved, never plain "failed".
    const cont = task.continuation;
    task.status = 'needs_attention';
    task.error = `You stopped this during round ${cont.round} of ${cont.maxRounds}; it is still incomplete.${cont.nextStep ? ` Next step: ${cont.nextStep}` : ''} The partial result is preserved below. Continue it for more rounds, pass it to a colleague, or cancel it.`;
    task.updatedAt = new Date().toISOString();
    employee.status = 'waiting';
    employee.currentTaskId = null;
    if (task.thread) {
      task.thread = [...task.thread, threadMessage('note', employee, null, task.error, task.id)];
    }
    store.audit(
      'task.needs_attention',
      `"${task.title}" stopped by boss during round ${cont.round} of ${cont.maxRounds} (cancelled); partial result preserved`,
    );
    store.save();
    return;
  }
  fail(failures.join('; ') || 'All models failed');
}

/**
 * Spawn the next hop of a work chain. The conversation thread gains
 * the result summary and the handoff note first, then the receiving
 * employee gets a real new task carrying the original request plus
 * the thread (buildPrompt renders it), so prior work is context, not
 * something to redo. Returns the child task.
 */
function spawnHop(
  store: Store,
  config: AppConfig,
  fromTask: Task,
  from: Employee,
  to: Employee,
  note: string,
  restFlow: string[],
  options: { budgetOverrideOnce?: boolean; now?: Date } = {},
): Task {
  const thread: ThreadMessage[] = [...(fromTask.thread ?? [])];
  if (thread.length === 0) {
    thread.push(threadMessage('boss', null, from, fromTask.prompt || fromTask.title, fromTask.id));
  }
  const summary = fromTask.result ?? fromTask.draft;
  if (summary) {
    thread.push(threadMessage('result', from, null, summary.slice(0, 1500), fromTask.id));
  }
  // An earlier execute attempt may already have performed the
  // outward action. That warning must travel with the work: the
  // colleague (and the boss approving their fresh draft) has to
  // see it before doing the same action another way.
  const mayHaveActed = fromTask.outward && fromTask.executeAttempted === true;
  const actedWarning = mayHaveActed
    ? ' Warning: an earlier execute attempt on this work may already have performed the outward action — check whether it went through before doing it again.'
    : '';
  const handoff = threadMessage(
    'handoff',
    from,
    to,
    (note || `Passing this to you, ${to.name} — please take the next step.`) + actedWarning,
    fromTask.id,
  );
  thread.push(handoff);
  fromTask.thread = thread;
  fromTask.chainId = fromTask.chainId ?? fromTask.id;
  fromTask.hopIndex = fromTask.hopIndex ?? 0;
  const child = createTask(store, config, {
    title: fromTask.title,
    prompt: fromTask.prompt,
    employeeId: to.id,
    outward: fromTask.outward,
    confidential: fromTask.confidential,
    modelOverrideId: null,
    source: 'manual',
    routineId: null,
    flowEmployeeIds: restFlow,
    // The receiving colleague gets the same round budget the boss
    // set for this work; their own round count starts at 1.
    maxRounds: fromTask.continuation?.maxRounds,
    tier: fromTask.tier,
    verificationFloor: fromTask.verification
      ? {
          evidenceRequired: fromTask.verification.evidenceRequired,
          reviewerRequired: fromTask.verification.reviewerRequired,
          attempts: fromTask.verification.attempts,
          reviewAttempts: fromTask.verification.reviewAttempts,
        }
      : undefined,
    chainId: fromTask.chainId,
    hopIndex: (fromTask.hopIndex ?? 0) + 1,
    thread: [...thread],
    handoffNote: handoff.message,
    budgetOverrideOnce: options.budgetOverrideOnce,
    now: options.now,
  });
  store.audit(
    'task.handoff',
    `${from.name} → ${to.name}: 「${fromTask.title}」 (hop ${(child.hopIndex ?? 0) + 1} of ${MAX_CHAIN_HOPS} max) — ${handoff.message.slice(0, 200)}`,
  );
  store.save();
  return child;
}

/** Record a stopped chain visibly on the task, thread, and audit log. */
function stopChain(store: Store, task: Task, employee: Employee, reason: string): void {
  task.thread = [
    ...(task.thread ?? [threadMessage('boss', null, employee, task.prompt || task.title, task.id)]),
    threadMessage('note', employee, null, reason, task.id),
  ];
  task.chainId = task.chainId ?? task.id;
  task.hopIndex = task.hopIndex ?? 0;
  task.flowEmployeeIds = [];
  task.error = task.error ? `${task.error} ${reason}` : reason;
  task.updatedAt = new Date().toISOString();
  store.audit('task.handoff_stopped', `「${task.title}」: ${reason}`);
  store.save();
}

/**
 * After a hop finishes: follow the boss's flow first; otherwise honor
 * the employee's own AQ_HANDOFF request. Every refusal (unknown
 * colleague, confidential work headed outside, chain too long,
 * ping-pong) stops the chain visibly instead of silently dropping it.
 */
function passOnAfterDone(
  store: Store,
  config: AppConfig,
  task: Task,
  employee: Employee,
  request: { to: string; note: string } | null,
): void {
  const flow = task.flowEmployeeIds ?? [];
  let to: Employee | undefined;
  let note: string;
  let restFlow: string[] = [];
  if (flow.length > 0) {
    to = store.state.employees.find((e) => e.id === flow[0]);
    restFlow = flow.slice(1);
    note = request?.note ?? '';
    if (!to) {
      stopChain(
        store,
        task,
        employee,
        'The next colleague in the flow no longer exists, so the chain stopped here.',
      );
      return;
    }
  } else if (request) {
    const wanted = request.to.trim().toLowerCase();
    const matches = store.state.employees.filter(
      (e) => e.id === request.to || e.name.toLowerCase() === wanted,
    );
    if (matches.length !== 1) {
      stopChain(
        store,
        task,
        employee,
        matches.length === 0
          ? `${employee.name} tried to pass this to "${request.to}", who is not in the office, so the chain stopped here.`
          : `${employee.name} tried to pass this to "${request.to}", but more than one colleague has that name, so the chain stopped here.`,
      );
      return;
    }
    to = matches[0];
    note = request.note;
  } else {
    return;
  }
  if ((task.hopIndex ?? 0) + 1 >= MAX_CHAIN_HOPS) {
    stopChain(
      store,
      task,
      employee,
      `This work has already passed through ${MAX_CHAIN_HOPS} employees, so it stopped here instead of looping. Dispatch it again if it needs more hands.`,
    );
    return;
  }
  // Ping-pong guard: the same pair handing back and forth four times
  // is a loop, not progress, even inside the hop cap.
  const handoffs = (task.thread ?? []).filter((m) => m.kind === 'handoff');
  const lastFour = handoffs.slice(-3);
  if (
    lastFour.length === 3 &&
    lastFour.every(
      (m) =>
        (m.fromEmployeeId === employee.id && m.toEmployeeId === to!.id) ||
        (m.fromEmployeeId === to!.id && m.toEmployeeId === employee.id),
    ) &&
    lastFour[2].fromEmployeeId === to.id
  ) {
    stopChain(
      store,
      task,
      employee,
      `${employee.name} and ${to.name} kept passing this back and forth, so the chain stopped here for the boss to look at.`,
    );
    return;
  }
  const refusal = handoffRefusal(store, task.confidential, employee.id, to);
  if (refusal) {
    stopChain(store, task, employee, refusal);
    return;
  }
  try {
    spawnHop(store, config, task, employee, to, note, restFlow);
  } catch (err) {
    stopChain(
      store,
      task,
      employee,
      `Could not pass this to ${to.name}: ${String(err instanceof Error ? err.message : err)}`,
    );
  }
}

/**
 * The boss passes any task to another employee by hand, with a note.
 * Queued/waiting work is closed on the current employee (nothing has
 * run yet, or only a draft exists) and re-dispatched to the colleague
 * with the full thread; finished work passes its result along.
 * Running work is refused plainly — yanking it mid-run would lie
 * about what already happened.
 */
export function passTask(
  store: Store,
  config: AppConfig,
  taskId: string,
  toEmployeeId: string,
  note: string,
  options: { budgetOverrideOnce?: boolean; now?: Date } = {},
): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const to = store.state.employees.find((e) => e.id === toEmployeeId);
  if (!to) throw new Error('That colleague no longer exists. Pick someone else.');
  const from = store.state.employees.find((e) => e.id === task.employeeId);
  if (!from) throw new Error('The current employee no longer exists, so this cannot be passed.');
  if (task.status === 'running') {
    throw new Error(
      `${from.name} is working on this right now, so it cannot be passed yet. Wait for this step to finish, then pass it.`,
    );
  }
  if (task.status === 'needs_verification') {
    throw new Error(
      'This step may already have performed its outward action. Check whether it went through before passing it on.',
    );
  }
  if (task.verification?.state === 'awaiting_review' && task.status === 'queued') {
    throw new Error(
      `This ${task.verification.tier} work is waiting for ${task.verification.reviewerName ?? 'a reviewer'} to verify it, so it cannot be passed yet. Let the review finish, or cancel the task.`,
    );
  }
  if ((task.hopIndex ?? 0) + 1 >= MAX_CHAIN_HOPS) {
    throw new Error(
      `This work has already passed through ${MAX_CHAIN_HOPS} employees. Dispatch it as a new task if it needs more hands.`,
    );
  }
  const refusal = handoffRefusal(store, task.confidential, from.id, to);
  if (refusal) throw new Error(refusal);
  // Budget pre-check BEFORE closing the current step: a receiver at
  // their daily cap must refuse the pass with the original task
  // untouched, not strand it closed with nowhere to go.
  if (!options.budgetOverrideOnce) {
    const toDepartment = store.state.departments.find((d) => d.id === to.departmentId);
    const blocks = budgetBlocks(store.state, to, toDepartment, options.now);
    if (blocks.length > 0) throw new BudgetCapError(blocks);
  }
  // Effective verification for the RECEIVER, mirroring createTask:
  // a limited brain upgrades routine work to evidence + reviewer,
  // and the original snapshot is a floor. Checking only the old
  // snapshot let spawnHop throw AFTER the original was closed —
  // the work vanished with an error claiming it was passed.
  const toDepartment = store.state.departments.find((d) => d.id === to.departmentId);
  const effectiveConfidential = task.confidential || toDepartment?.confidentialOnlyInternal === true;
  const policy = verificationPolicyOf(store.state);
  const tier: TaskTier = isTaskTier(task.tier) ? task.tier : 'routine';
  const tierPolicy = policy.tiers[tier];
  const receiverBrain = store.state.models.find((m) => m.id === to.defaultModelId);
  const limitedUpgrade = policy.enabled && receiverBrain?.capabilityTier === 'limited';
  const reviewerRequired =
    task.verification?.reviewerRequired === true ||
    (policy.enabled && (tierPolicy.reviewerRequired || limitedUpgrade));
  if (reviewerRequired) {
    const refusal = reviewerRefusal(
      store,
      {
        tier,
        policyEnabled: policy.enabled,
        evidenceRequired: true,
        reviewerRequired: true,
        reviewerMode: tierPolicy.reviewerMode,
        policyReviewerEmployeeId: tierPolicy.reviewerEmployeeId,
        authorEmployeeId: to.id,
        authorName: to.name,
        authorDepartmentId: to.departmentId,
        reviewerEmployeeId: null,
        reviewerName: null,
        state: 'awaiting_evidence',
        attempts: task.verification?.attempts ?? 0,
        reviewAttempts: task.verification?.reviewAttempts ?? 0,
      },
      to,
      effectiveConfidential,
    );
    if (refusal) throw new Error(refusal);
  }
  // The boss's remaining flow travels with the work instead of
  // being silently dropped — validated now, before anything
  // closes, exactly as createTask would validate it for `to`.
  const restFlow = [...(task.flowEmployeeIds ?? [])];
  if (restFlow.length > 0) {
    if ((task.hopIndex ?? 0) + 1 + restFlow.length >= MAX_CHAIN_HOPS) {
      throw new Error(
        `That flow is too long: work can pass through at most ${MAX_CHAIN_HOPS} employees in one chain.`,
      );
    }
    let previousId = to.id;
    for (const nextId of restFlow) {
      const next = store.state.employees.find((e) => e.id === nextId);
      if (!next) {
        throw new Error(
          'Someone in the remaining flow no longer exists, so this was not passed. Dispatch it again with a fresh flow.',
        );
      }
      const flowRefusal = handoffRefusal(store, effectiveConfidential, previousId, next);
      if (flowRefusal) throw new Error(flowRefusal);
      previousId = nextId;
    }
  }
  // Passing finished work creates a new active task; at the cap
  // that must refuse before the audit log claims a pass happened.
  // (Passing active work closes one step, freeing its slot.)
  const closesCurrent =
    task.status === 'queued' || task.status === 'awaiting_approval' || task.status === 'needs_attention';
  if (!closesCurrent && store.state.tasks.filter(isActiveTask).length >= MAX_ACTIVE_TASKS) {
    throw new Error(
      `Too many tasks are already waiting or running (${MAX_ACTIVE_TASKS}). Let some finish, or cancel queued ones, then pass this.`,
    );
  }
  const bossNote = note.trim() || `Boss passed this from ${from.name} to you, ${to.name}.`;
  // Snapshot for rollback: if creating the receiving step fails
  // for any reason the pre-checks missed, the original step,
  // its approvals, and the budget ledger come back untouched
  // instead of stranded closed.
  const snapshot = {
    status: task.status,
    error: task.error,
    updatedAt: task.updatedAt,
    budgetReservation: task.budgetReservation ? { ...task.budgetReservation } : task.budgetReservation,
    thread: task.thread ? [...task.thread] : task.thread,
    chainId: task.chainId,
    hopIndex: task.hopIndex,
    fromStatus: from.status,
    approvals: store.state.approvals
      .filter((a) => a.taskId === task.id)
      .map((a) => ({ id: a.id, status: a.status, decidedAt: a.decidedAt })),
    budget: store.state.budget ? structuredClone(store.state.budget) : store.state.budget,
    taskCount: store.state.tasks.length,
    auditIds: new Set(store.state.audit.map((a) => a.id)),
  };
  if (task.status === 'queued' || task.status === 'awaiting_approval' || task.status === 'needs_attention') {
    const now = new Date().toISOString();
    const wasNeedsAttention = task.status === 'needs_attention';
    const wasAwaitingApproval = task.status === 'awaiting_approval';
    task.status = 'closed';
    // Only a step that never ran gives its budget slot back. A
    // drafted or partially-run step already spent the run;
    // releasing it would count two runs as one.
    const neverRan =
      !wasNeedsAttention &&
      !wasAwaitingApproval &&
      !task.draft &&
      !task.result &&
      (task.continuation?.rounds.length ?? 0) === 0;
    if (neverRan) releaseBudget(store.state, task, options.now);
    task.error = wasNeedsAttention
      ? `Passed to ${to.name} by you after round ${task.continuation?.round ?? 1} of ${task.continuation?.maxRounds ?? DEFAULT_MAX_ROUNDS} stopped incomplete. The partial result went with it${task.executeAttempted ? '; an earlier execute attempt may already have performed the outward action, so check before doing it another way' : ''}.`
      : task.executeAttempted
        ? `Passed to ${to.name} by you. An earlier execute attempt may already have performed the outward action, so check before doing it another way.`
        : wasAwaitingApproval
          ? `Passed to ${to.name} by you after ${from.name} drafted it. The draft went with it; ${to.name} writes a fresh draft for your approval.`
          : `Passed to ${to.name} by you before ${from.name} ran it.`;
    task.updatedAt = now;
    for (const approval of store.state.approvals) {
      if (approval.taskId === task.id && approval.status === 'pending') {
        approval.status = 'rejected';
        approval.decidedAt = now;
      }
    }
    if (from.currentTaskId === null) {
      from.status = store.state.tasks.some(
        (t) => t.employeeId === from.id && t.id !== task.id && t.status === 'awaiting_approval',
      )
        ? 'waiting'
        : 'idle';
    }
    store.audit(
      'task.passed_by_boss',
      `「${task.title}」: ${from.name} → ${to.name} (${wasNeedsAttention ? 'stopped incomplete, partial passed on' : wasAwaitingApproval ? 'after draft, fresh draft required' : 'before it ran'})`,
    );
    store.save();
  } else {
    store.audit('task.passed_by_boss', `「${task.title}」: ${from.name} → ${to.name}`);
  }
  try {
    return spawnHop(store, config, task, from, to, bossNote, restFlow, options);
  } catch (err) {
    // Roll the whole pass back: original step, approvals, budget
    // ledger, and audit trail exactly as they were, so a failed
    // pass never strands work or claims it moved.
    task.status = snapshot.status;
    task.error = snapshot.error;
    task.updatedAt = snapshot.updatedAt;
    task.budgetReservation = snapshot.budgetReservation;
    task.thread = snapshot.thread;
    task.chainId = snapshot.chainId;
    task.hopIndex = snapshot.hopIndex;
    from.status = snapshot.fromStatus;
    for (const saved of snapshot.approvals) {
      const approval = store.state.approvals.find((a) => a.id === saved.id);
      if (approval) {
        approval.status = saved.status;
        approval.decidedAt = saved.decidedAt;
      }
    }
    store.state.budget = snapshot.budget;
    if (store.state.tasks.length > snapshot.taskCount) {
      store.state.tasks.splice(0, store.state.tasks.length - snapshot.taskCount);
    }
    store.state.audit = store.state.audit.filter((a) => snapshot.auditIds.has(a.id));
    store.save();
    throw err;
  }
}

export function decideApproval(
  store: Store,
  config: AppConfig,
  taskId: string,
  approve: boolean,
  approvalId?: string,
  options: { budgetOverrideOnce?: boolean; now?: Date } = {},
): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const approval = store.state.approvals.find((a) => a.taskId === taskId && a.status === 'pending');
  if (!approval) throw new Error('This task has no pending approval');
  if (task.status !== 'awaiting_approval') {
    // An orphan pending approval on a finished task (legacy state, a
    // cascade that cancelled the task without closing it) must never
    // resurrect the task into the execute phase — that is a
    // double-send path for an outward draft (round 27). Close the
    // orphan and refuse; approve-again for needs_verification is
    // its own guarded path.
    approval.status = 'rejected';
    approval.decidedAt = new Date().toISOString();
    store.audit(
      'approval.orphan_closed',
      `Closed a leftover pending approval for "${task.title}": the task is ${task.status}, not awaiting approval, so nothing was executed`,
    );
    store.save();
    throw new Error(
      `This task is ${task.status}, not awaiting approval, so there is nothing to approve. The leftover approval was closed; nothing was sent.`,
    );
  }
  // The boss approves the exact draft they read: if the client names the
  // approval it displayed and a newer draft has since replaced it (the
  // pretend draft was approved in another tab and a real draft written),
  // refuse instead of executing a draft nobody reviewed.
  if (approvalId !== undefined && approvalId !== approval.id) {
    throw new Error(
      'STALE_APPROVAL: The draft changed since you read it. Review the current draft, then approve again — nothing was sent.',
    );
  }
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  const department = store.state.departments.find((d) => d.id === task.departmentId);
  if (approve && (!employee || !department)) {
    const missing = !employee ? `employee ${task.employeeId}` : `department ${task.departmentId}`;
    approval.status = 'rejected';
    approval.decidedAt = new Date().toISOString();
    task.status = 'failed';
    task.error = `Cannot execute approved draft: ${missing} no longer exists (deleted or removed by config import)`;
    task.updatedAt = approval.decidedAt;
    store.audit('task.failed', `"${task.title}": ${task.error}`);
    store.save();
    throw new Error(task.error);
  }
  if (approve && employee && department) {
    // The execute phase (or a real re-draft) is a second dispatch
    // and counts against today's caps like the first. Check BEFORE
    // spending the approval: at the cap, approval stays pending
    // and nothing is sent, until the boss raises the cap, allows
    // this once, or tomorrow comes. Approving a pretend draft with
    // no real runtime available starts no run, so it counts/checks
    // nothing (the waiting branch below).
    const willRun =
      !task.draft ||
      !task.draftIsMock ||
      (!isDemoMode(config) &&
        resolveCandidates(employee, department, task, store.state.models).candidates.some((m) =>
          isRealDraftCapable(config, m),
        ));
    if (willRun) {
      task.budgetReservation = reserveBudget(store.state, employee, department, {
        now: options.now,
        overrideOnce: options.budgetOverrideOnce,
        audit: (action, detail) => store.audit(action, detail),
      });
    }
  }
  approval.status = approve ? 'approved' : 'rejected';
  approval.decidedAt = new Date().toISOString();
  task.updatedAt = new Date().toISOString();

  if (!approve) {
    task.status = 'rejected';
    if (employee && employee.currentTaskId === null) employee.status = 'idle';
    if (task.executeAttempted) {
      // An execute attempt already ran (#28): claiming "no outward
      // action taken" would be false. Only promise no further attempt.
      task.error =
        'Closed by rejection after an execute attempt. No further attempt will be made; the earlier attempt may already have performed the outward action, so check before doing it another way.';
      store.audit(
        'approval.rejected',
        `Rejected "${task.title}" after an execute attempt; no further attempt will be made (the earlier attempt may already have performed the action)`,
      );
    } else {
      store.audit('approval.rejected', `Rejected draft of "${task.title}"; no outward action taken`);
    }
    store.save();
    return task;
  }

  if (!task.draft) {
    // Legacy task approved before drafts existed: run the draft phase first,
    // then it returns to the queue with a visible draft for a fresh decision.
    task.phase = 'draft';
    task.status = 'queued';
    store.audit(
      'approval.approved',
      `Approved "${task.title}" to start drafting (legacy task had no draft; approve again to execute)`,
    );
    store.save();
    void runTask(store, config, task.id);
    return task;
  }

  if (task.draftIsMock) {
    // A pretend demo draft is never executed as written (#26). With a
    // real draft-capable runtime, approval starts a real draft phase
    // and the boss approves that draft before anything is sent.
    // Without one, the task waits in the approval queue with the
    // reason visible instead of spending the approval.
    const demoMode = isDemoMode(config);
    const { candidates, error: routingError } = resolveCandidates(
      employee!,
      department!,
      task,
      store.state.models,
    );
    const realDraftCapable = demoMode ? [] : candidates.filter((m) => isRealDraftCapable(config, m));
    task.phase = 'draft';
    if (realDraftCapable.length > 0) {
      task.status = 'queued';
      task.error =
        'That draft was pretend (demo), so it will not be executed. A real draft is being written first; approve the real draft before anything is sent.';
      store.audit(
        'approval.approved',
        `Approved "${task.title}" to write a real draft (pretend demo draft will not be executed; approve the real draft to execute)`,
      );
      store.save();
      void runTask(store, config, task.id);
      return task;
    }
    task.status = 'awaiting_approval';
    const blocked = blockedDraftNames(config, candidates);
    const waitingError = blocked
      ? `Nothing was sent. This draft is pretend (demo), and drafts are blocked by default for ${blocked}, so a real draft cannot be written yet. Add the runtime to acknowledgeDraftRisk in config.local.json, or give this employee Claude Code, Codex, or OpenCode, then approve again \u2014 a real draft will be written first for your approval.`
      : routingError
        ? `Nothing was sent. This draft is pretend (demo), so it will never be executed as written. Fix the setup first (${routingError}), then approve again \u2014 a real draft will be written first for your approval.`
        : `Demo mode: ${MOCK_DRAFT_WAITING}`;
    if (employee && employee.currentTaskId === null) employee.status = 'waiting';
    // Nothing could be done with this approval, so it is not spent:
    // the same approval stays pending instead of recording an
    // "approved" decision plus a fresh pending one on every click,
    // which made the history read as approved xN with nothing sent.
    approval.status = 'pending';
    approval.decidedAt = null;
    if (task.error !== waitingError) {
      task.error = waitingError;
      store.audit(
        'approval.waiting',
        `"${task.title}" is still waiting: its draft is pretend (demo) and no real draft can be written yet; nothing sent, approval not spent`,
      );
    }
    store.save();
    return task;
  }

  task.phase = 'execute';
  task.status = 'queued';
  task.error = null;
  store.audit('approval.approved', `Approved draft of "${task.title}"; executing`);
  store.save();
  void runTask(store, config, task.id);
  return task;
}

/**
 * "Approve again" for an outward task stuck in needs_verification (#20):
 * creates a fresh pending approval for the same preserved draft so the
 * user can fix the setup and re-approve, instead of copying the draft
 * into a new task by hand. The previous error stays visible until the
 * new decision, and the UI warns to check whether the action already
 * happened before approving again (ambiguous execute outcomes).
 */
export function retryApproval(store: Store, taskId: string): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (!task.outward || !task.draft) {
    throw new Error('Only an outward task with a preserved draft can be approved again.');
  }
  if (task.status !== 'needs_verification') {
    throw new Error(`This task is ${task.status}, not needs_verification; nothing to approve again.`);
  }
  if (store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending')) {
    task.status = 'awaiting_approval';
    store.save();
    return task;
  }
  task.phase = 'execute';
  task.status = 'awaiting_approval';
  // needs_verification means an execute attempt may already have acted;
  // a later rejection must not claim otherwise (#28).
  task.executeAttempted = true;
  if (task.draftIsMock && !(task.error ?? '').includes('pretend')) {
    task.error = `${task.error ? `${task.error} ` : ''}Note: this draft is pretend (demo); approving again writes a real draft first instead of executing the pretend one.`;
  }
  task.updatedAt = new Date().toISOString();
  store.state.approvals.unshift({
    id: newId('approval'),
    taskId: task.id,
    status: 'pending',
    createdAt: task.updatedAt,
    decidedAt: null,
  });
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  if (employee && employee.currentTaskId === null) employee.status = 'waiting';
  store.audit('approval.retry', `Fresh approval created for "${task.title}" (same draft, approve again)`);
  store.save();
  return task;
}

/**
 * Close a needs_verification task by the boss's own check (#28):
 * - 'done': the action already happened; mark done without another
 *   attempt, so it is never sent/commented/merged twice.
 * - 'closed': do not do it (again); close with no further attempt.
 * Each outcome writes its own audit entry naming the boss's decision.
 */
export function resolveNeedsVerification(store: Store, taskId: string, outcome: 'done' | 'closed'): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.status !== 'needs_verification') {
    throw new Error(`This task is ${task.status}, not needs_verification; nothing to resolve.`);
  }
  const now = new Date().toISOString();
  for (const approval of store.state.approvals) {
    if (approval.taskId === task.id && approval.status === 'pending') {
      approval.status = 'rejected';
      approval.decidedAt = now;
    }
  }
  task.executeAttempted = true;
  task.updatedAt = now;
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  if (employee && employee.currentTaskId === null) {
    employee.status = store.state.tasks.some(
      (t) => t.employeeId === employee.id && t.id !== task.id && t.status === 'awaiting_approval',
    )
      ? 'waiting'
      : 'idle';
  }
  if (outcome === 'done') {
    task.status = 'done';
    task.error = null;
    if (!task.result) {
      task.result = 'Marked done by you: you confirmed the outward action already happened.';
      task.resultIsMock = false;
    }
    store.audit(
      'task.verified_done',
      `You confirmed "${task.title}" already happened; marked done without another attempt`,
    );
  } else {
    task.status = 'closed';
    task.error =
      'Closed by you without another attempt. The earlier execute attempt may already have performed the outward action, so check before doing it another way.';
    store.audit(
      'task.closed_without_doing',
      `You closed "${task.title}" without another attempt (the earlier attempt may already have performed the action)`,
    );
  }
  store.save();
  return task;
}

/**
 * Cancel a task that has not started executing (queued, waiting for
 * approval, or stopped incomplete). Cancelling ordinary work while a
 * round runs stops the continuation loop after that round; a running
 * outward execute is refused plainly: its action may already be in
 * flight, so "cancelled" would be a lie.
 */
export function cancelTask(store: Store, taskId: string): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.status === 'running') {
    // Ordinary work mid-round is not yanked (the run may be writing
    // files), but Cancel stops the LOOP: this round finishes, then
    // the task parks in needs_attention with its partial result
    // instead of re-dispatching. Outward execute keeps the hard
    // refusal — its action may already be in flight.
    if ((!task.outward || task.phase === 'draft' || isReviewRun(task)) && task.continuation) {
      task.continuation.stopRequested = true;
      task.updatedAt = new Date().toISOString();
      store.audit(
        'task.continuation_stop_requested',
        `"${task.title}": boss cancelled during ${isReviewRun(task) ? 'verification review' : `round ${task.continuation.round} of ${task.continuation.maxRounds}`}; the loop stops after this round`,
      );
      store.save();
      // Stop the current agent run for ordinary execute work;
      // draft/review runs finish first — main parks the task when
      // they report, and the candidate loop refuses fallback runs
      // once stopRequested is set. API/demo brains run in main; the
      // stop flag above parks them the same way.
      if (!task.outward && !isReviewRun(task)) {
        void ai.cancel(task.id).catch(() => undefined);
      }
      return task;
    }
    throw new Error(
      'This task is already running, so it cannot be cancelled safely — its action may already be happening. Wait for it to finish, then check the result.',
    );
  }
  if (task.status !== 'queued' && task.status !== 'awaiting_approval' && task.status !== 'needs_attention') {
    throw new Error(
      `This task is ${task.status}; only a queued, waiting, or stopped-incomplete task can be cancelled.`,
    );
  }
  const now = new Date().toISOString();
  const wasNeedsAttention = task.status === 'needs_attention';
  task.status = 'closed';
  // Never started (or only drafted): release any unspent reservation.
  releaseBudget(store.state, task);
  // An earlier execute attempt may already have acted (approve-again
  // parks the task back in awaiting_approval with executeAttempted
  // set). Promising "nothing was sent" then would be a false
  // assurance that invites doing it again by hand.
  task.error =
    wasNeedsAttention && task.continuation
      ? `Cancelled by you after round ${task.continuation.round} of ${task.continuation.maxRounds} stopped incomplete. The partial result above is preserved; nothing further will run.${task.executeAttempted ? ' An earlier execute attempt may already have performed the outward action, so check before doing it another way.' : ''}`
      : task.executeAttempted
        ? 'Cancelled by you. An earlier execute attempt may already have performed the outward action, so check before doing it another way.'
        : 'Cancelled by you before it ran. Nothing was sent or done.';
  task.updatedAt = now;
  for (const approval of store.state.approvals) {
    if (approval.taskId === task.id && approval.status === 'pending') {
      approval.status = 'rejected';
      approval.decidedAt = now;
    }
  }
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  if (employee && employee.currentTaskId === null) {
    employee.status = store.state.tasks.some(
      (t) => t.employeeId === employee.id && t.status === 'awaiting_approval',
    )
      ? 'waiting'
      : 'idle';
  }
  // Cancelling stops the whole chain: the remaining flow never fires
  // (only a finished hop passes work on), and the thread says so.
  if ((task.flowEmployeeIds ?? []).length > 0 || task.thread) {
    task.thread = [
      ...(task.thread ?? []),
      threadMessage(
        'note',
        null,
        employee ?? null,
        (task.flowEmployeeIds ?? []).length > 0
          ? 'Boss cancelled this work; the chain stops here.'
          : 'Boss cancelled this work; the continuation loop stops here.',
        task.id,
      ),
    ];
    task.flowEmployeeIds = [];
  }
  store.audit(
    'task.cancelled',
    wasNeedsAttention
      ? `"${task.title}" cancelled after stopping incomplete; partial result preserved, nothing further will run`
      : task.executeAttempted
        ? `"${task.title}" cancelled; an earlier execute attempt may already have performed the action`
        : `"${task.title}" cancelled before it ran; nothing was sent or done`,
  );
  store.save();
  return task;
}

/**
 * Dispatch a fresh copy of a task that ended without doing the work
 * (failed, interrupted by a restart, rejected, or cancelled), keeping
 * title/prompt/outward/confidential/model choice — no retyping.
 * needs_verification is refused: the action may already have happened.
 */
export function redispatchTask(
  store: Store,
  config: AppConfig,
  taskId: string,
  options: { budgetOverrideOnce?: boolean; now?: Date } = {},
): Task {
  // Archived tasks are still shown in search/detail with a "Dispatch
  // again" button, so look there too (#71), like GET /api/tasks/:id.
  let task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) {
    try {
      task = store.archivedTaskById(taskId) ?? undefined;
    } catch {
      /* archive unreadable: fall through to the plain not-found */
    }
  }
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.status === 'needs_verification') {
    throw new Error(
      'This task may already have performed its outward action. Check whether it went through first — use "Approve again" only if it did not happen.',
    );
  }
  if (!['failed', 'interrupted', 'rejected', 'closed'].includes(task.status)) {
    throw new Error(
      `This task is ${task.status}; only a finished-without-doing task can be dispatched again.`,
    );
  }
  if (task.executeAttempted) {
    throw new Error(
      'An execute attempt already ran for this task, so dispatching it again could repeat the outward action. Create a new task if you are sure it did not happen.',
    );
  }
  // Internal-only must not drop because the employee has since moved
  // out of the confidential department (#94): keep the task's own
  // mark (stamped at creation since the fix, so a deleted department
  // is covered too) or its original department's rule for older tasks.
  const originalDepartment = store.state.departments.find((d) => d.id === task.departmentId);
  return createTask(store, config, {
    title: task.title,
    prompt: task.prompt,
    employeeId: task.employeeId,
    outward: task.outward,
    confidential: task.confidential || originalDepartment?.confidentialOnlyInternal === true,
    modelOverrideId: task.modelOverrideId,
    source: 'manual',
    routineId: null,
    maxRounds: task.continuation?.maxRounds,
    tier: task.tier,
    budgetOverrideOnce: options.budgetOverrideOnce,
    now: options.now,
  });
}

/**
 * Boss continues a task whose loop stopped incomplete
 * (needs_attention): grant more rounds and re-queue the same task
 * with the same employee. The phase is whatever the loop stopped
 * before — an outward task that performed then stopped continues
 * in DRAFT phase, so the next outward action still needs a fresh
 * approval. The extra round counts against today's budget caps
 * (boss may allow this one over, like any manual dispatch).
 */
export function continueTask(
  store: Store,
  config: AppConfig,
  taskId: string,
  options: { extraRounds?: number; budgetOverrideOnce?: boolean; now?: Date } = {},
): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.status !== 'needs_attention') {
    throw new Error(
      `This task is ${task.status}; only a stopped-incomplete task can be continued for more rounds.`,
    );
  }
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  const department = store.state.departments.find((d) => d.id === task.departmentId);
  if (!employee || !department) {
    throw new Error('The employee or department for this task no longer exists, so it cannot continue.');
  }
  const cont = ensureContinuation(store, task);
  const extra = maxRoundsOf(options.extraRounds, store.state.defaultMaxRounds ?? DEFAULT_MAX_ROUNDS);
  const verification = task.verification;
  const resumeReview =
    verification?.state === 'needs_attention' && verification.resumeState === 'awaiting_review';
  if (
    verification?.state === 'needs_attention' &&
    verification.resumeState === 'awaiting_evidence' &&
    employee.id !== verification.authorEmployeeId
  ) {
    throw new Error(
      `${verification.authorName} is no longer in the office, so this cannot continue with them. Pass it to a colleague to fix, or cancel it.`,
    );
  }
  // Reserve first: at the daily cap nothing changes and the task
  // stays needs_attention with its partial result intact. The
  // reservation is for whoever runs next — author or reviewer.
  task.budgetReservation = reserveBudget(store.state, employee, department, {
    now: options.now,
    overrideOnce: options.budgetOverrideOnce,
    audit: (action, detail) => store.audit(action, detail),
  });
  if (resumeReview) {
    // Review runs do not consume author rounds; grant headroom for
    // re-asks and resume with the reviewer already assigned. If the
    // assigned reviewer vanished, re-pick before queueing.
    cont.maxRounds = Math.max(cont.maxRounds, cont.round) + extra;
    verification.reviewAttempts = 0;
    const author = store.state.employees.find((e) => e.id === verification.authorEmployeeId);
    if (author && employee.id === verification.authorEmployeeId) {
      const reviewer = pickReviewer(store, task, author);
      if (!reviewer) {
        releaseBudget(store.state, task);
        throw new Error(
          reviewerRefusal(store, verification, author, task.confidential) ??
            'No reviewer employee is available for this work.',
        );
      }
      // Budget was reserved for the author above; move it to the
      // reviewer who will actually run.
      releaseBudget(store.state, task);
      const reviewerDepartment = store.state.departments.find((d) => d.id === reviewer.departmentId)!;
      task.budgetReservation = reserveBudget(store.state, reviewer, reviewerDepartment, {
        now: options.now,
        overrideOnce: options.budgetOverrideOnce,
        audit: (action, detail) => store.audit(action, detail),
      });
      task.employeeId = reviewer.id;
      task.departmentId = reviewer.departmentId;
      verification.reviewerEmployeeId = reviewer.id;
      verification.reviewerName = reviewer.name;
    }
    verification.state = 'awaiting_review';
    verification.resumeState = undefined;
  } else {
    cont.maxRounds = cont.round + extra;
    cont.round += 1;
    if (verification?.state === 'needs_attention') {
      verification.state = 'awaiting_evidence';
      verification.resumeState = undefined;
    }
  }
  cont.stopRequested = false;
  task.status = 'queued';
  task.error = null;
  task.updatedAt = new Date().toISOString();
  if (task.thread) {
    task.thread = [
      ...task.thread,
      threadMessage(
        'note',
        null,
        employee,
        resumeReview
          ? `Boss continued this: verification review resumes with ${store.state.employees.find((e) => e.id === task.employeeId)?.name ?? 'the reviewer'}.`
          : `Boss continued this for ${extra} more round${extra === 1 ? '' : 's'} (now round ${cont.round} of ${cont.maxRounds}).`,
        task.id,
      ),
    ];
  }
  store.audit(
    'task.continued_by_boss',
    `"${task.title}" continued by boss: round ${cont.round} of ${cont.maxRounds} (${employee.name})`,
  );
  store.save();
  void runTask(store, config, task.id);
  return task;
}
