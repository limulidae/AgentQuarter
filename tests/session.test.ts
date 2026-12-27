import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { runAdapter } from '../server/adapters.js';
import type { AppConfig } from '../server/config.js';
import { moveEmployeeToDepartment } from '../server/org.js';
import { publicState } from '../server/publicState.js';
import { localQuarterd } from '../server/quarterdManager.js';
import { moveEmployeeToBrain } from '../server/routing.js';
import { buildConfigExport } from '../server/setup.js';
import {
  clearEmployeeSessions,
  employeeSessionState,
  matchingSession,
  sessionSupported,
} from '../shared/session.js';
import type { Employee, ModelConfig, OfficeState, Task } from '../shared/types.js';
import { startTestServer } from './server-harness.js';

/**
 * Per-employee CLI session continuity, end to end through quarterd
 * with fake CLIs named like the real ones (claude / cursor-agent /
 * agy) that log their argv. Flags asserted here are the ones verified
 * from each real CLI's --help (shared/session.ts); no real CLI runs.
 */

const dir = mkdtempSync(join(tmpdir(), 'aq-session-'));
const logFile = join(dir, 'argv.log');
const ws = join(dir, 'ws');
mkdirSync(ws, { recursive: true });

function fakeCli(name: string, body: string[]): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      'const args = process.argv.slice(2);',
      `fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cli: ${JSON.stringify(name)}, args }) + '\\n');`,
      ...body,
    ].join('\n'),
  );
  chmodSync(path, 0o755);
  return path;
}

const claudePath = fakeCli('claude', ["console.log('claude done');"]);
const cursorPath = fakeCli('cursor-agent', [
  "if (args[0] === 'create-chat') {",
  "  if (process.env.FAKE_CURSOR_FAIL_CREATE === '1') { console.error('no chats today'); process.exit(1); }",
  "  const prior = fs.readFileSync(process.env.FAKE_LOG, 'utf8').split('\\n').filter((l) => l.includes('create-chat')).length;",
  '  console.log(`chat-${prior}`);',
  '  process.exit(0);',
  '}',
  "console.log('cursor done');",
]);
const agyPath = fakeCli('agy', ["console.log('agy done');"]);

function makeConfig(extraEnv: Record<string, string> = {}): AppConfig {
  const template = (command: string) => ({
    command,
    args: ['-p', '{prompt}', '--model', '{model}'],
    timeoutMs: 30_000,
    env: { FAKE_LOG: logFile, ...extraEnv },
  });
  return {
    port: 0,
    token: '',
    dataDir: join(dir, 'data'),
    configPath: join(dir, 'config.local.json'),
    workspaces: [ws],
    adapters: {
      'claude-code': template(claudePath),
      cursor: template(cursorPath),
      antigravity: template(agyPath),
    },
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: true,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
    services: {},
    quarterdRegistration: null,
  } as unknown as AppConfig;
}
writeFileSync(join(dir, 'config.local.json'), '{}');
const config = makeConfig();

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
const cursorBrain: ModelConfig = {
  id: 'cursor-brain',
  name: 'Cursor',
  adapter: 'cursor',
  model: '',
  internal: false,
};
const agyBrain: ModelConfig = {
  id: 'agy-brain',
  name: 'Antigravity',
  adapter: 'antigravity',
  model: '',
  internal: false,
};

