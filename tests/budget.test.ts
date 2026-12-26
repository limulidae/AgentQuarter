import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { cancelTask, createTask, decideApproval, passTask } from '../server/dispatch.js';
import { budgetUsageToday, isBudgetCapError } from '../server/budget.js';
import { routineTick } from '../server/scheduler.js';
import { companySummary, simulatePlan } from '../server/architect.js';
import { sanitizeImport } from '../server/import.js';
import { buildConfigExport } from '../server/setup.js';
import { parseBody, EMPLOYEE_SPEC } from '../server/validate.js';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import type { Task } from '../shared/types.js';
import { startTestServer } from './server-harness.js';

function makeStore(): { store: Store; config: AppConfig } {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-budget-'));
  const store = new Store(dataDir);
  const config: AppConfig = {
    port: 0,
    token: 'test-token',
    dataDir,
    workspaces: [join(dataDir, 'workspaces')],
    adapters: {
      'claude-code': { command: 'aq-nonexistent-binary-xyz', args: ['-p', '{prompt}'], timeoutMs: 5000 },
    },
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
  };
  return { store, config };
}

async function waitFor(task: Task, statuses: Task['status'][], timeoutMs = 5000): Promise<Task> {
  const start = Date.now();
  while (!statuses.includes(task.status)) {
    if (Date.now() - start > timeoutMs) throw new Error(`task stuck in ${task.status}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  return task;
}

const emp = (store: Store, id: string) => store.state.employees.find((e) => e.id === id)!;
const dept = (store: Store, id: string) => store.state.departments.find((d) => d.id === id)!;
const usedEmp = (store: Store, id: string, now?: Date) =>
  budgetUsageToday(store.state, now).employees[id] ?? 0;
const usedDept = (store: Store, id: string, now?: Date) =>
  budgetUsageToday(store.state, now).departments[id] ?? 0;

test('employee cap: warn at 80%, stop at cap with bilingual plain error, override once', async () => {
  const { store, config } = makeStore();
  emp(store, 'admin-1').dailyTaskCap = 5;
  for (let i = 0; i < 5; i++) {
    const task = createTask(store, config, { title: `t${i}`, prompt: 'x', employeeId: 'admin-1' });
    await waitFor(task, ['done', 'failed']);
    assert.equal(task.status, 'done');
  }
  assert.equal(usedEmp(store, 'admin-1'), 5);
  // Crossing into the 80% zone (4/5) warned exactly once.
  const warnings = store.state.audit.filter((a) => a.action === 'budget.warning');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].detail, /4 of today's 5/);

  assert.throws(
    () => createTask(store, config, { title: 'secret title', prompt: 'x', employeeId: 'admin-1' }),
    (err: unknown) => {
      assert.ok(isBudgetCapError(err));
      assert.match(
        err.message,
        /Daily limit reached: Mia has reached today's limit of 5 tasks \(5 dispatched\)/,
      );
      assert.match(err.message, /今日上限已達/);
      assert.match(err.message, /allow this one dispatch over the limit/);
      // Confidential safety: the refusal never carries task text.
      assert.ok(!err.message.includes('secret title'));
      return true;
    },
  );
  assert.equal(usedEmp(store, 'admin-1'), 5, 'a refused dispatch is not counted');

  // Boss override: runs, is counted over the cap, and is audited.
  const over = createTask(store, config, {
    title: 'urgent',
    prompt: 'x',
    employeeId: 'admin-1',
    budgetOverrideOnce: true,
  });
  await waitFor(over, ['done', 'failed']);
  assert.equal(over.status, 'done');
  assert.equal(usedEmp(store, 'admin-1'), 6);
  assert.ok(store.state.audit.some((a) => a.action === 'budget.override' && a.detail.includes('Mia')));
  // The override was once only: the next dispatch is refused again.
  assert.throws(
    () => createTask(store, config, { title: 'again', prompt: 'x', employeeId: 'admin-1' }),
    /Daily limit reached/,
  );
});

test('department cap aggregates every member; other departments unaffected', async () => {
  const { store, config } = makeStore();
  dept(store, 'news').dailyTaskCap = 2;
  const a = createTask(store, config, { title: 'a', prompt: 'x', employeeId: 'news-2' });
  const b = createTask(store, config, { title: 'b', prompt: 'x', employeeId: 'news-lead' });
  await waitFor(a, ['done', 'failed']);
  await waitFor(b, ['done', 'failed']);
  assert.equal(usedDept(store, 'news'), 2);
  assert.throws(
    () => createTask(store, config, { title: 'c', prompt: 'x', employeeId: 'news-2' }),
    /department has reached today's limit of 2 tasks/,
  );
  const other = createTask(store, config, { title: 'd', prompt: 'x', employeeId: 'admin-1' });
  await waitFor(other, ['done', 'failed']);
  assert.equal(other.status, 'done');
});

test('0/unset cap is unlimited and usage still counts honestly', async () => {
  const { store, config } = makeStore();
  emp(store, 'admin-1').dailyTaskCap = 0;
  for (let i = 0; i < 3; i++) {
    const task = createTask(store, config, { title: `t${i}`, prompt: 'x', employeeId: 'admin-1' });
    await waitFor(task, ['done', 'failed']);
  }
  assert.equal(usedEmp(store, 'admin-1'), 3);
});

test('caps reset at local midnight (injectable clock)', async () => {
  const { store, config } = makeStore();
  emp(store, 'admin-1').dailyTaskCap = 1;
  const day1 = new Date(2026, 11, 26, 23, 59);
  const day2 = new Date(2026, 11, 27, 0, 1);
  const first = createTask(store, config, { title: 'a', prompt: 'x', employeeId: 'admin-1', now: day1 });
  await waitFor(first, ['done', 'failed']);
  assert.equal(usedEmp(store, 'admin-1', day1), 1);
  assert.equal(usedEmp(store, 'admin-1', day2), 0, 'next local day starts at zero');
  assert.throws(
    () => createTask(store, config, { title: 'b', prompt: 'x', employeeId: 'admin-1', now: day1 }),
    /Daily limit reached/,
  );
  const next = createTask(store, config, { title: 'b', prompt: 'x', employeeId: 'admin-1', now: day2 });
  await waitFor(next, ['done', 'failed']);
  assert.equal(next.status, 'done');
  assert.equal(store.state.budget?.date, '2026-12-27');
});

test('a queued task cancelled before it starts releases its reservation', async () => {
  const { store, config } = makeStore();
  process.env.AQ_MOCK_DELAY_MS = '400';
  try {
    // Fill the global run slots so the capped task stays queued.
    const blockers = ['admin-lead', 'pub-1', 'news-2', 'eng-2'].map((id) =>
      createTask(store, config, { title: 'block', prompt: 'x', employeeId: id }),
    );
    emp(store, 'admin-1').dailyTaskCap = 1;
    const queued = createTask(store, config, { title: 'q', prompt: 'x', employeeId: 'admin-1' });
    assert.equal(queued.status, 'queued');
    assert.equal(usedEmp(store, 'admin-1'), 1, 'queued work holds its slot');
    cancelTask(store, queued.id);
    assert.equal(usedEmp(store, 'admin-1'), 0, 'never ran, so the budget is released');
    await Promise.all(blockers.map((t) => waitFor(t, ['done', 'failed'])));
  } finally {
    process.env.AQ_MOCK_DELAY_MS = '5';
  }
});

test('outward draft and execute each count; approval at cap stays pending', async () => {
  const { store, config } = makeStore();
  config.adapters = {
    'claude-code': {
      command: process.execPath,
      args: ['-e', 'console.log("sent\\nAQ_RESULT: {\\"performed\\":true,\\"evidence\\":\\"ok\\"}")'],
      timeoutMs: 5000,
    },
  };
  emp(store, 'admin-1').dailyTaskCap = 1;
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: 'admin-1',
    outward: true,
  });
  await waitFor(task, ['awaiting_approval', 'failed']);
  assert.equal(usedEmp(store, 'admin-1'), 1, 'the draft dispatch counted');
  // Real draft + real runtime for execute (mock drafts re-draft instead).
  task.draft = 'Real draft';
  task.draftIsMock = false;
  const employee = emp(store, 'admin-1');
  employee.defaultModelId = 'claude-sonnet';
  employee.allowedModelIds = ['claude-sonnet'];
  const approval = store.state.approvals.find((a) => a.taskId === task.id && a.status === 'pending')!;
  assert.throws(() => decideApproval(store, config, task.id, true, approval.id), /Daily limit reached/);
  assert.equal(approval.status, 'pending', 'approval is not spent by a budget refusal');
  assert.equal(task.status, 'awaiting_approval');
  decideApproval(store, config, task.id, true, approval.id, { budgetOverrideOnce: true });
  await waitFor(task, ['done', 'failed', 'needs_verification']);
  assert.equal(task.status, 'done');
  assert.equal(usedEmp(store, 'admin-1'), 2, 'draft + execute = two dispatches');
});

test('each work-chain hop counts for its receiver; a capped receiver stops the chain visibly', async () => {
  const { store, config } = makeStore();
  const first = createTask(store, config, {
    title: 'chain',
    prompt: 'x',
    employeeId: 'admin-1',
    flowEmployeeIds: ['news-2'],
  });
  await waitFor(first, ['done', 'failed']);
  // The hop is a new task for news-2.
  for (let i = 0; i < 100 && !store.state.tasks.some((t) => t.employeeId === 'news-2'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const hop = store.state.tasks.find((t) => t.employeeId === 'news-2')!;
  await waitFor(hop, ['done', 'failed']);
  assert.equal(usedEmp(store, 'admin-1'), 1);
  assert.equal(usedEmp(store, 'news-2'), 1);

  // Now cap the receiver at what they already used: the chain stops
  // with the budget reason on the thread instead of dispatching.
  emp(store, 'news-2').dailyTaskCap = 1;
  const second = createTask(store, config, {
    title: 'chain2',
    prompt: 'x',
    employeeId: 'admin-1',
    flowEmployeeIds: ['news-2'],
  });
  await waitFor(second, ['done', 'failed']);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(usedEmp(store, 'news-2'), 1, 'no hop dispatched past the cap');
  assert.match(String(second.error), /Daily limit reached/);
});

test('fallback attempt counts as another run', async () => {
  const { store, config } = makeStore();
  const employee = emp(store, 'news-3'); // claude-sonnet, nonexistent binary
  employee.fallbackModelIds = ['mock'];
  const task = createTask(store, config, { title: 'write', prompt: 'x', employeeId: 'news-3' });
  await waitFor(task, ['done', 'failed']);
  assert.equal(task.status, 'done');
  assert.equal(task.resultIsMock, true);
  assert.equal(usedEmp(store, 'news-3'), 2, 'failed real run + mock fallback both counted');
});

test('routine at the cap skips and records the budget reason on the card', async () => {
  const { store, config } = makeStore();
  emp(store, 'admin-1').dailyTaskCap = 1;
  const used = createTask(store, config, { title: 'a', prompt: 'x', employeeId: 'admin-1' });
  await waitFor(used, ['done', 'failed']);
  const routine = store.state.routines[0];
  routine.employeeId = 'admin-1';
  routine.enabled = true;
  routine.cron = '* * * * *';
  routine.title = 'patrol';
  routine.prompt = 'check';
  const tasksBefore = store.state.tasks.length;
  routineTick(store, config, new Date());
  assert.equal(store.state.tasks.length, tasksBefore, 'no task dispatched past the cap');
  assert.equal(routine.skippedCount, 1);
  assert.equal(routine.lastSkipReason, 'budget');
  assert.match(String(routine.lastSkipError), /Daily limit reached/);
  assert.ok(store.state.audit.some((a) => a.action === 'routine.skipped_budget'));
});

test('boss pass to a capped colleague refuses before closing the current step', async () => {
  const { store, config } = makeStore();
  emp(store, 'news-2').dailyTaskCap = 1;
  const used = createTask(store, config, { title: 'a', prompt: 'x', employeeId: 'news-2' });
  await waitFor(used, ['done', 'failed']);
  const mine = createTask(store, config, { title: 'b', prompt: 'x', employeeId: 'admin-1' });
  await waitFor(mine, ['done', 'failed']);
  assert.throws(() => passTask(store, config, mine.id, 'news-2', 'take it'), /Daily limit reached/);
  assert.equal(mine.status, 'done', 'original step untouched by the refused pass');
  const passed = passTask(store, config, mine.id, 'news-2', 'take it', { budgetOverrideOnce: true });
  await waitFor(passed, ['done', 'failed']);
  assert.equal(usedEmp(store, 'news-2'), 2);
});

test('architect sets caps via ops with preview; bad caps refused', () => {
  const { store } = makeStore();
  const simulated = simulatePlan(store.state, [
    { op: 'update_employee', id: 'admin-1', dailyTaskCap: 20 },
    { op: 'update_department', id: 'news', dailyTaskCap: 50 },
    {
      op: 'create_employee',
      ref: 'emp-new',
      name: 'New',
      title: 'Helper',
      departmentId: 'news',
      brainId: 'mock',
      dailyTaskCap: 10,
    },
    { op: 'create_department', ref: 'dept-new', name: 'Legal', floor: 2, dailyTaskCap: 30 },
  ]);
  assert.ok(!('error' in simulated), 'error' in simulated ? simulated.error : '');
  const preview = simulated.result.preview;
  assert.match(preview[0].params.after, /dailyTaskCap: 20/);
  assert.match(preview[0].params.before, /dailyTaskCap: unlimited/);
  assert.match(preview[1].params.after, /dailyTaskCap: 50/);
  assert.equal(preview[2].params.dailyTaskCap, '10');
  assert.equal(preview[3].params.dailyTaskCap, '30');
  assert.equal(emp({ state: simulated.result.state } as Store, 'admin-1').dailyTaskCap, 20);

  for (const bad of [2.5, -1, 10_001, '5']) {
    const refused = simulatePlan(store.state, [{ op: 'update_employee', id: 'admin-1', dailyTaskCap: bad }]);
    assert.ok('error' in refused, `cap ${String(bad)} must be refused`);
  }
  // Clearing a cap back to unlimited is a visible change.
  emp(store, 'admin-1').dailyTaskCap = 20;
  const cleared = simulatePlan(store.state, [{ op: 'update_employee', id: 'admin-1', dailyTaskCap: 0 }]);
  assert.ok(!('error' in cleared));
  assert.match(cleared.result.preview[0].params.after, /dailyTaskCap: unlimited/);
});

test('confidential department usage never reaches the architect summary', async () => {
  const { store, config } = makeStore();
  const finance = dept(store, 'finance');
  finance.confidentialOnlyInternal = true;
  finance.dailyTaskCap = 10;
  const member = store.state.employees.find((e) => e.departmentId === 'finance')!;
  member.dailyTaskCap = 5;
  store.state.budget = {
    date: budgetUsageToday(store.state).date,
    employees: { [member.id]: 3, 'admin-1': 2 },
    departments: { finance: 3 },
  };
  const summary = JSON.parse(companySummary(store.state)) as {
    departments: { id: string; dailyTaskCap: number; tasksToday?: number }[];
    employees: { id: string; dailyTaskCap: number; tasksToday?: number }[];
  };
  const fin = summary.departments.find((d) => d.id === 'finance')!;
  assert.equal(fin.dailyTaskCap, 10, 'the cap itself is org policy');
  assert.equal(fin.tasksToday, undefined, 'confidential usage volume stays local');
  const finMember = summary.employees.find((e) => e.id === member.id)!;
  assert.equal(finMember.tasksToday, undefined);
  const mia = summary.employees.find((e) => e.id === 'admin-1')!;
  assert.equal(mia.tasksToday, 2, 'open departments report usage so plans can respect caps');
  void config;
});

test('export/import carry caps (not usage); import bounds and types checked', () => {
  const { store } = makeStore();
  emp(store, 'admin-1').dailyTaskCap = 7;
  dept(store, 'news').dailyTaskCap = 40;
  store.state.budget = { date: '2026-12-26', employees: { 'admin-1': 3 }, departments: {} };
  const exported = buildConfigExport(store.state) as unknown as Record<string, unknown>;
  assert.ok(!JSON.stringify(exported).includes('"budget"'), 'usage ledger is not exported');
  const clean = sanitizeImport(exported, new Map());
  assert.ok(!('error' in clean), 'error' in clean ? clean.error : '');
  assert.equal(clean.employees.find((e) => e.id === 'admin-1')?.dailyTaskCap, 7);
  assert.equal(clean.departments.find((d) => d.id === 'news')?.dailyTaskCap, 40);

  const wrongType = structuredClone(exported) as { employees: Record<string, unknown>[] };
  wrongType.employees[0].dailyTaskCap = '5';
  const refused = sanitizeImport(wrongType, new Map());
  assert.ok('error' in refused && /dailyTaskCap/.test(refused.error));

  const huge = structuredClone(exported) as { departments: Record<string, unknown>[] };
  huge.departments[0].dailyTaskCap = 999_999;
  const clamped = sanitizeImport(huge, new Map());
  assert.ok(!('error' in clamped));
  assert.equal(clamped.departments[0].dailyTaskCap, 10_000);
  assert.ok(clamped.adjustments.some((a) => a.includes('dailyTaskCap')));
});

test('route validation: cap must be a whole number in bounds', () => {
  for (const bad of [2.5, -1, 10_001, '5', true]) {
    const parsed = parseBody({ dailyTaskCap: bad }, EMPLOYEE_SPEC, { partial: true, what: 'an employee' });
    assert.ok('error' in parsed, `cap ${String(bad)} refused`);
  }
  const ok = parseBody({ dailyTaskCap: 0 }, EMPLOYEE_SPEC, { partial: true, what: 'an employee' });
  assert.ok(!('error' in ok));
});

test('routes: PATCH cap, dispatch stops at cap, override flag dispatches', async () => {
  const server = await startTestServer();
  try {
    const patch = await server.api('/api/employees/admin-1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dailyTaskCap: 1 }),
    });
    assert.equal(patch.status, 200);
    const badPatch = await server.api('/api/employees/admin-1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dailyTaskCap: 1.5 }),
    });
    assert.equal(badPatch.status, 400);

    const post = (body: Record<string, unknown>) =>
      server.api('/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'x', prompt: 'x', employeeId: 'admin-1', ...body }),
      });
    assert.equal((await post({})).status, 200);
    const blocked = await post({});
    assert.equal(blocked.status, 400);
    assert.match(((await blocked.json()) as { error: string }).error, /Daily limit reached/);
    assert.equal((await post({ budgetOverrideOnce: true })).status, 200);
    // String "false" must not become an override.
    assert.equal((await post({ budgetOverrideOnce: 'false' })).status, 400);
  } finally {
    server.close();
  }
});

test('architect dispatch preview warns at the cap; raising the cap in the same plan clears it', () => {
  const { store } = makeStore();
  emp(store, 'admin-1').dailyTaskCap = 1;
  store.state.budget = {
    date: budgetUsageToday(store.state).date,
    employees: { 'admin-1': 1 },
    departments: {},
  };
  const blocked = simulatePlan(store.state, [
    { op: 'dispatch_task', employeeId: 'admin-1', title: 'x', prompt: 'x' },
  ]);
  assert.ok(!('error' in blocked));
  assert.equal(blocked.result.preview[0].warning, 'budget');
  const raised = simulatePlan(store.state, [
    { op: 'update_employee', id: 'admin-1', dailyTaskCap: 5 },
    { op: 'dispatch_task', employeeId: 'admin-1', title: 'x', prompt: 'x' },
  ]);
  assert.ok(!('error' in raised));
  assert.equal(raised.result.preview[1].warning, 'dispatch');
});
