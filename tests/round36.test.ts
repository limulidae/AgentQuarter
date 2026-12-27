import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { createTask, passTask } from '../server/dispatch.js';
import { Store } from '../server/store.js';
import { DEFAULT_VERIFICATION_POLICY } from '../shared/verification.js';
import type { AppConfig } from '../server/config.js';

function makeStore(): { store: Store; config: AppConfig } {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-round36-'));
  const store = new Store(dataDir);
  const config: AppConfig = {
    port: 0,
    token: 'test-token',
    dataDir,
    workspaces: [join(dataDir, 'workspaces')],
    adapters: {},
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
  };
  for (const id of ['eng-2', 'rev-lead', 'rev-1']) {
    const employee = store.state.employees.find((e) => e.id === id)!;
    employee.defaultModelId = 'mock';
    employee.allowedModelIds = ['mock'];
    employee.fallbackModelIds = [];
  }
  return { store, config };
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('pass to a limited brain whose named reviewer is the receiver refuses before closing', async () => {
  const { store, config } = makeStore();
  store.state.models.push({
    id: 'limited-brain',
    name: 'Limited brain',
    adapter: 'mock',
    model: 'limited',
    internal: true,
    capabilityTier: 'limited',
  });
  const chad = store.state.employees.find((e) => e.id === 'rev-1')!;
  chad.defaultModelId = 'limited-brain';
  chad.allowedModelIds = ['limited-brain'];
  const policy = structuredClone(DEFAULT_VERIFICATION_POLICY);
  policy.tiers.routine.reviewerMode = 'employee';
  policy.tiers.routine.reviewerEmployeeId = 'rev-1';
  store.state.verificationPolicy = policy;

  process.env.AQ_MOCK_DELAY_MS = '400';
  try {
    const busy = createTask(store, config, { title: 'busy', prompt: 'busy', employeeId: 'eng-2' });
    const queued = createTask(store, config, {
      title: 'routine work',
      prompt: 'do it',
      employeeId: 'eng-2',
    });
    assert.equal(queued.status, 'queued');
    assert.equal(queued.verification?.reviewerRequired, false);
    const taskCount = store.state.tasks.length;
    assert.throws(
      () => passTask(store, config, queued.id, 'rev-1', 'take it'),
      /nobody verifies their own work/,
    );
    // Nothing stranded: original still queued, no child, no false audit.
    assert.equal(queued.status, 'queued');
    assert.equal(store.state.tasks.length, taskCount);
    assert.ok(!store.state.audit.some((a) => a.action === 'task.passed_by_boss'));
    await waitFor(() => busy.status === 'done' && queued.status === 'done', 'tasks finish');
  } finally {
    process.env.AQ_MOCK_DELAY_MS = '5';
  }
});

test('manual pass keeps the remaining boss flow and the verification floor', async () => {
  const { store, config } = makeStore();
  const task = createTask(store, config, {
    title: 'important work',
    prompt: 'do it well',
    employeeId: 'eng-2',
    tier: 'important',
    flowEmployeeIds: ['rev-lead'],
  });
  assert.equal(task.verification?.reviewerRequired, true);
  task.status = 'queued';
  task.verification!.attempts = 2;
  task.verification!.reviewAttempts = 1;
  // Policy relaxed after dispatch: passing must not weaken the snapshot.
  const policy = structuredClone(DEFAULT_VERIFICATION_POLICY);
  policy.enabled = false;
  store.state.verificationPolicy = policy;
  const child = passTask(store, config, task.id, 'rev-1', 'your turn');
  assert.deepEqual(child.flowEmployeeIds, ['rev-lead'], 'remaining flow travels with the work');
  assert.equal(child.verification?.reviewerRequired, true, 'floor survives relaxed policy');
  assert.equal(child.verification?.evidenceRequired, true);
  assert.equal(child.verification?.attempts, 2, 'rework attempts carry across the pass');
  assert.equal(child.verification?.reviewAttempts, 1);
});

test('executeAttempted warning travels to the receiving step', async () => {
  const { store, config } = makeStore();
  const task = createTask(store, config, {
    title: 'Mail the team',
    prompt: 'Mail the team.',
    employeeId: 'eng-2',
    outward: true,
  });
  await waitFor(() => task.status === 'awaiting_approval', 'draft waits');
  task.executeAttempted = true;
  const child = passTask(store, config, task.id, 'rev-1', 'please handle');
  assert.match(child.handoffNote ?? '', /may already have performed the outward action/);
  assert.ok(
    child.thread!.some((m) => m.message.includes('may already have performed')),
    'thread carries the warning for the approver',
  );
});

test('passing drafted work does not refund its budget run', async () => {
  const { store, config } = makeStore();
  const task = createTask(store, config, {
    title: 'Mail the team',
    prompt: 'Mail the team.',
    employeeId: 'eng-2',
    outward: true,
  });
  await waitFor(() => task.status === 'awaiting_approval', 'draft waits');
  const before = store.state.budget?.employees['eng-2'] ?? 0;
  assert.ok(before >= 1, 'draft run counted');
  passTask(store, config, task.id, 'rev-1', 'take over');
  assert.equal(store.state.budget?.employees['eng-2'] ?? 0, before, 'a run that happened stays counted');
  assert.match(task.error ?? '', /after .* drafted it/);
});

test('routine form and devices drawer traps stay fixed (source)', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /routine\?\.enabled \?\? true/, 'new routine starts On');
  assert.match(app, /scheduleMinuteRange/, 'minute error names the minute');
  assert.match(app, /weekdays\.length === 1\) return/, 'last weekly day cannot be unpicked');
  assert.match(app, /routineOffPreview/, 'Off state announced in preview');
  const gate = readFileSync(new URL('../src/Gate.tsx', import.meta.url), 'utf8');
  assert.match(
    gate,
    /setInterval\(\(\) => \{\s*\n\s*if \(document\.hidden\) return;/,
    'drawer refreshes live',
  );
  assert.match(gate, /e\.key === 'Escape'/, 'Esc closes the drawer');
  assert.match(gate, /e\.target === e\.currentTarget/, 'backdrop closes the drawer');
  assert.match(gate, /host\.allowOutward/, 'outward permission visible per host');
  const architect = readFileSync(new URL('../src/Architect.tsx', import.meta.url), 'utf8');
  assert.match(architect, /t\.archUndo\(brains\.undo\.request/, 'undo button names the change');
});
