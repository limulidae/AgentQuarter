import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeLoadedState, Store } from '../server/store.js';
import {
  applyPlan,
  companyFingerprint,
  simulatePlan,
  storePlan,
  undoLastPlan,
  type ArchitectPlan,
} from '../server/architect.js';

/**
 * Round 28 (can-it-be-better): architect undo could swap the brain /
 * department / workspace under a task already queued or waiting for
 * approval (the approval card would name one brain, execution would
 * run on the restored one), and a routine's budget skip reason was
 * washed to null on restart by the load normalizer's whitelist.
 */

function freshStore(): { store: Store; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r28-'));
  return { store: new Store(join(dir, 'data')), dir };
}

function planFor(store: Store, ops: unknown[]): ArchitectPlan {
  const simulated = simulatePlan(store.state, ops);
  assert.ok(!('error' in simulated), 'error' in simulated ? simulated.error : '');
  const plan: ArchitectPlan = {
    id: `plan-r28-${Math.random()}`,
    request: 'test request',
    brainId: 'claude-sonnet',
    brainName: 'Claude Sonnet',
    ops: simulated.ops,
    preview: simulated.result.preview,
    fingerprint: companyFingerprint(store.state),
    createdAt: new Date().toISOString(),
  };
  storePlan(plan);
  return plan;
}

test('r28: undo refuses to reroute an employee with work in progress, then works once it finishes', () => {
  const { store, dir } = freshStore();
  const employee = store.state.employees[0];
  const otherBrain = store.state.models.find((m) => m.id !== employee.defaultModelId);
  assert.ok(otherBrain, 'seed has a second brain to switch to');
  const plan = planFor(store, [{ op: 'update_employee', id: employee.id, brainId: otherBrain.id }]);
  const applied = applyPlan(
    store,
    join(dir, 'data'),
    plan,
    undefined,
    () => 'backup.json',
    () => [],
  );
  assert.ok('ok' in applied && applied.ok);
  assert.equal(store.state.employees.find((e) => e.id === employee.id)?.defaultModelId, otherBrain.id);

  // Work dispatched after the plan, waiting on the boss's approval.
  const task = {
    id: 'task-r28',
    title: 'Post the release note',
    employeeId: employee.id,
    departmentId: employee.departmentId,
    status: 'awaiting_approval',
    prompt: 'x',
    thread: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as never;
  store.state.tasks.push(task);

  const refused = undoLastPlan(store, join(dir, 'data'), () => 'backup2.json');
  assert.ok('error' in refused);
  assert.match(refused.error, /Post the release note/);
  // Nothing was restored under the pending draft.
  assert.equal(store.state.employees.find((e) => e.id === employee.id)?.defaultModelId, otherBrain.id);

  (task as { status: string }).status = 'done';
  const undone = undoLastPlan(store, join(dir, 'data'), () => 'backup3.json');
  assert.ok('ok' in undone && undone.ok);
  assert.notEqual(store.state.employees.find((e) => e.id === employee.id)?.defaultModelId, otherBrain.id);
});

test('r28: undo still allowed when the plan only renamed someone with work in progress', () => {
  const { store, dir } = freshStore();
  const employee = store.state.employees[0];
  const plan = planFor(store, [{ op: 'update_employee', id: employee.id, title: 'New title' }]);
  const applied = applyPlan(
    store,
    join(dir, 'data'),
    plan,
    undefined,
    () => 'backup.json',
    () => [],
  );
  assert.ok('ok' in applied && applied.ok);
  store.state.tasks.push({
    id: 'task-r28b',
    title: 'Ordinary work',
    employeeId: employee.id,
    departmentId: employee.departmentId,
    status: 'running',
    prompt: 'x',
    thread: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as never);
  const undone = undoLastPlan(store, join(dir, 'data'), () => 'backup2.json');
  assert.ok('ok' in undone && undone.ok);
});

test('r28: routine budget skip reason and message survive a restart normalize', () => {
  const { store } = freshStore();
  const routine = store.state.routines[0];
  assert.ok(routine, 'seed has a routine');
  routine.lastSkipReason = 'budget';
  routine.lastSkipError = 'x'.repeat(1200);
  normalizeLoadedState(store.state);
  assert.equal(routine.lastSkipReason, 'budget');
  assert.equal(routine.lastSkipError?.length, 1200);
});
