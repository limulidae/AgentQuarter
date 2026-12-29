import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { SERVICES } from '../shared/services.js';
import { aiAvailable, notAvailable, whyUnavailable } from '../shared/anyowl.js';
import type { AdapterKind, Task } from '../shared/types.js';
import { employeeSessionState } from '../shared/session.js';
import type { AppConfig } from '../server/config.js';
import { createTask, decideApproval } from '../server/dispatch.js';
import { stopOldExecutor } from '../server/oldExecutor.js';
import { resolveCandidates } from '../server/routing.js';
import { seedState } from '../server/seed.js';
import { connectService, serviceStatuses } from '../server/services.js';
import { Store } from '../server/store.js';
import { installFakeExecutor } from './fake-executor.js';

/**
 * Version 0.4 ran three signed-in AIs that AnyOwl has no way for. An
 * employee who has one of those keeps everything, takes no task, and
 * says so. No other AI ever takes over by itself.
 */

const CLOSED = ['antigravity', 'gemini', 'muse-code'] as AdapterKind[];

function makeWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'aq-unavailable-'));
  const store = new Store(dir);
  store.state = seedState('en');
  const config = {
    port: 0,
    token: 't',
    dataDir: dir,
    configPath: join(dir, 'config.local.json'),
    workspaces: [join(dir, 'workspaces')],
    adapters: {},
    draftUseEmployeeWorkspace: true,
    allowedHosts: [],
    allowedOrigins: [],
  } as unknown as AppConfig;
  const employee = store.state.employees.find((e) => e.id === 'news-1')!;
  employee.defaultModelId = 'antigravity';
  employee.allowedModelIds = store.state.models.map((m) => m.id);
  employee.fallbackModelIds = ['claude-sonnet', 'mock'];
  return { dir, store, config, employee };
}

