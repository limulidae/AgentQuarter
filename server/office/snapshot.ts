import { themeFromState } from '../../protocol/look.js';
import type {
  Ability,
  EmployeeDetails,
  GivenWork,
  Notices,
  Office,
  TaskCard,
  Work,
  WorkState,
} from '../../protocol/v1.js';
import { aiAvailable } from '../../shared/anyowl.js';
import { capOf } from '../../shared/budget.js';
import { publicEmployee } from '../../shared/session.js';
import { DEFAULT_MAX_ROUNDS, isActiveTask, type OfficeState, type Task } from '../../shared/types.js';
import { TASK_TIERS, verificationPolicyOf } from '../../shared/verification.js';
import { budgetUsageToday } from '../budget.js';

/**
 * What an office may know, built field by field from the company state.
 * Nothing is spread: a new field in the state can never reach an office
 * by accident. Instructions, folders, addresses, keys, sessions and the
 * audit log have no place here.
 *
 * Confidential work: its text never goes to an office. Its title goes
 * only to the owner's own one (`direct`), which shows it to the owner.
 */

type State = OfficeState & {
  modelWarnings?: OfficeState['modelWarnings'];
};

export interface CompanyFacts {
  ready: boolean;
  demo: boolean;
}

export function workState(task: Task): WorkState {
  switch (task.status) {
    case 'queued':
      return 'queued';
    case 'running':
      return task.phase === 'draft' ? 'drafting' : 'working';
    case 'awaiting_approval':
      return 'waiting_approval';
    case 'needs_verification':
      return 'needs_check';
    case 'needs_attention':
      return 'needs_you';
    case 'done':
      return 'done';
    case 'failed':
    case 'interrupted':
      return 'failed';
    default:
      return 'closed';
  }
}

const isSecret = (state: State, task: Task, employeeId = task.employeeId): boolean =>
  task.confidential ||
  state.departments.some((d) => d.id === task.departmentId && d.confidentialOnlyInternal) ||
  state.departments.some(
    (d) =>
      d.confidentialOnlyInternal &&
      state.employees.some((e) => e.id === employeeId && e.departmentId === d.id),
  );

function brainOf(state: State, employeeId: string, task: Task | null): string | null {
  const employee = state.employees.find((e) => e.id === employeeId);
  const id = task?.modelUsedId ?? task?.modelOverrideId ?? employee?.defaultModelId;
  const brain = state.models.find((m) => m.id === id);
  if (!brain) return null;
  return employee?.modelName && brain.id === employee.defaultModelId
    ? `${brain.name} · ${employee.modelName}`
    : brain.name;
}

