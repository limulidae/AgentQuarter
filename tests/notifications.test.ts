import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MAX_NOTIFICATIONS, Notifications } from '../server/notifications.js';
import type { OfficeState, Task } from '../shared/types.js';
import { startTestServer } from './server-harness.js';

/**
 * Notification center: server-side generation on transitions (task
 * done / waiting approval / error / needs-check), dedupe across
 * replay and restart, persisted read state, bounded
 * list — plus the architect master-only guard (paired device may
 * preview, never apply/undo).
 */

let seq = 0;
function task(partial: Partial<Task>): Task {
  seq += 1;
  return {
    id: `task-${seq}`,
    title: `Work ${seq}`,
    prompt: 'do it',
    employeeId: 'emp-1',
    departmentId: 'dept-1',
    status: 'queued',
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
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    ...partial,
  };
}

function state(tasks: Task[], approvals: OfficeState['approvals'] = []): OfficeState {
  return {
    departments: [],
    employees: [{ id: 'emp-1', name: 'Ada' } as OfficeState['employees'][number]],
    models: [],
    tasks,
    routines: [],
    approvals,
    audit: [],
  };
}

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'aq-notifications-'));
  return { dir, notifications: new Notifications(dir) };
}

const T0 = new Date('2026-12-26T01:00:00.000Z');
const T1 = new Date('2026-12-26T02:00:00.000Z');
const T2 = new Date('2026-12-26T03:00:00.000Z');

test('notifications: transitions generate once; replay and updatedAt bumps do not duplicate', () => {
  const { notifications } = fresh();
  const done = task({ status: 'running' });
  const approval = task({ status: 'running', outward: true, phase: 'draft' });
  const failed = task({ status: 'running' });
  const check = task({ status: 'running', outward: true });
  notifications.observe(state([done, approval, failed, check]), T0);
  assert.equal(notifications.list().notifications.length, 0);

  done.status = 'done';
  done.result = 'shipped';
  done.updatedAt = T1.toISOString();
  approval.status = 'awaiting_approval';
  approval.updatedAt = T1.toISOString();
  failed.status = 'failed';
  failed.error = 'CLI exited 1\nlong stack follows';
  failed.updatedAt = T1.toISOString();
  check.status = 'needs_verification';
  check.error = 'May already have sent.';
  check.updatedAt = T1.toISOString();
  const approvals = [
    {
      id: 'approval-1',
      taskId: approval.id,
      status: 'pending' as const,
      createdAt: T1.toISOString(),
      decidedAt: null,
    },
  ];
  const created = notifications.observe(state([done, approval, failed, check], approvals), T1);
  assert.deepEqual(created.map((n) => n.kind).sort(), [
    'task_approval',
    'task_done',
    'task_error',
    'task_needs_verification',
  ]);
  assert.equal(notifications.list().unread, 4);
  const errorNote = created.find((n) => n.kind === 'task_error');
  assert.equal(errorNote?.detail, 'CLI exited 1', 'detail is the plain first line only');
  assert.equal(errorNote?.employeeName, 'Ada');

  // Replay the identical state (restart re-observation, double save).
  assert.equal(notifications.observe(state([done, approval, failed, check], approvals), T2).length, 0);
  // A later updatedAt bump without a status change (department edit
  // pinning confidential history) is not a new event.
  done.updatedAt = T2.toISOString();
  approval.updatedAt = T2.toISOString();
  assert.equal(notifications.observe(state([done, approval, failed, check], approvals), T2).length, 0);
  assert.equal(notifications.list().notifications.length, 4);

  // Re-running the same task to done again IS a new event.
  done.status = 'running';
  notifications.observe(state([done], approvals), T2);
  done.status = 'done';
  done.result = 'shipped again';
  done.updatedAt = '2026-12-26T04:00:00.000Z';
  const again = notifications.observe(state([done], approvals), new Date('2026-12-26T04:00:00.000Z'));
  assert.equal(again.length, 1);
  assert.equal(again[0].kind, 'task_done');
});

