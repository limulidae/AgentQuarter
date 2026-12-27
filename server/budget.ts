import { budgetLevel, capOf, emptyBudgetUsage, localDateKey, type BudgetUsage } from '../shared/budget.js';
import type { Department, Employee, OfficeState, Task } from '../shared/types.js';

/**
 * Daily budget guardrails — enforcement lives in the main program,
 * where org/tasks policy lives, and always BEFORE a dispatch is
 * handed to any runtime: a local CLI/API adapter, or a brain
 * executing through quarterd / a remote server. Counting happens at
 * the same point (dispatch accepted in the main program), so a
 * quarterd-executed run is counted exactly like a local one; the
 * daemon itself never decides caps and cannot bypass them.
 *
 * The unit is estimated task dispatches per server-local day, not
 * token billing (providers do not report per-task token cost).
 * Each task, each work-chain hop, each outward phase (draft and
 * execute are separate runs), and each fallback attempt counts 1.
 * A dispatch that is cancelled/passed or fails preflight before it
 * starts releases its reservation — work that never ran is free.
 */

export interface BudgetBlock {
  scope: 'employee' | 'department';
  id: string;
  name: string;
  used: number;
  cap: number;
}

/** Thrown when a dispatch would pass a daily cap. Message is bilingual. */
export class BudgetCapError extends Error {
  readonly code = 'BUDGET_CAP';
  readonly blocks: BudgetBlock[];
  constructor(blocks: BudgetBlock[]) {
    super(budgetBlockMessage(blocks));
    this.name = 'BudgetCapError';
    this.blocks = blocks;
  }
}

export function isBudgetCapError(err: unknown): err is BudgetCapError {
  return err instanceof BudgetCapError;
}

/**
 * Plain-language refusal naming who is at their cap, in English and
 * Traditional Chinese (server errors are shown verbatim in both
 * locales, and routine cards keep this text). Names and numbers
 * only — never a task title or prompt, so confidential work leaks
 * nothing through a budget refusal.
 */
export function budgetBlockMessage(blocks: BudgetBlock[]): string {
  const en = blocks
    .map((b) =>
      b.scope === 'employee'
        ? `${b.name} has reached today's limit of ${b.cap} task${b.cap === 1 ? '' : 's'} (${b.used} dispatched)`
        : `the ${b.name} department has reached today's limit of ${b.cap} task${b.cap === 1 ? '' : 's'} (${b.used} dispatched)`,
    )
    .join(' and ');
  const zh = blocks
    .map((b) =>
      b.scope === 'employee'
        ? `${b.name} 已達今日上限 ${b.cap} 個任務（已派發 ${b.used} 個）`
        : `${b.name} 部門已達今日上限 ${b.cap} 個任務（已派發 ${b.used} 個）`,
    )
    .join('，且');
  return (
    `Daily limit reached: ${en}. Nothing was dispatched. ` +
    'Wait until tomorrow (limits reset at midnight), raise the limit in Organization, or allow this one dispatch over the limit. ' +
    `今日上限已達：${zh}。本次未派發。可等明天（午夜重置）、到組織設定調高上限，或允許這一次超限派發。`
  );
}

/** Today's ledger, rolling it over (reset) when the local day changed. */
export function budgetLedger(state: OfficeState, now: Date): BudgetUsage {
  const today = localDateKey(now);
  if (!state.budget || state.budget.date !== today) {
    state.budget = emptyBudgetUsage(today);
  }
  // A hand-edited/corrupt ledger must not crash dispatch: counts are
  // rebuilt as plain records of non-negative whole numbers.
  for (const key of ['employees', 'departments'] as const) {
    const record = state.budget[key];
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      state.budget[key] = {};
      continue;
    }
    for (const [id, value] of Object.entries(record)) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) delete record[id];
      else record[id] = Math.floor(value);
    }
  }
  return state.budget;
}

/** Read-only view of today's counts (for the state push / summaries). */
export function budgetUsageToday(state: OfficeState, now: Date = new Date()): BudgetUsage {
  const today = localDateKey(now);
  if (!state.budget || state.budget.date !== today) return emptyBudgetUsage(today);
  const clean = (record: Record<string, number> | undefined) =>
    Object.fromEntries(
      Object.entries(record ?? {}).filter(
        ([, value]) => typeof value === 'number' && Number.isFinite(value) && value > 0,
      ),
    );
  return {
    date: today,
    employees: clean(state.budget.employees),
    departments: clean(state.budget.departments),
  };
}

export function employeeUsage(state: OfficeState, employeeId: string, now: Date = new Date()): number {
  return budgetUsageToday(state, now).employees[employeeId] ?? 0;
}

export function departmentUsage(state: OfficeState, departmentId: string, now: Date = new Date()): number {
  return budgetUsageToday(state, now).departments[departmentId] ?? 0;
}

/**
 * Which caps a dispatch for this employee would pass right now.
 * Department usage is the aggregate of every member's dispatches
 * (counted under the department the work was dispatched in).
 */