function workOf(state: State, task: Task, owner: boolean): Work {
  const confidential = isSecret(state, task);
  return {
    taskId: task.id,
    title: confidential && !owner ? null : task.title,
    confidential,
    state: workState(task),
    outward: task.outward,
    brain: brainOf(state, task.employeeId, task),
    round: task.continuation?.round ?? 1,
    maxRounds: task.continuation?.maxRounds ?? 1,
    asksPermission: task.status === 'running' && task.waitingFor !== undefined,
    startedAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

/** The task an employee is on: the running one, else the newest unfinished. */
function currentTasks(state: State): Map<string, { now?: Task; last?: Task; open: number }> {
  const byEmployee = new Map<string, { now?: Task; last?: Task; open: number }>();
  const running = new Map(state.employees.map((e) => [e.id, e.currentTaskId]));
  for (const task of state.tasks) {
    let entry = byEmployee.get(task.employeeId);
    if (!entry) byEmployee.set(task.employeeId, (entry = { open: 0 }));
    if (isActiveTask(task)) {
      entry.open += 1;
      const current = running.get(task.employeeId);
      if (task.id === current) entry.now = task;
      else if (entry.now?.id !== current && (!entry.now || task.updatedAt > entry.now.updatedAt)) {
        entry.now = task;
      }
    } else if (!entry.last || task.updatedAt > entry.last.updatedAt) {
      entry.last = task;
    }
  }
  return byEmployee;
}

export function buildOffice(
  state: State,
  facts: CompanyFacts,
  can: readonly Ability[],
  /** The keyed office that looks, if it is one. */
  officeId: string | null = null,
): Omit<Office, 'revision'> {
  const owner = can.includes('direct');
  const usage = budgetUsageToday(state);
  const tasks = currentTasks(state);
  const taskOwner = new Map(state.tasks.map((t) => [t.id, t.employeeId]));
  const waiting = new Map<string, number>();
  let waitingForOwner = 0;
  for (const approval of state.approvals) {
    if (approval.status !== 'pending') continue;
    waitingForOwner += 1;
    const id = taskOwner.get(approval.taskId);
    if (id) waiting.set(id, (waiting.get(id) ?? 0) + 1);
  }
  const limit = (cap: number | undefined): number | null => capOf(cap) || null;
  return {
    company: {
      name: state.companyName ?? '',
      ready: facts.ready,
      demo: facts.demo,
      saving: !state.meta?.saveError,
    },
    counts: {
      employees: state.employees.length,
      working: state.employees.filter((e) => e.status === 'working').length,
      running: state.tasks.filter((t) => t.status === 'running').length,
      waitingForOwner,
    },
    departments: state.departments.map((d) => ({
      id: d.id,
      name: d.name,
      description: d.description,
      floor: d.floor,
      color: d.color,
      confidential: d.confidentialOnlyInternal,
      today: { given: usage.departments[d.id] ?? 0, limit: limit(d.dailyTaskCap) },
    })),
    employees: state.employees.map((e) => {
      const { now, last, open } = tasks.get(e.id) ?? { open: 0 };
      return {
        id: e.id,
        name: e.name,
        title: e.title,
        departmentId: e.departmentId,
        managerId: e.managerId,
        lead: e.isLead,
        color: e.color,
        status: e.status,
        brain: brainOf(state, e.id, null),
        work: now ? workOf(state, now, owner) : null,
        lastWork: last ? workOf(state, last, owner) : null,
        openTasks: open,
        waitingForOwner: waiting.get(e.id) ?? 0,
        today: { given: usage.employees[e.id] ?? 0, limit: limit(e.dailyTaskCap) },
      };
    }),
    look: themeFromState(state.theme),
    ...(officeId && can.includes('assign') ? { yourTasks: givenBy(state, officeId, owner) } : {}),
    ...(owner ? { choices: choicesOf(state) } : {}),
  };
}

const FINISHED_SHOWN = 10;

function givenBy(state: State, officeId: string, owner: boolean): GivenWork[] {
  let finished = 0;
  return state.tasks
    .filter((task) => task.givenByOffice?.id === officeId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .filter((task) => isActiveTask(task) || ++finished <= FINISHED_SHOWN)
    .map((task) => ({
      ...workOf(state, task, owner),
      employeeId: task.employeeId,
      ref: task.givenByOffice?.ref ?? null,
    }));
}

function choicesOf(state: State): Office['choices'] {
  const maxRounds = state.defaultMaxRounds ?? DEFAULT_MAX_ROUNDS;
  const policy = verificationPolicyOf(state);
  return {
    brains: state.models
      .filter((m) => aiAvailable(m.adapter))
      .map((m) => ({ id: m.id, name: m.name, internal: m.internal })),
    maxRounds,
    importance: TASK_TIERS.map((id) => ({ id, maxRounds: policy.tiers[id].maxRounds ?? maxRounds })),
  };
}

export function buildTaskCard(state: State, task: Task, owner: boolean): TaskCard {
  const work = workOf(state, task, owner);
  const text = <T>(value: T): T | null => (work.confidential ? null : value);
  return {
    ...work,
    employeeId: task.employeeId,
    employeeName: state.employees.find((e) => e.id === task.employeeId)?.name ?? '',
    text: text(task.prompt || task.title),
    draft: text(task.draft),
    result: text(task.result),
    problem: text(task.error),
    pretend: task.resultIsMock || task.draftIsMock,
  };
}

const LATEST_TEXT = 1200;

export function buildEmployeeDetails(
  state: State,
  employeeId: string,
  owner: boolean,
): EmployeeDetails | null {
  const raw = state.employees.find((e) => e.id === employeeId);
  if (!raw) return null;
  const tasks = currentTasks(state).get(employeeId);
  const withText = state.tasks
    .filter((t) => t.employeeId === employeeId && (t.draft || t.result || t.error))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const newest = tasks?.now ?? withText;
  const hidden = newest !== undefined && isSecret(state, newest);
  const text = newest?.draft ?? newest?.result ?? newest?.error;
  const seen = new Set<string>();
  const lines = state.tasks
    .flatMap((task) => (task.thread ?? []).map((m) => ({ m, hidden: isSecret(state, task, employeeId) })))
    .filter(
      ({ m }) =>
        (m.fromEmployeeId === employeeId || m.toEmployeeId === employeeId) &&
        !seen.has(m.id) &&
        seen.add(m.id),
    )
    .sort((a, b) => b.m.at.localeCompare(a.m.at))
    .slice(0, 3);
  const brain = state.models.find((m) => m.id === raw.defaultModelId);
  const missing = state.modelWarnings?.find((w) => w.employeeId === employeeId);
  const session = publicEmployee(raw, state.models).sessionState;
  return {
    employeeId,
    latest:
      newest && text && !hidden
        ? { taskId: newest.id, title: newest.title, text: text.slice(0, LATEST_TEXT) }
        : null,
    latestHidden: hidden,
    nextStep: hidden ? null : (tasks?.now?.continuation?.nextStep ?? null),
    conversations: lines.map(({ m, hidden: secret }) => ({
      from: m.kind === 'boss' ? null : m.fromName,
      to: m.toName,
      text: secret ? null : m.message.slice(0, 160),
      at: m.at,
    })),
    routines: state.routines
      .filter((r) => r.employeeId === employeeId && (owner || !r.confidential))
      .map((r) => ({ name: r.name, enabled: r.enabled })),
    otherBrains: raw.fallbackModelIds.map((id) => state.models.find((m) => m.id === id)?.name ?? id),
    brainProblem:
      brain && !aiAvailable(brain.adapter)
        ? { kind: 'unavailable', name: brain.name, suggestions: [] }
        : missing
          ? { kind: 'model-missing', name: missing.modelName, suggestions: missing.suggestions }
          : null,
    memory: session
      ? { state: session.status, runs: session.runs, confidential: session.confidentialActive }
      : null,
  };
}

/** The bell. Titles of confidential work, and of work that is gone, stay hidden from a guest. */
export function buildNotices(state: State, list: Notices, owner: boolean): Notices {
  const known = new Map(state.tasks.map((t) => [t.id, t]));
  return {
    unread: list.unread,
    notifications: list.notifications.map((n) => {
      const task = n.taskId ? known.get(n.taskId) : undefined;
      const show = owner || (task !== undefined && !isSecret(state, task));
      return {
        id: n.id,
        kind: n.kind,
        taskId: n.taskId,
        taskTitle: show ? n.taskTitle : '',
        employeeName: n.employeeName,
        detail: show ? n.detail : '',
        at: n.at,
        readAt: n.readAt,
      };
    }),
  };
}

export const isSecretTask = (state: State, task: Task): boolean => isSecret(state, task);