test('notifications: first install baselines history silently; restart dedupes; closed-app change notifies once', () => {
  const { dir, notifications } = fresh();
  const old = task({ status: 'done', result: 'long ago', updatedAt: '2026-12-20T00:00:00.000Z' });
  const running = task({ status: 'running', updatedAt: T0.toISOString() });
  assert.equal(notifications.observe(state([old, running]), T0).length, 0, 'no history flood');

  // Restart: same state re-observed produces nothing.
  const restarted = new Notifications(dir);
  assert.equal(restarted.observe(state([old, running]), T1).length, 0);

  // While closed, the running task was interrupted on load
  // (updatedAt after the last observation): exactly one error note.
  const interrupted = {
    ...running,
    status: 'interrupted' as const,
    updatedAt: '2026-12-26T02:30:00.000Z',
    error: 'Interrupted by restart',
  };
  const restarted2 = new Notifications(dir);
  const created = restarted2.observe(state([old, interrupted]), T2);
  assert.equal(created.length, 1);
  assert.equal(created[0].kind, 'task_error');
  // And a further restart does not repeat it.
  const restarted3 = new Notifications(dir);
  assert.equal(restarted3.observe(state([old, interrupted]), T2).length, 0);
});

test('notifications: work that waits for the person rings once in a while, and not for private words', () => {
  const { notifications } = fresh();
  const work = task({ status: 'running', waitingFor: 'Bash: npm publish\n\ndescription:\nx' });
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 29, 9, minute));
  const [told] = notifications.observe(state([work]), at(0));
  assert.equal(told.kind, 'task_waiting');
  assert.equal(told.detail, 'Bash: npm publish');
  assert.equal(notifications.observe(state([work]), at(1)).length, 0, 'still the same wait');
  // It went on and waits again: a second bell only after some minutes.
  notifications.observe(state([{ ...work, waitingFor: undefined }]), at(2));
  assert.equal(notifications.observe(state([work]), at(3)).length, 0);
  notifications.observe(state([{ ...work, waitingFor: undefined }]), at(8));
  assert.equal(notifications.observe(state([work]), at(9)).length, 1);
  // Confidential work says only that it waits.
  const secret = task({ status: 'running', confidential: true, waitingFor: '' });
  const [quiet] = notifications.observe(state([work, secret]), at(10));
  assert.equal(quiet.detail, '');
});

test('notifications: read state persists across restart; list is bounded', () => {
  const { dir, notifications } = fresh();
  const tasks: Task[] = [];
  notifications.observe(state(tasks), T0);
  // Complete work in small batches (a >20 burst is an import, below).
  for (let batch = 0; batch < 25; batch += 1) {
    const freshTasks = Array.from({ length: 10 }, () => task({ status: 'running' }));
    tasks.push(...freshTasks);
    notifications.observe(state(tasks), T1);
    for (const t of freshTasks) {
      t.status = 'done';
      t.result = 'ok';
      t.updatedAt = T1.toISOString();
    }
    notifications.observe(state(tasks), T1);
  }
  const list = notifications.list();
  assert.equal(list.notifications.length, MAX_NOTIFICATIONS, 'bounded at 200');
  assert.equal(list.unread, MAX_NOTIFICATIONS);

  const first = list.notifications[0];
  assert.equal(notifications.markRead(first.id), true);
  assert.equal(notifications.markRead('ntf-does-not-exist'), false);
  assert.equal(notifications.list().unread, MAX_NOTIFICATIONS - 1);

  const restarted = new Notifications(dir);
  assert.equal(restarted.list().unread, MAX_NOTIFICATIONS - 1, 'read state survived restart');
  restarted.markAllRead();
  assert.equal(new Notifications(dir).list().unread, 0);
});

test('notifications: an import burst of finished tasks baselines silently', () => {
  const { notifications } = fresh();
  notifications.observe(state([]), T0);
  const imported = Array.from({ length: 30 }, () =>
    task({ status: 'done', result: 'from backup', updatedAt: T1.toISOString() }),
  );
  assert.equal(notifications.observe(state(imported), T1).length, 0);
  assert.equal(notifications.list().notifications.length, 0);
});

test('notifications: pre-Paseo host/daemon entries are filtered on load', () => {
  const { dir } = fresh();
  const file = join(dir, 'notifications.json');
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      notifications: [
        {
          id: 'old-host',
          kind: 'host_online',
          taskId: null,
          taskTitle: '',
          employeeName: '',
          detail: 'office-server',
          at: T0.toISOString(),
          readAt: null,
        },
        {
          id: 'old-daemon',
          kind: 'daemon_started',
          taskId: null,
          taskTitle: '',
          employeeName: '',
          detail: '',
          at: T0.toISOString(),
          readAt: null,
        },
        {
          id: 'keep',
          kind: 'task_done',
          taskId: 't1',
          taskTitle: 'Kept',
          employeeName: 'Finn',
          detail: '',
          at: T0.toISOString(),
          readAt: null,
        },
      ],
      seenKeys: [],
      lastObservedAt: T0.toISOString(),
      quarterd: { mode: 'remote', state: 'online', serverName: 'office-server' },
      daemonUp: true,
      remoteHosts: { 'studio-mac': 'online' },
    }),
  );
  const loaded = new Notifications(dir);
  assert.deepEqual(
    loaded.list().notifications.map((n) => n.id),
    ['keep'],
  );
});

