import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
process.env.AQ_MOCK_DELAY_MS = '5';
import type { AppConfig } from '../server/config.js';
import { createTask, decideApproval, passTask } from '../server/dispatch.js';
import { Store } from '../server/store.js';
import type { Task } from '../shared/types.js';
import { installFakeExecutor } from './fake-executor.js';

/** Work from an office that somebody else made: nothing leaves before the owner's yes. */

const CASTLE = { id: 'office-1', name: 'Castle', ref: 'r1' };

function company(): { store: Store; config: AppConfig } {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-draft-first-'));
  const config: AppConfig = {
    port: 0,
    token: '',
    dataDir,
    workspaces: [join(dataDir, 'workspaces')],
    adapters: {},
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
  };
  return { store: new Store(dataDir), config };
}

async function reach(task: Task, status: Task['status']): Promise<void> {
  const end = Date.now() + 5000;
  while (task.status !== status) {
    if (Date.now() > end) throw new Error(`stuck in ${task.status}: ${task.error}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('an AI with tools only drafts until the owner approves', async () => {
  const fake = installFakeExecutor((input) =>
    input.phase === 'draft'
      ? 'Dear client, ...'
      : 'Sent.\nAQ_RESULT: {"performed": true, "evidence": "message id 7"}',
  );
  try {
    const { store, config } = company();
    const input = { title: 'Mail the client', prompt: 'Mail the client', employeeId: 'news-3' };
    // The owner's own work goes on as before.
    assert.equal(createTask(store, config, input).outward, false);

    const task = createTask(store, config, { ...input, outward: false, givenByOffice: CASTLE });
    assert.equal(task.outward, true, 'also when the office says it is harmless');
    await reach(task, 'awaiting_approval');
    const runs = () => fake.calls.filter((call) => call.taskId === task.id).map((call) => call.phase);
    assert.deepEqual(runs(), ['draft']);
    decideApproval(store, config, task.id, true);
    await reach(task, 'done');
    assert.deepEqual(runs(), ['draft', 'execute']);
  } finally {
    fake.restore();
  }
});

test('an employee who can only talk answers at once, and drafts once the AI gets tools', async () => {
  const fake = installFakeExecutor(() => 'A draft.');
  try {
    const { store, config } = company();
    const employee = store.state.employees.find((e) => e.id === 'news-3')!;
    const tools = employee.defaultModelId;
    const mock = store.state.models.find((m) => m.adapter === 'mock')!;
    employee.defaultModelId = mock.id;
    employee.fallbackModelIds = [];
    const input = { title: 'Hello', prompt: 'Hello', employeeId: employee.id, givenByOffice: CASTLE };
    assert.equal(createTask(store, config, input).outward, false);

    // It waits in line while the owner gives this employee an AI with tools.
    const waiting = createTask(store, config, input);
    assert.equal(waiting.status, 'queued');
    employee.defaultModelId = tools;
    await reach(waiting, 'awaiting_approval');
    assert.deepEqual(
      fake.calls.filter((call) => call.taskId === waiting.id).map((call) => call.phase),
      ['draft'],
    );
  } finally {
    fake.restore();
  }
});

test('passing the work on keeps it a draft first, and leaves the order name behind', async () => {
  const fake = installFakeExecutor(() => 'A draft.');
  try {
    const { store, config } = company();
    const task = createTask(store, config, {
      title: 'Plan',
      prompt: 'Plan',
      employeeId: 'news-3',
      givenByOffice: CASTLE,
    });
    await reach(task, 'awaiting_approval');
    const next = store.state.employees.find((e) => e.departmentId === 'news' && e.id !== 'news-3')!;
    passTask(store, config, task.id, next.id, 'Please');
    const child = store.state.tasks.find((t) => t.chainId === task.chainId && t.id !== task.id)!;
    assert.equal(child.outward, true);
    assert.deepEqual(child.givenByOffice, { id: 'office-1', name: 'Castle' });
  } finally {
    fake.restore();
  }
});