async function settled(task: Task): Promise<void> {
  for (let i = 0; i < 100 && ['queued', 'running'].includes(task.status); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('each of them is known and none is available', () => {
  for (const adapter of CLOSED) assert.equal(aiAvailable(adapter), false, adapter);
  for (const adapter of [
    'mock',
    'openai-compatible',
    'claude-code',
    'codex',
    'copilot',
    'cursor',
    'grok',
    'opencode',
  ] as const) {
    assert.equal(aiAvailable(adapter), true, adapter);
  }
  // Nobody in a new company begins with an AI that cannot work.
  const seed = seedState('en');
  for (const e of seed.employees) {
    assert.ok(aiAvailable(seed.models.find((m) => m.id === e.defaultModelId)!.adapter), e.id);
  }
});

test('a task stops with a plain note, and no fallback takes it over', async () => {
  const { store, config, employee } = makeWorld();
  const fake = installFakeExecutor(() => 'somebody else did it');
  try {
    const before = structuredClone({ ...employee, status: null, currentTaskId: null });
    const task = createTask(store, config, { title: 'News', prompt: 'Collect', employeeId: employee.id });
    await settled(task);
    assert.equal(task.status, 'failed');
    assert.match(task.error!, /^Antigravity.* is not available in Agent Quarter/);
    assert.match(task.error!, /No other AI was used instead/);
    assert.match(task.error!, /choose another AI for Cole/);
    assert.equal(task.modelUsedId, null);
    assert.equal(fake.calls.length, 0);
    assert.deepEqual({ ...employee, status: null, currentTaskId: null }, before, 'nothing of theirs changed');
    assert.equal(store.state.budget?.employees[employee.id] ?? 0, 0, 'and it counts as no work');

    // Chosen by hand for one task, another AI does it.
    const other = createTask(store, config, {
      title: 'News',
      prompt: 'Collect',
      employeeId: employee.id,
      modelOverrideId: 'claude-sonnet',
    });
    await settled(other);
    assert.equal(other.status, 'done');
    assert.equal(fake.calls.length, 1);
  } finally {
    fake.restore();
  }
});

test('confidential work stays where it was meant to go', () => {
  const { store, employee } = makeWorld();
  const department = store.state.departments.find((d) => d.id === employee.departmentId)!;
  const own = store.state.models.find((m) => m.id === 'internal-opencode')!;
  own.adapter = 'muse-code';
  own.model = 'company/own';
  const api = store.state.models.find((m) => m.id === 'internal-openai')!;
  api.model = 'own';
  api.endpoint = 'http://127.0.0.1:9/v1';
  employee.defaultModelId = own.id;
  employee.fallbackModelIds = [api.id];
  const task = { confidential: true, modelOverrideId: null };
  const said = resolveCandidates(employee, department, task, store.state.models);
  assert.deepEqual(said.candidates, []);
  assert.match(said.error!, /not available in Agent Quarter/);
  // As a second choice it is only left out.
  employee.defaultModelId = api.id;
  employee.fallbackModelIds = [own.id];
  assert.deepEqual(
    resolveCandidates(employee, department, task, store.state.models).candidates.map((m) => m.id),
    [api.id],
  );
});

test('an approved draft from before the update waits; nothing is sent', async () => {
  const { store, config, employee } = makeWorld();
  const fake = installFakeExecutor(() => 'sent\nAQ_RESULT: {"performed":true,"evidence":"x"}');
  try {
    const task = createTask(store, config, {
      title: 'Mail',
      prompt: 'Write it',
      employeeId: employee.id,
      outward: true,
      modelOverrideId: 'claude-sonnet',
    });
    await settled(task);
    assert.equal(task.status, 'awaiting_approval');
    // It was written by an AI of 0.4.
    task.modelOverrideId = null;
    const calls = fake.calls.length;
    decideApproval(store, config, task.id, true);
    await settled(task);
    assert.equal(task.status, 'awaiting_approval');
    assert.match(task.error!, /Nothing was sent/);
    assert.match(task.error!, /not available in Agent Quarter/);
    assert.ok(task.draft);
    assert.equal(fake.calls.length, calls);
  } finally {
    fake.restore();
  }
});

test('its card stays, says why, and starts no program', async () => {
  const { dir, store, config } = makeWorld();
  const ran = join(dir, 'ran');
  const program = join(dir, 'agy');
  writeFileSync(program, `#!/bin/sh\necho x > ${ran}\n`, { mode: 0o755 });
  config.adapters = { antigravity: { command: program, args: [], timeoutMs: 1000 } };
  config.services = {
    antigravity: { connectedAt: '2026-12-01T00:00:00Z', verifiedAt: '2026-12-02T00:00:00Z' },
  };
  const report = await serviceStatuses(config, store.state);
  const of = (id: string) => report.services.find((s) => s.id === id)!;
  assert.equal(of('antigravity').status, 'unavailable');
  assert.equal(of('antigravity').joined, true);
  assert.equal(of('gemini-cli').status, 'unavailable');
  assert.equal(of('gemini-cli').joined, false);
  assert.equal(report.joinedCount, 0);
  assert.equal(existsSync(ran), false);
  const saved = structuredClone(config.services);
  for (const def of SERVICES.filter((d) => !aiAvailable(d.adapter))) {
    await assert.rejects(connectService(store, config, { id: def.id }), /not available in Agent Quarter/);
  }
  assert.deepEqual(config.services, saved);
});

test('each says why in both languages, and none promises that it comes', () => {
  for (const adapter of CLOSED) {
    assert.match(whyUnavailable(adapter), /(Google|Meta).*key\.$/s, adapter);
    assert.match(whyUnavailable(adapter, true), /(Google|Meta).*金鑰。$/s, adapter);
    assert.doesNotMatch(notAvailable(adapter, 'It'), /yet|soon|for now/, adapter);
  }
});

test('a conversation of version 0.4 counts as none: the next task begins a new one', () => {
  const { store, employee } = makeWorld();
  employee.defaultModelId = 'claude-sonnet';
  const record = {
    adapter: 'claude-code' as const,
    brainId: 'claude-sonnet',
    modelName: 'sonnet',
    departmentId: employee.departmentId,
    cwd: '/x',
    established: true,
    runs: 4,
    updatedAt: '',
  };
  employee.cliSessions = { normal: { ...record, sessionId: 'agent-7f3a' } };
  assert.equal(employeeSessionState(employee, store.state.models).status, 'none');
  employee.cliSessions = { normal: { ...record, sessionId: 'c_7f3a' } };
  assert.equal(employeeSessionState(employee, store.state.models).status, 'active');
});

test('the background program that 0.4 left running is ended, and nothing else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-old-'));
  mkdirSync(join(dir, 'paseo'));
  writeFileSync(join(dir, 'paseo', 'paseo.db'), 'old conversations');
  writeFileSync(join(dir, 'paseo-password'), 'secret');
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const answer = `require('http').createServer((q, r) => r.end(JSON.stringify({ status: 'ok' })))
    .listen(0, '127.0.0.1', function () { console.log(this.address().port) })`;
  const old = spawn(process.execPath, ['-e', answer], { stdio: ['ignore', 'pipe', 'ignore'] });
  const port = Number(String(await new Promise((done) => old.stdout.once('data', done))));
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  // A number that now belongs to another program: the address answers as something else.
  const page = createServer((_q, r) => r.end('<html>'));
  await new Promise<void>((done) => page.listen(0, '127.0.0.1', done));
  const write = (pid: number, at: number) =>
    writeFileSync(join(dir, 'paseo', 'paseo.pid'), JSON.stringify({ pid, listen: `127.0.0.1:${at}` }));
  try {
    write(other.pid!, (page.address() as AddressInfo).port);
    assert.equal(await stopOldExecutor(dir), false);
    assert.ok(alive(other.pid!));
    write(old.pid!, port);
    assert.equal(await stopOldExecutor(dir), true);
    assert.equal(existsSync(join(dir, 'paseo-password')), false);
    assert.equal(readFileSync(join(dir, 'paseo', 'paseo.db'), 'utf8'), 'old conversations');
    assert.equal(await stopOldExecutor(join(dir, 'no-such')), false);
  } finally {
    old.kill('SIGKILL');
    other.kill('SIGKILL');
    page.close();
  }
});
