import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Notifications } from '../server/notifications.js';
import { HISTORY_THREAD_PREVIEW, previewTask } from '../server/publicState.js';
import { Store } from '../server/store.js';
import type { OfficeState, Task } from '../shared/types.js';

/**
 * Round 34 (can-it-be-better, GUI + performance): every save hashed
 * the full draft/result/error of every finished task for notification
 * dedupe, audit search/export re-parsed the whole archive per
 * request, and the state broadcast carried the verification snapshot
 * (a duplicate of the result the browser never reads) plus 6x1500
 * chars of chain thread per finished task.
 */

function task(partial: Partial<Task>): Task {
  return {
    id: 'task-1',
    title: 'Work',
    prompt: 'do it',
    employeeId: 'emp-1',
    departmentId: 'dept-1',
    status: 'done',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    result: 'r'.repeat(4000),
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
    ...partial,
  } as Task;
}

test('broadcast preview drops verification snapshot, caps thread tighter', () => {
  const long = 'x'.repeat(4000);
  const preview = previewTask(
    task({
      verification: { submittedText: long } as Task['verification'],
      thread: [
        {
          id: 'm1',
          taskId: 'task-1',
          at: '2026-12-27T00:00:00.000Z',
          kind: 'handoff',
          fromEmployeeId: 'a',
          fromName: 'A',
          toEmployeeId: 'b',
          toName: 'B',
          message: long,
        },
      ],
    }),
  );
  assert.equal(preview.verification?.submittedText, undefined);
  assert.equal(preview.thread?.[0].message.length, HISTORY_THREAD_PREVIEW);
  assert.equal(preview.historyTruncated, true);
  // Original untouched: full record still served by GET /api/tasks/:id.
  const original = task({ verification: { submittedText: long } as Task['verification'] });
  previewTask(original);
  assert.equal(original.verification?.submittedText, long);
});

test('archived audit parse is cached and invalidated by append', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r34-'));
  try {
    const store = new Store(dir);
    const file = join(dir, 'audit-archive.jsonl');
    appendFileSync(
      file,
      `${JSON.stringify({ id: 'a1', at: '2026-12-27T00:00:00.000Z', action: 'x', detail: 'one' })}\n`,
    );
    const first = store.readArchivedAudit();
    assert.equal(first.length, 1);
    // Same array identity: no re-read/re-parse per search request.
    assert.equal(store.readArchivedAudit(), first);
    appendFileSync(
      file,
      `${JSON.stringify({ id: 'a2', at: '2026-12-27T00:01:00.000Z', action: 'x', detail: 'two' })}\n`,
    );
    const second = store.readArchivedAudit();
    assert.notEqual(second, first);
    assert.equal(second.length, 2);
    assert.equal(store.auditArchiveCount(), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notifications: same-status content change stays silent, transition still notifies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r34-ntf-'));
  try {
    const notifications = new Notifications(dir);
    const state = (tasks: Task[]): OfficeState =>
      ({
        departments: [],
        employees: [{ id: 'emp-1', name: 'Ada' }],
        models: [],
        tasks,
        routines: [],
        approvals: [],
        audit: [],
      }) as unknown as OfficeState;
    const t0 = new Date('2026-12-27T01:00:00.000Z');
    // Baseline, then a finish transition notifies once.
    assert.equal(notifications.observe(state([task({ status: 'running', result: null })]), t0).length, 0);
    const done = task({ status: 'done', updatedAt: '2026-12-27T01:05:00.000Z' });
    assert.equal(notifications.observe(state([done]), t0).length, 1);
    // Same status, different result text + newer updatedAt: not news,
    // and (the perf fix) never hashed to find that out.
    const edited = task({
      status: 'done',
      result: 'completely different',
      updatedAt: '2026-12-27T01:06:00.000Z',
    });
    assert.equal(notifications.observe(state([edited]), t0).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tasks board hides toolbar controls when there are no tasks', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /const hasAnyTask = \(state\.history\?\.tasksTotal \?\? state\.tasks\.length\) > 0;/);
  assert.match(app, /\{hasAnyTask && \(/);
});
