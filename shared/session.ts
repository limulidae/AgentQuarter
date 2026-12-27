import type { AdapterKind, CliSessionRecord, Employee, EmployeeSessionState, ModelConfig } from './types.js';

/**
 * Per-employee CLI session continuity: one employee = one continuing
 * CLI conversation, where the CLI verifiably supports resuming one.
 *
 * Support was checked against each CLI's own --help on a real machine
 * (2026-12-26), never guessed:
 * - Claude Code 2.1.355: `--session-id <uuid>` ("Use a specific
 *   session ID for the conversation (must be a valid UUID)") creates
 *   the conversation under an id we mint; `-r, --resume [value]`
 *   ("Resume a conversation by session ID or name") continues it.
 * - Cursor (cursor-agent 2026.12.15): `create-chat` ("Create a new
 *   empty chat and return its ID") mints the id; `--resume [chatId]`
 *   ("Select a session to resume") continues it.
 * - Antigravity (agy 1.6.4): `--conversation` / `--resume` resume a
 *   previous conversation by ID, but print mode offers no verified
 *   way to learn the new conversation's ID (no create flag; the
 *   --output-format json schema is not documented in --help), and
 *   picking "the latest conversation" could steal a colleague's.
 *   Honestly one-shot until that changes.
 * - Muse Code: docs say `muse exec --session-id <uuid>` continues a
 *   session, but no verified way to learn a new session's id from
 *   headless output was available when this was written (the CLI was
 *   not installed on the checking machine). Honestly one-shot until
 *   that is verified against the real CLI.
 * - Codex (codex-cli 0.164.0 --help, checked 2026-12-27): `codex
 *   exec resume <id>` continues a thread, and `--json` events carry
 *   the thread_id — but AQ runs the plain-text template so the
 *   AQ_RESULT marker stays readable, and no signed-in dispatch was
 *   available to verify id capture end to end. Honestly one-shot
 *   until that is verified with a real subscription.
 * - GitHub Copilot / Grok Build: docs describe --resume / -r, but
 *   neither CLI was installed on the checking machine and no
 *   verified way to learn a new session's id from headless output
 *   was available. Honestly one-shot.
 * - Gemini CLI / OpenCode: not installed on the checking machine, so
 *   no flag could be verified. Honestly one-shot; do not add resume
 *   flags from memory — re-check --help on a machine that has them.
 * - Demo (mock), API-key (openai-compatible) and remote-host brains
 *   have no local CLI session to resume: one-shot, labeled as such.
 *
 * Division of labour: main owns the per-employee record (stored in
 * the office state file); quarterd owns execution — it receives the
 * session descriptor over local IPC, applies the CLI's resume flags
 * (creating a Cursor chat first when needed), and reports the outcome
 * back. Main never spawns a subscription CLI to manage sessions.
 */

export const SESSION_SUPPORTED_ADAPTERS: readonly AdapterKind[] = ['claude-code', 'cursor'];

export function sessionSupported(adapter: AdapterKind): boolean {
  return SESSION_SUPPORTED_ADAPTERS.includes(adapter);
}

/** What main asks quarterd to run with (local IPC only). */
export interface SessionDescriptor {
  adapter: AdapterKind;
  /** Existing session id, or null when quarterd must establish one
   *  (Cursor create-chat; Claude ids are minted by main, see below). */
  sessionId: string | null;
  /** True when the conversation already exists in the CLI. */
  established: boolean;
}

/** What quarterd reports back after the run. */
export interface SessionOutcome {
  status: 'active' | 'unsupported' | 'none';
  /** Session id in use after the run (new Cursor chat id included). */
  sessionId?: string;
  established?: boolean;
  /** Plain reason when status is 'unsupported'. */
  reason?: string;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{2,199}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validSessionId(adapter: AdapterKind, id: unknown): id is string {
  if (typeof id !== 'string') return false;
  // Claude Code requires a valid UUID (--session-id help text).
  return adapter === 'claude-code' ? UUID.test(id) : SESSION_ID.test(id);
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
  if (!unsupported && !validSessionId(r.adapter as AdapterKind, r.sessionId)) return undefined;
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
  if (!sessionSupported(adapter) || brain?.remoteHostId) {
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
