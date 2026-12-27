/**
 * Daily task budget guardrails (shared by server and UI).
 *
 * A cap is an estimated number of task dispatches per local day —
 * NOT real token billing. Providers do not report per-task token
 * cost back to Agent Quarter (subscription CLIs report quota
 * windows at best), so the honest unit we can count is dispatches:
 * each task, each work-chain hop, each outward phase (draft and
 * execute are separate runs), and each fallback attempt counts 1.
 * 0 or unset means unlimited.
 */

/** Sanity bound for a configured cap; validation refuses beyond it. */
export const MAX_DAILY_TASK_CAP = 10_000;

/** Fraction of the cap at which the UI/audit start warning. */
export const BUDGET_WARN_FRACTION = 0.8;

/** A stored cap value, normalized: only a positive whole number caps. */
export function capOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return 0;
  return Math.min(value, MAX_DAILY_TASK_CAP);
}

/** Local calendar day key (YYYY-MM-DD); caps reset at local midnight. */
export function localDateKey(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export type BudgetLevel = 'unlimited' | 'ok' | 'warning' | 'full';

/** Where usage stands against a cap: warning from 80%, full at/over. */
export function budgetLevel(used: number, cap: number): BudgetLevel {
  if (cap <= 0) return 'unlimited';
  if (used >= cap) return 'full';
  if (used >= Math.ceil(cap * BUDGET_WARN_FRACTION)) return 'warning';
  return 'ok';
}

/** Today's estimated dispatch counts, as pushed to the browser. */
export interface BudgetUsage {
  /** Server-local day these counts belong to (YYYY-MM-DD). */
  date: string;
  employees: Record<string, number>;
  departments: Record<string, number>;
}

export const emptyBudgetUsage = (date: string): BudgetUsage => ({
  date,
  employees: {},
  departments: {},
});
