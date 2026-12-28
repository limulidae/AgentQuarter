import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { runAdapter } from '../server/adapters.js';
import type { AppConfig } from '../server/config.js';
import { moveEmployeeToDepartment } from '../server/org.js';
import { publicState } from '../server/publicState.js';
import { moveEmployeeToBrain } from '../server/routing.js';
import { buildConfigExport } from '../server/setup.js';
import {
  clearEmployeeSessions,
  employeeSessionState,
  matchingSession,
  sessionSupported,
} from '../shared/session.js';
import type { Employee, ModelConfig, OfficeState, Task } from '../shared/types.js';
import { installFakeExecutor } from './fake-executor.js';
import { startTestServer } from './server-harness.js';

/**
 * Per-employee session continuity through the Paseo executor (fake
 * here): one agent per employee + slot, resumed by id; confidential
 * work gets its own agent; draft runs never touch the session agent
 * (its mode was fixed for normal work).
 */

const dir = mkdtempSync(join(tmpdir(), 'aq-session-'));
const ws = join(dir, 'ws');
mkdirSync(ws, { recursive: true });

const config = {
  port: 0,
  token: '',
  dataDir: join(dir, 'data'),
  configPath: join(dir, 'config.local.json'),
  workspaces: [ws],
  adapters: {},
  draftRiskAcknowledged: [],
  draftUseEmployeeWorkspace: true,
  allowedHosts: [],
  allowedOrigins: [],
  devMode: false,
  services: {},
} as unknown as AppConfig;

const fake = installFakeExecutor(
  (input) => `${input.adapter} done\nAQ_STATUS: {"status": "complete", "nextStep": ""}`,
);
after(() => fake.restore());

let seq = 0;
function employee(over: Partial<Employee> = {}): Employee {
  seq += 1;
  return {
    id: `emp-${seq}`,
    name: `Emp${seq}`,
    title: 'Engineer',
    departmentId: 'dept-1',
    managerId: null,
    isLead: false,
    defaultModelId: 'claude-brain',
    allowedModelIds: ['claude-brain'],
    fallbackModelIds: [],
    workspace: ws,
    status: 'idle',
    currentTaskId: null,
    color: '#000',
    ...over,
  };
}
function task(over: Partial<Task> = {}): Task {
  seq += 1;
  return {
    id: `task-${seq}`,
    title: 'Do work',
    prompt: 'do the work',
    employeeId: 'emp-x',
    departmentId: 'dept-1',
    status: 'running',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  };
}
const claudeBrain: ModelConfig = {
  id: 'claude-brain',
  name: 'Claude Code',
  adapter: 'claude-code',
  model: 'opus',
  internal: false,
};
const agyBrain: ModelConfig = {
  id: 'agy-brain',
  name: 'Antigravity',
  adapter: 'antigravity',
  model: '',
  internal: false,
};

test('session support: every CLI adapter, never mock/API brains', () => {
  for (const kind of [
    'claude-code',
    'cursor',
    'antigravity',
    'gemini',
    'opencode',
    'muse-code',
    'codex',
    'copilot',
    'grok',
  ] as const) {
    assert.equal(sessionSupported(kind), true, kind);
  }
  for (const kind of ['mock', 'openai-compatible'] as const) {
    assert.equal(sessionSupported(kind), false, kind);
  }
});

test('first task creates the employee agent, later tasks resume it', async () => {
  const emp = employee();
  const before = fake.calls.length;
  const r1 = await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(r1.ok, true, r1.error ?? '');
  const record = emp.cliSessions?.normal;
  assert.ok(record?.established, 'session established after first run');
  assert.equal(record.runs, 1);
  assert.equal(fake.calls[before].sessionAgentId, null, 'first run creates');

  const r2 = await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(r2.ok, true, r2.error ?? '');
  assert.equal(fake.calls[before + 1].sessionAgentId, record.sessionId, 'same agent resumed');
  assert.equal(emp.cliSessions?.normal?.runs, 2);
});

test('each employee has their own agent; a handoff target never inherits one', async () => {
  const a = employee();
  const b = employee();
  await runAdapter(config, claudeBrain, a, task({ employeeId: a.id }), ws);
  await runAdapter(config, claudeBrain, b, task({ employeeId: b.id }), ws);
  assert.ok(a.cliSessions?.normal?.sessionId);
  assert.ok(b.cliSessions?.normal?.sessionId);
  assert.notEqual(a.cliSessions!.normal!.sessionId, b.cliSessions!.normal!.sessionId);
});

test('reset: next task starts a fresh agent id', async () => {
  const emp = employee();
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  const oldId = emp.cliSessions!.normal!.sessionId;
  assert.equal(clearEmployeeSessions(emp), true);
  const before = fake.calls.length;
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(fake.calls[before].sessionAgentId, null);
  assert.notEqual(emp.cliSessions!.normal!.sessionId, oldId);
});

