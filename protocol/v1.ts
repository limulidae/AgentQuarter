/**
 * The office protocol, version 1, as types.
 *
 * docs: protocol/SPEC.md. The spec is the contract; this file is the
 * same contract for TypeScript. The backend (server/office/) builds
 * exactly these shapes and the 3D office (office/) reads nothing else.
 *
 * Rules for changing it:
 * - Adding a field, a request, an error code or an ability is fine:
 *   clients ignore what they do not know.
 * - Removing or renaming anything, or giving a field another meaning,
 *   needs protocol/v2.ts, and version 1 goes on beside it.
 */
import type { OfficeTheme, SavedThemePreset } from './look.js';

export const PROTOCOL_NAME = 'agent-quarter-office';
export const PROTOCOL_VERSION = 1;

/** Socket and discovery: the same address answers both. */
export const OFFICE_PATH = '/office/v1';
export const SNAPSHOT_PATH = '/office/v1/snapshot';
export const SPEC_PATH = '/office/v1/spec';

/**
 * What a connection may do. `see` is always there. `read` and `assign`
 * can be given to any office. `direct` and `look` belong to the office
 * that ships with the backend and opens with the owner's own sign-in;
 * no key can hold them.
 */
export type Ability = 'see' | 'read' | 'assign' | 'direct' | 'look';
export const KEY_ABILITIES = ['read', 'assign'] as const;

export type EmployeeStatus = 'idle' | 'working' | 'waiting' | 'error';

export type WorkState =
  /** Accepted, not started. */
  | 'queued'
  /** Preparing a draft; nothing leaves the company. */
  | 'drafting'
  | 'working'
  /** A draft waits for the owner's approval on the management page. */
  | 'waiting_approval'
  /** It may or may not have happened; the owner has to look. */
  | 'needs_check'
  /** Stopped unfinished; the owner decides. */
  | 'needs_you'
  | 'done'
  | 'failed'
  /** Refused, cancelled or closed by the owner. */
  | 'closed';

export interface DayUse {
  given: number;
  /** null = no limit. */
  limit: number | null;
}

export interface Work {
  taskId: string;
  /** null when it is confidential and this office may not know it. */
  title: string | null;
  confidential: boolean;
  state: WorkState;
  /** True for work that acts outside the company, like sending mail. */
  outward: boolean;
  /** The AI that does it, as people call it. */
  brain: string | null;
  round: number;
  maxRounds: number;
  /** The AI wants to do something and waits until the owner allows it. */
  asksPermission: boolean;
  startedAt: string;
  updatedAt: string;
}

/** Work that this office gave. */
export interface GivenWork extends Work {
  employeeId: string;
  /** The `ref` that came with task.assign, or null. */
  ref: string | null;
}

export interface OfficeEmployee {
  id: string;
  name: string;
  title: string;
  departmentId: string;
  /** null = reports to the owner. */
  managerId: string | null;
  lead: boolean;
  /** #rrggbb */
  color: string;
  status: EmployeeStatus;
  brain: string | null;
  /** What this employee is on now, or null. */
  work: Work | null;
  /** The newest finished work, or null. */
  lastWork: Work | null;
  /** Unfinished tasks of this employee, the one in `work` included. */
  openTasks: number;
  /** Drafts of this employee that wait for the owner's approval. */
  waitingForOwner: number;
  today: DayUse;
}

export interface OfficeDepartment {
  id: string;
  name: string;
  description: string;
  floor: number;
  color: string;
  confidential: boolean;
  today: DayUse;
}

export type Importance = 'routine' | 'important' | 'critical';

/** What a dispatch form can offer. Only with the `direct` ability. */
export interface AssignChoices {
  brains: { id: string; name: string; internal: boolean }[];
  maxRounds: number;
  importance: { id: Importance; maxRounds: number }[];
}

export interface Office {
  /** Grows with every change; starts again when the backend restarts. */
  revision: number;
  company: {
    name: string;
    /** False until the owner has set the company up. */
    ready: boolean;
    /** True = answers are pretend. Show that. */
    demo: boolean;
    /** False = the backend cannot save right now. */
    saving: boolean;
  };
  counts: {
    employees: number;
    /** Employees who work right now. */
    working: number;
    /** Tasks that run right now. */
    running: number;
    /** Drafts that wait for the owner's approval on the management page. */
    waitingForOwner: number;
  };
  departments: OfficeDepartment[];
  employees: OfficeEmployee[];
  /** Colors, light and building the owner chose. Follow it or not. */
  look: OfficeTheme;
  /**
   * What this office gave, newest first: all of it that is unfinished,
   * and the newest finished. Only for an office with a key and `assign`.
   */
  yourTasks?: GivenWork[];
  choices?: AssignChoices;
}

/* ---- Client to backend -------------------------------------------- */

export interface Hello {
  type: 'hello';
  protocol: number;
  key?: string;
  client?: { name?: string; version?: string };
}

export interface AssignInput {
  employeeId: string;
  text: string;
  title?: string;
  confidential?: boolean;
  /**
   * A name the office picks for this order. Sent twice, it is one task:
   * the second time returns the first one. For offices with a key.
   */
  ref?: string;
  /** The rest needs the `direct` ability. */
  outward?: boolean;
  brainId?: string | null;
  thenEmployeeIds?: string[];
  importance?: Importance;
  maxRounds?: number;
  overLimitOnce?: boolean;
}

