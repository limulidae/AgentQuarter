import type { AdapterKind, CliSessionRecord, Employee, EmployeeSessionState, ModelConfig } from './types.js';
import { isAnyOwlConversation } from './anyowl.js';

/**
 * Per-employee agent session continuity: one employee = one continuing
 * conversation per slot (ordinary / confidential), kept by whatever
 * runs the AI (server/ai) and resumed by its id. Every
 * subscription-CLI adapter gets a session this way.
 * Demo (mock) and API-key (openai-compatible) brains run in main and
 * have no agent to resume: one-shot, labeled as such.
 *
 * Division of labour: main owns the per-employee record (stored in
 * the office state file, bound to brain + department + workspace);
 * server/ai begins, continues and deletes the conversation and reports
 * the outcome back. Pre-0.4.0 session ids (Claude UUIDs, Cursor chat
 * ids) are cleared by state migration.
 */

export const SESSION_SUPPORTED_ADAPTERS: readonly AdapterKind[] = [
  'claude-code',
  'cursor',
  'antigravity',
  'gemini',
  'opencode',
  'muse-code',
  'codex',
  'copilot',
  'grok',
];

export function sessionSupported(adapter: AdapterKind): boolean {
  return SESSION_SUPPORTED_ADAPTERS.includes(adapter);
}

/** What main asks for. */
export interface SessionDescriptor {
  adapter: AdapterKind;
  /** Id of the existing conversation, or null when a new one is needed. */
  sessionId: string | null;
  /** True when the conversation already exists. */
  established: boolean;
}

/** What is reported back after the run. */
export interface SessionOutcome {
  /** 'gone': the conversation cannot go on, so the next run begins a new one. */
  status: 'active' | 'unsupported' | 'none' | 'gone';
  /** Id of the conversation after the run. */
  sessionId?: string;
  established?: boolean;
  /** Plain reason when status is 'unsupported'. */
  reason?: string;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{2,199}$/;

/** One that version 0.4 kept has another form: it cannot go on, so it counts as none. */
export function validSessionId(id: unknown): id is string {
  return typeof id === 'string' && SESSION_ID.test(id) && isAnyOwlConversation(id);
}

/** A stored record is usable only if every field is the right shape —
 *  a hand-edited state file must degrade to "no session", not crash
 *  dispatch or resume something arbitrary. */
export function sanitizeSessionRecord(raw: unknown): CliSessionRecord | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.adapter !== 'string' || !sessionSupported(r.adapter as AdapterKind)) return undefined;
  if (typeof r.brainId !== 'string' || !r.brainId) return undefined;
  if (typeof r.departmentId !== 'string' || !r.departmentId) return undefined;
  if (typeof r.cwd !== 'string') return undefined;
  const unsupported = r.unsupported === true;
  if (!unsupported && !validSessionId(r.sessionId)) return undefined;
  return {
    adapter: r.adapter as AdapterKind,
    brainId: r.brainId,
    modelName: typeof r.modelName === 'string' ? r.modelName : '',
    departmentId: r.departmentId,
    cwd: r.cwd,
    sessionId: unsupported ? '' : (r.sessionId as string),
    established: r.established === true && !unsupported,
    ...(unsupported ? { unsupported: true } : {}),
    runs: typeof r.runs === 'number' && Number.isFinite(r.runs) ? Math.max(0, Math.floor(r.runs)) : 0,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '',
  };
}

export type SessionSlot = 'normal' | 'confidential';

/** Confidential work never shares the ordinary conversation. */
export const sessionSlotFor = (confidential: boolean): SessionSlot =>
  confidential ? 'confidential' : 'normal';

export interface SessionBinding {
  brainId: string;
  adapter: AdapterKind;
  modelName: string;
  departmentId: string;
  cwd: string;
}

/**
 * The stored record for this run, or undefined when there is none or
 * it no longer matches: a brain switch, department move, specific
 * model change, or workspace change invalidates the old conversation
 * instead of resuming it under new rules. This binding check is the
 * backstop for every path that can change those fields (employee
 * form, quick brain switch, architect apply, service disconnect…).
 */
export function matchingSession(
  employee: Employee,
  slot: SessionSlot,
  binding: SessionBinding,
): CliSessionRecord | undefined {
  const record = sanitizeSessionRecord(employee.cliSessions?.[slot]);
  if (!record) return undefined;
  if (
    record.brainId !== binding.brainId ||
    record.adapter !== binding.adapter ||
    record.modelName !== binding.modelName ||
    record.departmentId !== binding.departmentId ||
    record.cwd !== binding.cwd
  ) {
    return undefined;
  }
  return record;
}

/** Drop both sessions (boss reset, brain switch, department move). */
export function clearEmployeeSessions(employee: Employee): boolean {
  const had = Boolean(employee.cliSessions?.normal || employee.cliSessions?.confidential);
  employee.cliSessions = undefined;
  return had;
}

/**
 * Browser-safe summary for the employee card, derived from the
 * employee's default brain. The session id itself never leaves the
 * server. A stored record for some other brain (fallback, old
 * default) does not count as this brain's session.
 */
export function employeeSessionState(employee: Employee, models: ModelConfig[]): EmployeeSessionState {
  const brain = models.find((m) => m.id === employee.defaultModelId);
  const adapter = brain?.adapter ?? 'mock';
  const confidential = sanitizeSessionRecord(employee.cliSessions?.confidential);
  const confidentialActive = Boolean(confidential?.established && !confidential.unsupported);
  if (!sessionSupported(adapter)) {
    return { status: 'unsupported', adapter, runs: 0, confidentialActive, updatedAt: null };
  }
  const normal = sanitizeSessionRecord(employee.cliSessions?.normal);
  if (normal?.unsupported && normal.brainId === brain!.id && normal.adapter === adapter) {
    return {
      status: 'unsupported',
      adapter,
      runs: 0,
      confidentialActive,
      updatedAt: normal.updatedAt || null,
    };
  }
  if (
    normal?.established &&
    normal.brainId === brain!.id &&
    normal.adapter === adapter &&
    normal.departmentId === employee.departmentId
  ) {
    return {
      status: 'active',
      adapter,
      runs: normal.runs,
      confidentialActive,
      updatedAt: normal.updatedAt || null,
    };
  }
  return { status: 'none', adapter, runs: 0, confidentialActive, updatedAt: null };
}

/** Employee copy safe to send to a browser: ids stripped, summary in. */
export function publicEmployee(employee: Employee, models: ModelConfig[]): Employee {
  const { cliSessions: _stripped, ...rest } = employee;
  return { ...rest, sessionState: employeeSessionState(employee, models) };
}