test('routes: bell generation/read + architect apply/undo master-only, preview open to paired device', async () => {
  const server = await startTestServer();
  try {
    const initial = (await (await server.api('/api/notifications')).json()) as {
      notifications: unknown[];
      unread: number;
    };
    assert.equal(initial.unread, 0, 'seed history baselined, bell starts quiet');

    // Real task completion through the real dispatch path.
    const office = (await (await server.api('/api/state')).json()) as {
      employees: { id: string; defaultModelId: string }[];
    };
    const employee = office.employees.find((e) => e.defaultModelId === 'mock');
    assert.ok(employee, 'seed mock employee exists');
    const created = await server.api('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Bell check task',
        prompt: 'Say hello',
        employeeId: employee.id,
        outward: false,
      }),
    });
    assert.equal(created.status, 200);
    interface BellList {
      notifications: { id: string; kind: string; taskTitle: string }[];
      unread: number;
    }
    let bell: BellList | null = null;
    for (let i = 0; i < 50; i += 1) {
      bell = (await (await server.api('/api/notifications')).json()) as BellList;
      if (bell && bell.notifications.some((n) => n.kind === 'task_done' && n.taskTitle === 'Bell check task'))
        break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(
      bell?.notifications.some((n) => n.kind === 'task_done' && n.taskTitle === 'Bell check task'),
      'task_done notification generated server-side',
    );
    assert.equal(bell?.unread, 1);

    // Pair a phone.
    const start = await server.api('/api/pairing/start', { method: 'POST', body: '{}' });
    const { code } = (await start.json()) as { code: string };
    const claim = await fetch(`${server.base}/api/pairing/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'iPhone' }),
    });
    assert.equal(claim.status, 200);
    const deviceCookie = (claim.headers.get('set-cookie') ?? '').split(';')[0];
    const asDevice = (path: string, init: RequestInit = {}) =>
      fetch(`${server.base}${path}`, {
        ...init,
        headers: { cookie: deviceCookie, 'content-type': 'application/json', ...(init.headers ?? {}) },
      });

    // Paired device: same bell, can mark read.
    const deviceBell = (await (await asDevice('/api/notifications')).json()) as { unread: number };
    assert.equal(deviceBell.unread, 1);
    const readAll = await asDevice('/api/notifications/read-all', { method: 'POST', body: '{}' });
    assert.equal(readAll.status, 200);
    assert.equal(((await readAll.json()) as { unread: number }).unread, 0);

    // Architect: preview surface open, apply/undo refused bilingually.
    const deviceBrains = (await (await asDevice('/api/architect/brains')).json()) as { canApply: boolean };
    assert.equal(deviceBrains.canApply, false);
    const masterBrains = (await (await server.api('/api/architect/brains')).json()) as { canApply: boolean };
    assert.equal(masterBrains.canApply, true);

    const preview = await asDevice('/api/architect/chat', {
      method: 'POST',
      body: JSON.stringify({ message: 'Add a design department' }),
    });
    assert.notEqual(preview.status, 403, 'paired device may ask for a plan / read a preview');

    for (const path of ['/api/architect/apply', '/api/architect/undo']) {
      const refused = await asDevice(path, {
        method: 'POST',
        body: JSON.stringify(path.endsWith('apply') ? { planId: 'plan-whatever' } : {}),
      });
      assert.equal(refused.status, 403, `${path} is master-only`);
      const body = (await refused.json()) as { error: string };
      assert.match(body.error, /master key/);
      assert.match(body.error, /主鑰匙/, 'plain zh explanation included');
      assert.match(body.error, /preview|預覽/);
    }
    // Master passes the guard (404 for a nonexistent plan, not 403).
    const masterApply = await server.api('/api/architect/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ planId: 'plan-whatever' }),
    });
    assert.equal(masterApply.status, 404);
    // Encoded path cannot slip past the guard either.
    const encoded = await asDevice('/api/architect/%61pply', {
      method: 'POST',
      body: JSON.stringify({ planId: 'plan-whatever' }),
    });
    assert.equal(encoded.status, 403, 'encoded apply path still master-only');
  } finally {
    server.close();
  }
});