test('brain switch invalidates the session (explicit and via binding)', async () => {
  const emp = employee();
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  moveEmployeeToBrain(emp, 'agy-brain');
  assert.equal(emp.cliSessions, undefined, 'brain switch clears sessions');

  const emp2 = employee();
  await runAdapter(config, claudeBrain, emp2, task({ employeeId: emp2.id }), ws);
  const binding = {
    brainId: 'claude-brain',
    adapter: 'claude-code' as const,
    modelName: 'opus',
    departmentId: 'dept-1',
    cwd: ws,
  };
  assert.ok(matchingSession(emp2, 'normal', binding));
  assert.equal(matchingSession(emp2, 'normal', { ...binding, brainId: 'other' }), undefined);
  assert.equal(matchingSession(emp2, 'normal', { ...binding, departmentId: 'dept-2' }), undefined);
  assert.equal(matchingSession(emp2, 'normal', { ...binding, cwd: join(dir, 'elsewhere') }), undefined);
  assert.equal(matchingSession(emp2, 'normal', { ...binding, modelName: 'sonnet' }), undefined);
});

test('confidential work uses its own agent; department move clears both', async () => {
  const emp = employee();
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  const normalId = emp.cliSessions!.normal!.sessionId;
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id, confidential: true }), ws);
  const confidentialId = emp.cliSessions!.confidential!.sessionId;
  assert.ok(confidentialId);
  assert.notEqual(confidentialId, normalId, 'confidential agent is separate');
  const confidentialCall = fake.calls[fake.calls.length - 1];
  assert.equal(confidentialCall.confidential, true);
  // Ordinary work still resumes the ordinary agent afterwards.
  const before = fake.calls.length;
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(fake.calls[before].sessionAgentId, normalId);

  const state = {
    departments: [
      {
        id: 'dept-1',
        name: 'Eng',
        floor: 1,
        color: '#000',
        description: '',
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
      {
        id: 'dept-2',
        name: 'Secret',
        floor: 2,
        color: '#000',
        description: '',
        confidentialOnlyInternal: true,
        allowedAdapters: [],
      },
    ],
    employees: [emp],
    models: [claudeBrain],
    tasks: [],
    routines: [],
    approvals: [],
    audit: [],
  } as unknown as OfficeState;
  moveEmployeeToDepartment(state, emp, 'dept-2', () => undefined);
  assert.equal(emp.cliSessions, undefined, 'sessions never cross departments');
});

test('draft runs never touch the session agent', async () => {
  const emp = employee();
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  const runsBefore = emp.cliSessions!.normal!.runs;
  const before = fake.calls.length;
  const draft = await runAdapter(
    config,
    claudeBrain,
    emp,
    task({ employeeId: emp.id, outward: true, phase: 'draft' }),
    ws,
  );
  assert.equal(draft.ok, true, draft.error ?? '');
  assert.equal(fake.calls[before].phase, 'draft');
  assert.equal(fake.calls[before].sessionEligible, false);
  assert.equal(emp.cliSessions!.normal!.runs, runsBefore, 'draft did not advance the session');
});

test('antigravity gets a session agent too (Paseo owns the conversation)', async () => {
  const emp = employee({ defaultModelId: 'agy-brain' });
  const r = await runAdapter(config, agyBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(r.ok, true, r.error ?? '');
  assert.ok(emp.cliSessions?.normal?.established);
  assert.equal(employeeSessionState(emp, [agyBrain]).status, 'active');
});

test('session ids never reach the browser push or config export', async () => {
  const emp = employee();
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  const sessionId = emp.cliSessions!.normal!.sessionId;
  const state = {
    departments: [],
    employees: [emp],
    models: [claudeBrain],
    tasks: [],
    routines: [],
    approvals: [],
    audit: [],
  } as unknown as OfficeState;
  const pushed = publicState(state);
  assert.equal(JSON.stringify(pushed).includes(sessionId), false, 'id stripped from push');
  assert.equal(pushed.employees[0].sessionState?.status, 'active');
  assert.equal(pushed.employees[0].sessionState?.runs, 1);
  assert.equal(JSON.stringify(buildConfigExport(state)).includes(sessionId), false, 'id not exported');
  assert.equal(emp.cliSessions!.normal!.sessionId, sessionId);
});

test('reset endpoint: master resets, unknown employee 404s', async () => {
  const server = await startTestServer();
  try {
    const stateRes = await server.api('/api/state');
    const state = (await stateRes.json()) as OfficeState;
    const emp = state.employees[0];
    assert.ok(emp.sessionState, 'card summary present in state push');
    assert.equal('cliSessions' in emp, false, 'no session record in push');
    const reset = await server.api(`/api/employees/${emp.id}/session/reset`, { method: 'POST' });
    assert.equal(reset.status, 200);
    const body = (await reset.json()) as Employee;
    assert.ok(body.sessionState);
    assert.equal('cliSessions' in body, false);
    const missing = await server.api('/api/employees/nope/session/reset', { method: 'POST' });
    assert.equal(missing.status, 404);
  } finally {
    server.close();
  }
});