function argvLog(): { cli: string; args: string[] }[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { cli: string; args: string[] });
}
const flagValue = (args: string[], flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

after(async () => {
  await localQuarterd.shutdown().catch(() => undefined);
});

test('session support table matches verified --help evidence', () => {
  assert.equal(sessionSupported('claude-code'), true);
  assert.equal(sessionSupported('cursor'), true);
  // agy can resume by ID but print mode gives no verified way to
  // learn a new ID; gemini/opencode were not installed to verify.
  for (const kind of [
    'antigravity',
    'gemini',
    'opencode',
    'mock',
    'openai-compatible',
    'remote-host',
  ] as const) {
    assert.equal(sessionSupported(kind), false, kind);
  }
});

test('claude: first task creates the employee session, later tasks resume it', async () => {
  const emp = employee();
  const before = argvLog().length;
  const r1 = await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(r1.ok, true, r1.error ?? '');
  const record = emp.cliSessions?.normal;
  assert.ok(record?.established, 'session established after first run');
  assert.equal(record.runs, 1);
  const first = argvLog()[before];
  assert.equal(flagValue(first.args, '--session-id'), record.sessionId);
  assert.equal(flagValue(first.args, '--resume'), undefined);

  const r2 = await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(r2.ok, true, r2.error ?? '');
  const second = argvLog()[before + 1];
  assert.equal(flagValue(second.args, '--resume'), record.sessionId, 'same session resumed');
  assert.equal(flagValue(second.args, '--session-id'), undefined);
  assert.equal(emp.cliSessions?.normal?.runs, 2);
});

test('each employee has their own session; a handoff target never inherits one', async () => {
  const a = employee();
  const b = employee();
  await runAdapter(config, claudeBrain, a, task({ employeeId: a.id }), ws);
  await runAdapter(config, claudeBrain, b, task({ employeeId: b.id }), ws);
  assert.ok(a.cliSessions?.normal?.sessionId);
  assert.ok(b.cliSessions?.normal?.sessionId);
  assert.notEqual(a.cliSessions!.normal!.sessionId, b.cliSessions!.normal!.sessionId);
});

test('reset: next task starts a fresh session id', async () => {
  const emp = employee();
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  const oldId = emp.cliSessions!.normal!.sessionId;
  assert.equal(clearEmployeeSessions(emp), true);
  const before = argvLog().length;
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  const args = argvLog()[before].args;
  assert.ok(flagValue(args, '--session-id'));
  assert.notEqual(flagValue(args, '--session-id'), oldId);
  assert.equal(flagValue(args, '--resume'), undefined);
});

test('brain switch invalidates the session (explicit and via binding)', async () => {
  const emp = employee();
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  moveEmployeeToBrain(emp, 'cursor-brain');
  assert.equal(emp.cliSessions, undefined, 'brain switch clears sessions');

  // Binding backstop: a record minted for another brain/department/
  // workspace is never resumed, whatever path changed the fields.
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

test('confidential work uses its own session; department move clears both', async () => {
  const emp = employee();
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  const normalId = emp.cliSessions!.normal!.sessionId;
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id, confidential: true }), ws);
  const confidentialId = emp.cliSessions!.confidential!.sessionId;
  assert.ok(confidentialId);
  assert.notEqual(confidentialId, normalId, 'confidential session is separate');
  // Ordinary work still resumes the ordinary session afterwards.
  const before = argvLog().length;
  await runAdapter(config, claudeBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(flagValue(argvLog()[before].args, '--resume'), normalId);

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

test('cursor: create-chat once, then --resume the same chat', async () => {
  const emp = employee({ defaultModelId: 'cursor-brain' });
  const before = argvLog().length;
  const r1 = await runAdapter(config, cursorBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(r1.ok, true, r1.error ?? '');
  const chatId = emp.cliSessions!.normal!.sessionId;
  assert.match(chatId, /^chat-\d+$/);
  const runs = argvLog().slice(before);
  assert.equal(runs.filter((r) => r.args[0] === 'create-chat').length, 1);
  assert.equal(flagValue(runs[1].args, '--resume'), chatId);

  const r2 = await runAdapter(config, cursorBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(r2.ok, true, r2.error ?? '');
  const later = argvLog().slice(before + 2);
  assert.equal(later.filter((r) => r.args[0] === 'create-chat').length, 0, 'no second chat created');
  assert.equal(flagValue(later[0].args, '--resume'), chatId);
});

test('unsupported fallback: antigravity runs one-shot, labeled, no record', async () => {
  const emp = employee({ defaultModelId: 'agy-brain' });
  const before = argvLog().length;
  const r = await runAdapter(config, agyBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(r.ok, true, r.error ?? '');
  const args = argvLog()[before].args;
  for (const flag of ['--resume', '--session-id', '--conversation', '--continue']) {
    assert.equal(args.includes(flag), false, `no ${flag} guessed for agy`);
  }
  assert.equal(emp.cliSessions, undefined);
  assert.equal(employeeSessionState(emp, [agyBrain]).status, 'unsupported');
});

test('unsupported fallback: cursor create-chat failure runs one-shot and is labeled', async () => {
  const emp = employee({ defaultModelId: 'cursor-brain' });
  const failing = makeConfig({ FAKE_CURSOR_FAIL_CREATE: '1' });
  const before = argvLog().length;
  const r = await runAdapter(failing, cursorBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(r.ok, true, 'task still runs one-shot');
  assert.equal(emp.cliSessions?.normal?.unsupported, true);
  assert.equal(employeeSessionState(emp, [cursorBrain]).status, 'unsupported');
  const runs = argvLog().slice(before);
  assert.equal(flagValue(runs[runs.length - 1].args, '--resume'), undefined, 'one-shot, no resume flag');

  // The marker stops create-chat being retried on every task.
  const before2 = argvLog().length;
  await runAdapter(failing, cursorBrain, emp, task({ employeeId: emp.id }), ws);
  assert.equal(
    argvLog()
      .slice(before2)
      .filter((x) => x.args[0] === 'create-chat').length,
    0,
    'unsupported marker respected until reset',
  );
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
  // The saved record itself is untouched by the push.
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