export interface TaskCard extends Work {
  employeeId: string;
  employeeName: string;
  /** What was asked. null when it is hidden from this office. */
  text: string | null;
  /** The draft that waits, or the last one. */
  draft: string | null;
  result: string | null;
  /** Why it stopped or failed, in plain words. */
  problem: string | null;
  /** True = the draft or result is pretend (demo). */
  pretend: boolean;
}

export interface EmployeeDetails {
  employeeId: string;
  /** Newest text of this employee's work, at most 1,200 characters. */
  latest: { taskId: string; title: string; text: string } | null;
  /** The newest work is confidential, so its text is not here. */
  latestHidden: boolean;
  /** Where the current work stands, in the employee's words. */
  nextStep: string | null;
  conversations: { from: string | null; to: string | null; text: string | null; at: string }[];
  routines: { name: string; enabled: boolean }[];
  otherBrains: string[];
  /** Why this employee's AI cannot be used as set, or null. */
  brainProblem: { kind: 'unavailable' | 'model-missing'; name: string; suggestions: string[] } | null;
  memory: { state: 'active' | 'none' | 'unsupported'; runs: number; confidential: boolean } | null;
}

export interface Notice {
  id: string;
  kind:
    | 'task_done'
    | 'task_approval'
    | 'task_error'
    | 'task_needs_verification'
    | 'task_needs_attention'
    | 'task_waiting';
  taskId: string | null;
  taskTitle: string;
  employeeName: string;
  detail: string;
  at: string;
  readAt: string | null;
}

export interface Notices {
  notifications: Notice[];
  unread: number;
}

/** Every request: what goes in, what comes back, what it needs. */
export interface Requests {
  'employee.get': { with: { employeeId: string }; result: EmployeeDetails };
  'task.assign': { with: AssignInput; result: TaskCard };
  'task.get': { with: { taskId: string }; result: TaskCard };
  'task.find': {
    with: { text?: string; employeeId?: string; offset?: number; limit?: number };
    result: { tasks: TaskCard[]; total: number };
  };
  'task.cancel': { with: { taskId: string }; result: TaskCard };
  'notices.list': { with: Record<string, never>; result: Notices };
  'notices.read': { with: { id?: string; all?: boolean }; result: Notices };
  'look.set': { with: Partial<OfficeTheme>; result: OfficeTheme };
  'look.designs': { with: Record<string, never>; result: { designs: SavedThemePreset[] } };
  'look.saveDesign': {
    with: { name: string; replace?: boolean };
    result: { designs: SavedThemePreset[] };
  };
  'look.deleteDesign': { with: { id: string }; result: { designs: SavedThemePreset[] } };
}
export type RequestName = keyof Requests;

export const REQUEST_NEEDS: Record<RequestName, Ability> = {
  'employee.get': 'read',
  'task.assign': 'assign',
  // An office may always ask about tasks it gave itself.
  'task.get': 'read',
  'task.find': 'read',
  'task.cancel': 'assign',
  'notices.list': 'read',
  'notices.read': 'direct',
  'look.set': 'look',
  'look.designs': 'look',
  'look.saveDesign': 'look',
  'look.deleteDesign': 'look',
};

export interface RequestMessage {
  type: 'request';
  id: string;
  do: string;
  with?: unknown;
}

/* ---- Backend to client -------------------------------------------- */

export const ERROR_CODES = [
  /** Not JSON, not an object, or not a message this version knows. */
  'bad_message',
  /** The first message must be hello, within 10 seconds. */
  'hello_first',
  'version_not_supported',
  /** No key, a wrong key, or one the owner took back. */
  'unauthorized',
  'unknown_request',
  /** This connection lacks the ability. */
  'not_allowed',
  'not_found',
  /** A field is missing, unknown or out of range. */
  'invalid',
  /** It exists already; ask the person, then send replace: true. */
  'exists',
  /** Too fast, too much unfinished work, or too many connections. */
  'too_many',
  /** The daily limit the owner set is reached. */
  'limit_reached',
  /** The backend is shutting down. */
  'stopping',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ProtocolProblem {
  code: ErrorCode;
  /** One or two plain English sentences that may be shown. */
  message: string;
}

export interface Welcome {
  type: 'welcome';
  protocol: 1;
  server: { name: string; version: string };
  can: Ability[];
  /** Path of the management page on the same address. */
  manage: string;
}

export type ServerMessage =
  | Welcome
  | { type: 'office'; office: Office }
  | { type: 'reply'; id: string; ok: true; result: unknown }
  | { type: 'reply'; id: string; ok: false; error: ProtocolProblem }
  | { type: 'error'; error: ProtocolProblem };

export interface Snapshot {
  office: Office;
  can: Ability[];
  manage: string;
}

export interface Discovery {
  name: typeof PROTOCOL_NAME;
  protocols: number[];
  socket: string;
  snapshot: string;
  spec: string;
  manage: string;
}

/** The socket closes with one of these after an `error` message. */
export const CLOSE = { badMessage: 4400, unauthorized: 4401, version: 4426, tooMany: 4429 } as const;