export function budgetBlocks(
  state: OfficeState,
  employee: Employee,
  department: Department | undefined,
  now: Date = new Date(),
): BudgetBlock[] {
  const usage = budgetUsageToday(state, now);
  const blocks: BudgetBlock[] = [];
  const employeeCap = capOf(employee.dailyTaskCap);
  const employeeUsed = usage.employees[employee.id] ?? 0;
  if (employeeCap > 0 && employeeUsed >= employeeCap) {
    blocks.push({
      scope: 'employee',
      id: employee.id,
      name: employee.name,
      used: employeeUsed,
      cap: employeeCap,
    });
  }
  if (department) {
    const departmentCap = capOf(department.dailyTaskCap);
    const departmentUsed = usage.departments[department.id] ?? 0;
    if (departmentCap > 0 && departmentUsed >= departmentCap) {
      blocks.push({
        scope: 'department',
        id: department.id,
        name: department.name,
        used: departmentUsed,
        cap: departmentCap,
      });
    }
  }
  return blocks;
}

export interface BudgetAudit {
  (action: string, detail: string): void;
}

/**
 * Check caps and count one dispatch. Throws BudgetCapError when a
 * cap is already reached — unless the boss explicitly allowed this
 * one dispatch over the limit (`overrideOnce`), which is audited
 * and still counted, so usage honestly shows over-cap. Crossing
 * the 80% warning line is audited once per scope per day-crossing.
 * Returns the reservation to stamp on the task.
 */
export function reserveBudget(
  state: OfficeState,
  employee: Employee,
  department: Department | undefined,
  options: { now?: Date; overrideOnce?: boolean; audit?: BudgetAudit } = {},
): NonNullable<Task['budgetReservation']> {
  const now = options.now ?? new Date();
  const blocks = budgetBlocks(state, employee, department, now);
  if (blocks.length > 0 && !options.overrideOnce) throw new BudgetCapError(blocks);
  const ledger = budgetLedger(state, now);
  const before = {
    employee: ledger.employees[employee.id] ?? 0,
    department: department ? (ledger.departments[department.id] ?? 0) : 0,
  };
  ledger.employees[employee.id] = before.employee + 1;
  if (department) ledger.departments[department.id] = before.department + 1;
  if (blocks.length > 0 && options.overrideOnce) {
    options.audit?.(
      'budget.override',
      `Boss allowed one dispatch over the daily limit: ${blocks
        .map((b) => `${b.scope === 'employee' ? b.name : `${b.name} department`} at ${b.used}/${b.cap}`)
        .join(', ')} (counted; usage now shows over the limit until midnight)`,
    );
  }
  warnOnCrossing(options.audit, employee.name, before.employee, capOf(employee.dailyTaskCap));
  if (department) {
    warnOnCrossing(
      options.audit,
      `${department.name} department`,
      before.department,
      capOf(department.dailyTaskCap),
    );
  }
  return {
    date: ledger.date,
    employeeId: employee.id,
    departmentId: department?.id ?? employee.departmentId,
  };
}

function warnOnCrossing(audit: BudgetAudit | undefined, label: string, before: number, cap: number): void {
  if (!audit || cap <= 0) return;
  // Warn exactly when this dispatch crosses into the 80% zone (or
  // reaches the cap), not on every dispatch after it.
  if (budgetLevel(before, cap) === 'ok' && budgetLevel(before + 1, cap) !== 'ok') {
    audit(
      'budget.warning',
      `${label} has used ${before + 1} of today's ${cap} estimated task dispatches (80% warning; resets at local midnight)`,
    );
  }
}

/**
 * Count one more run for work already dispatched (a fallback
 * attempt, or a legacy queued task with no reservation). No cap
 * check: the dispatch was already accepted; the counter stays
 * honest and the NEXT dispatch is the one the cap stops.
 */
export function countExtraRun(
  state: OfficeState,
  employeeId: string,
  departmentId: string,
  now: Date = new Date(),
): void {
  const ledger = budgetLedger(state, now);
  ledger.employees[employeeId] = (ledger.employees[employeeId] ?? 0) + 1;
  ledger.departments[departmentId] = (ledger.departments[departmentId] ?? 0) + 1;
}

/**
 * Release a reservation whose run never started (cancelled, passed
 * to a colleague, preflight failure). No-op once the day rolled
 * over — yesterday's ledger is already gone.
 */
export function releaseBudget(state: OfficeState, task: Task, now: Date = new Date()): void {
  const reservation = task.budgetReservation;
  if (!reservation) return;
  task.budgetReservation = undefined;
  if (!state.budget || state.budget.date !== reservation.date) return;
  if (localDateKey(now) !== reservation.date) return;
  const dec = (record: Record<string, number>, id: string) => {
    const next = (record[id] ?? 0) - 1;
    if (next > 0) record[id] = next;
    else delete record[id];
  };
  dec(state.budget.employees, reservation.employeeId);
  dec(state.budget.departments, reservation.departmentId);
}
