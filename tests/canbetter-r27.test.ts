import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, decideApproval } from '../server/dispatch.js';
import { sanitizeImport } from '../server/import.js';
import { deleteDepartmentCascade } from '../server/org.js';
import { queryTasks } from '../server/publicState.js';
import { normalizeLoadedState, Store } from '../server/store.js';

/**
 * Round 27 (can-it-be-better): a confidential task's fallback ran on
 * a brain un-marked/repointed/deleted mid-run, orphan pending
 * approvals could resurrect finished tasks, department cascade
 * erased the may-have-acted warning for ghost-employee tasks, the
 * org backup format version was never checked on import, and
 * archive search/detail parsed the whole archive and kept it
 * resident (now a v2 offset index + streaming scan).
 */

process.env.AQ_MOCK_DELAY_MS = '1';

function tempStore(): { dir: string; store: Store } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r27-'));
  return { dir, store: new Store(join(dir, 'data')) };
}

function testConfig(dir: string) {
  return {
    port: 0,
    token: 'x',
    dataDir: dir,
    workspaces: [join(dir, 'workspaces')],
    adapters: {},
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
  } as never;
}

/** Recording OpenAI-compatible endpoint on an ephemeral port. */
function recorder(opts: { delayMs?: number; status?: number } = {}) {
  const hits: string[] = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hits.push(body);
      setTimeout(() => {
        if ((opts.status ?? 200) !== 200) {
          res.writeHead(opts.status!);
          res.end('boom');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok from recorder' } }] }));
      }, opts.delayMs ?? 0);
    });
  });
  return new Promise<{ hits: string[]; url: string; close: () => void }>((resolve) =>
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      resolve({ hits, url: `http://127.0.0.1:${addr.port}`, close: () => srv.close() });
    }),
  );
}

async function confidentialFallbackScenario(mutate: (store: Store, externalUrl: string) => void) {
  const primary = await recorder({ delayMs: 400, status: 500 });
  const fallback = await recorder();
  const external = await recorder();
  const { dir, store } = tempStore();
  const emp = store.state.employees[0];
  store.state.models = [
    {
      id: 'm1',
      name: 'Internal One',
      adapter: 'openai-compatible',
      model: 'local-1',
      internal: true,
      endpoint: primary.url,
    },
    {
      id: 'm2',
      name: 'Internal Two',
      adapter: 'openai-compatible',
      model: 'local-2',
      internal: true,
      endpoint: fallback.url,
    },
  ] as never;
  emp.defaultModelId = 'm1';
  emp.allowedModelIds = ['m1', 'm2'];
  emp.fallbackModelIds = ['m2'];
  emp.modelName = undefined;
  const task = createTask(store, testConfig(dir), {
    title: 'secret',
    prompt: 'CONFIDENTIAL-SECRET-123',
    employeeId: emp.id,
    confidential: true,
  });
  await new Promise((r) => setTimeout(r, 120)); // primary in flight
  mutate(store, external.url);
  const t0 = Date.now();
  while (!['done', 'failed', 'needs_verification'].includes(task.status) && Date.now() - t0 < 8000) {
    await new Promise((r) => setTimeout(r, 25));
  }
  primary.close();
  fallback.close();
  external.close();
  return { task, fallback, external };
}

test('confidential fallback does not run on a brain un-marked and repointed mid-run', async () => {
  const { task, fallback, external } = await confidentialFallbackScenario((store, externalUrl) => {
    const m2 = store.state.models.find((m) => m.id === 'm2')!;
    m2.internal = false;
    m2.endpoint = externalUrl;
  });
  assert.equal(external.hits.length, 0, 'secret never reached the repointed endpoint');
  assert.equal(fallback.hits.length, 0, 'fallback not started under the old setup');
  assert.equal(task.status, 'failed');
  assert.match(task.error ?? '', /skipped/);
});

test('confidential fallback does not run on a brain deleted mid-run', async () => {
  const { task, fallback } = await confidentialFallbackScenario((store) => {
    store.state.models = store.state.models.filter((m) => m.id !== 'm2');
    const emp = store.state.employees[0];
    emp.allowedModelIds = emp.allowedModelIds.filter((id) => id !== 'm2');
    emp.fallbackModelIds = emp.fallbackModelIds.filter((id) => id !== 'm2');
  });
  assert.equal(fallback.hits.length, 0, 'deleted brain never ran');
  assert.equal(task.status, 'failed');
});

test('confidential fallback still runs when nothing changed mid-run', async () => {
  const { task, fallback } = await confidentialFallbackScenario(() => {});
  assert.equal(task.status, 'done');
  assert.equal(task.modelUsedId, 'm2');
  assert.equal(fallback.hits.length, 1);
  assert.ok(fallback.hits[0].includes('CONFIDENTIAL-SECRET-123'));
});

test('decideApproval refuses an orphan pending approval on a finished task', () => {
  const { dir, store } = tempStore();
  const emp = store.state.employees[0];
  const task = {
    id: 't-done',
    title: 'Already sent',
    prompt: 'send it',
    employeeId: emp.id,
    departmentId: emp.departmentId,
    status: 'done',
    phase: 'execute',
    outward: true,
    confidential: false,
    draft: 'the draft',
    draftModelUsedId: null,
    draftIsMock: false,
    result: 'sent',
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    modelOverrideId: null,
    modelUsedId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as (typeof store.state.tasks)[number];
  store.state.tasks.unshift(task);
  store.state.approvals.unshift({
    id: 'ap-orphan',
    taskId: 't-done',
    status: 'pending',
    createdAt: new Date().toISOString(),
    decidedAt: null,
  });
  assert.throws(() => decideApproval(store, testConfig(dir), 't-done', true), /not awaiting approval/);
  assert.equal(task.status, 'done', 'finished task not resurrected');
  assert.equal(store.state.approvals[0].status, 'rejected', 'orphan approval closed');
});

test('normalizeLoadedState repairs approval/task disagreement both ways', () => {
  const { store } = tempStore();
  const emp = store.state.employees[0];
  const base = {
    prompt: 'x',
    employeeId: emp.id,
    departmentId: emp.departmentId,
    phase: 'execute',
    outward: true,
    confidential: false,
    draft: 'd',
    draftModelUsedId: null,
    draftIsMock: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    modelOverrideId: null,
    modelUsedId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  store.state.tasks = [
    { ...base, id: 't-stuck', title: 'Stuck', status: 'awaiting_approval' },
    { ...base, id: 't-done', title: 'Done', status: 'done' },
  ] as never;
  store.state.approvals = [
    {
      id: 'ap-orphan',
      taskId: 't-done',
      status: 'pending',
      createdAt: new Date().toISOString(),
      decidedAt: null,
    },
  ] as never;
  emp.status = 'error';
  normalizeLoadedState(store.state);
  assert.ok(
    store.state.approvals.some((a) => a.taskId === 't-stuck' && a.status === 'pending'),
    'awaiting task regains a decidable approval',
  );
  assert.equal(
    store.state.approvals.find((a) => a.id === 'ap-orphan')?.status,
    'rejected',
    'orphan on finished task closed',
  );
  assert.equal(emp.status, 'waiting', 'employee with awaiting draft reads waiting, not stale error');
});

test('department cascade blocks ghost-employee needs_verification and closes ghost approvals', () => {
  const dept = {
    id: 'news',
    name: 'News',
    floor: 2,
    color: '#000000',
    description: '',
    confidentialOnlyInternal: false,
    allowedAdapters: [],
  };
  const makeState = (tasks: Record<string, unknown>[], approvals: Record<string, unknown>[] = []) =>
    ({
      departments: [dept],
      employees: [{ id: 'ada', name: 'Ada', departmentId: 'news', managerId: null }],
      tasks,
      approvals,
      routines: [],
    }) as never;

  const blocked = deleteDepartmentCascade(
    makeState([
      {
        id: 't1',
        title: 'Maybe sent',
        employeeId: 'ghost',
        departmentId: 'news',
        status: 'needs_verification',
        executeAttempted: true,
        error: 'may already have acted',
      },
    ]),
    'news',
    () => {},
  );
  assert.ok('error' in blocked && /Maybe sent/.test(blocked.error), 'ghost unverified blocks deletion');

  const state = makeState(
    [
      {
        id: 't2',
        title: 'Ghost draft',
        employeeId: 'ghost',
        departmentId: 'news',
        status: 'awaiting_approval',
        executeAttempted: false,
      },
    ],
    [{ id: 'ap1', taskId: 't2', status: 'pending', createdAt: '', decidedAt: null }],
  ) as { tasks: { status: string }[]; approvals: { status: string }[] };
  const result = deleteDepartmentCascade(state as never, 'news', () => {});
  assert.ok(!('error' in result));
  assert.equal(state.tasks[0].status, 'failed');
  assert.equal(state.approvals[0].status, 'rejected', 'no orphan pending approval left behind');
});

test('org backup import refuses newer or unreadable format versions', () => {
  const backup = (version?: unknown) => ({
    ...(version === undefined ? {} : { version }),
    departments: [
      {
        id: 'eng',
        name: 'Engineering',
        floor: 2,
        color: '#123456',
        description: '',
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
    ],
    employees: [
      {
        id: 'ada',
        name: 'Ada',
        title: 'Engineer',
        departmentId: 'eng',
        managerId: null,
        isLead: true,
        defaultModelId: 'mock',
        allowedModelIds: ['mock'],
        fallbackModelIds: [],
        workspace: '',
        color: '#123456',
      },
    ],
    models: [{ id: 'mock', name: 'Demo', adapter: 'mock', model: '', internal: true }],
    routines: [],
  });
  assert.ok(!('error' in sanitizeImport(backup(), new Map())), 'pre-version backup still imports');
  assert.ok(!('error' in sanitizeImport(backup(1), new Map())), 'current version imports');
  const newer = sanitizeImport(backup(99), new Map());
  assert.ok('error' in newer && /newer version/.test(newer.error));
  for (const bad of ['banana', 0, -3, 1.5]) {
    assert.ok('error' in sanitizeImport(backup(bad), new Map()), `version ${String(bad)} refused`);
  }
});

// ---- Archive v2 offset index ----

function archivedTask(store: Store, id: string, overrides: Record<string, unknown> = {}) {
  const employee = store.state.employees[0];
  return {
    id,
    title: `Task ${id}`,
    prompt: 'do it',
    employeeId: employee.id,
    departmentId: employee.departmentId,
    status: 'done',
    phase: 'execute',
    outward: false,
    confidential: false,
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    result: `result of ${id}`,
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    modelOverrideId: null,
    modelUsedId: null,
    createdAt: new Date(1700000000000).toISOString(),
    updatedAt: new Date(1700000000000).toISOString(),
    ...overrides,
  };
}

function writeArchive(dir: string, lines: string[]): string {
  const file = join(dir, 'data', 'task-archive.jsonl');
  writeFileSync(file, lines.length ? `${lines.join('\n')}\n` : '');
  return file;
}

function archiveLine(task: Record<string, unknown>, schemaVersion = 2): string {
  return JSON.stringify({ schemaVersion, task, approvals: [] });
}

test('archive index: dedupe last-wins, detail by offset, summary counts once', () => {
  const { dir, store } = tempStore();
  writeArchive(dir, [
    archiveLine(archivedTask(store, 'a1', { result: 'first copy', status: 'failed' })),
    archiveLine(archivedTask(store, 'a2')),
    archiveLine(archivedTask(store, 'a1', { result: 'second copy', status: 'done' })),
  ]);
  assert.equal(store.archivedTaskById('a1')?.result, 'second copy');
  assert.equal(store.archivedSummary().total, 2);
  assert.deepEqual(store.archivedSummary().counts, { done: 2 });
  const page = store.queryTaskHistory(store.state, { q: 'second copy' });
  assert.equal(page.total, 1);
  assert.equal(page.tasks[0].id, 'a1');
  const stale = store.queryTaskHistory(store.state, { q: 'first copy' });
  assert.equal(stale.total, 0, 'superseded copy does not match search');
});

test('archive index: torn last line skipped, later append offsets stay correct', () => {
  const { dir, store } = tempStore();
  const file = writeArchive(dir, [archiveLine(archivedTask(store, 'a1'))]);
  appendFileSync(file, '{"schemaVersion":2,"task":{"id":"torn"'); // no newline, torn
  assert.equal(store.archivedSummary().total, 1);
  assert.equal(store.archivedTaskById('torn'), null);
  // Simulate the next archive batch: newline terminates the torn
  // line first (#76), then the new task's line.
  appendFileSync(file, `\n${archiveLine(archivedTask(store, 'a2', { result: '中文結果🎉' }))}\n`);
  assert.equal(store.archivedTaskById('a2')?.result, '中文結果🎉');
  assert.equal(store.archivedTaskById('a1')?.id, 'a1');
  assert.equal(store.archivedSummary().total, 2);
});

test('archive index: zh-TW multi-byte text keeps byte offsets exact', () => {
  const { dir, store } = tempStore();
  writeArchive(dir, [
    archiveLine(archivedTask(store, 'z1', { result: '這是一段很長的中文結果，包含標點。'.repeat(50) })),
    archiveLine(archivedTask(store, 'z2', { result: '第二筆' })),
  ]);
  assert.equal(store.archivedTaskById('z2')?.result, '第二筆');
  assert.ok(store.archivedTaskById('z1')?.result?.startsWith('這是一段'));
});

test('archive index: v1 sidecar migrates, corrupt v2 rebuilds, future record skipped', () => {
  const { dir, store } = tempStore();
  const file = writeArchive(dir, [
    archiveLine(archivedTask(store, 'a1')),
    archiveLine(archivedTask(store, 'future'), 99),
  ]);
  const stat = statSync(file);
  writeFileSync(
    join(dir, 'data', 'task-archive-index.json'),
    JSON.stringify({
      version: 1,
      archiveSize: stat.size,
      archiveMtimeMs: stat.mtimeMs,
      entries: [['a1', 'done']],
    }),
  );
  assert.equal(store.archivedSummary().total, 1, 'future record not counted');
  assert.equal(store.archivedTaskById('future'), null);
  const sidecar = JSON.parse(readFileSync(join(dir, 'data', 'task-archive-index.json'), 'utf8'));
  assert.equal(sidecar.version, 2, 'sidecar migrated to v2');
  assert.equal(sidecar.entries[0].length, 6, 'entries carry offsets');

  // Corrupt v2 entry (offset out of bounds) -> rebuild, not trust.
  const { dir: dir2, store: store2 } = tempStore();
  const file2 = writeArchive(dir2, [archiveLine(archivedTask(store2, 'b1'))]);
  const stat2 = statSync(file2);
  writeFileSync(
    join(dir2, 'data', 'task-archive-index.json'),
    JSON.stringify({
      version: 2,
      archiveSize: stat2.size,
      archiveMtimeMs: stat2.mtimeMs,
      entries: [['b1', 'done', 999999, 10, '2023-01-01', 'x']],
    }),
  );
  assert.equal(store2.archivedTaskById('b1')?.id, 'b1', 'rebuilt index finds the task');
});

test('archive index: future mtime honored when sidecar matches, rebuilt when not', () => {
  const { dir, store } = tempStore();
  const file = writeArchive(dir, [archiveLine(archivedTask(store, 'a1'))]);
  assert.equal(store.archivedSummary().total, 1); // writes sidecar
  const future = new Date(Date.now() + 24 * 3600 * 1000);
  utimesSync(file, future, future);
  // Sidecar mtime no longer matches -> rebuild against future mtime.
  assert.equal(store.archivedTaskById('a1')?.id, 'a1');
  const sidecar = JSON.parse(readFileSync(join(dir, 'data', 'task-archive-index.json'), 'utf8'));
  assert.ok(sidecar.archiveMtimeMs > Date.now(), 'sidecar records the future mtime');
  // A fresh store trusts the matching future-mtime sidecar.
  const reopened = new Store(join(dir, 'data'));
  assert.equal(reopened.archivedTaskById('a1')?.id, 'a1');
});

test('archive detail: same-size external edit is caught by id verification and rebuilt', () => {
  const { dir, store } = tempStore();
  const file = writeArchive(dir, [archiveLine(archivedTask(store, 'a1', { result: 'before' }))]);
  assert.equal(store.archivedTaskById('a1')?.result, 'before');
  const stat = statSync(file);
  // Same byte length, different task id at the same offset, mtime restored.
  const edited = archiveLine(archivedTask(store, 'a9', { result: 'after!' }));
  assert.equal(Buffer.byteLength(edited) + 1, stat.size);
  writeFileSync(file, `${edited}\n`);
  utimesSync(file, new Date(stat.mtimeMs), new Date(stat.mtimeMs));
  assert.equal(store.archivedTaskById('a1'), null, 'stale offset does not serve the wrong task');
  assert.equal(store.archivedTaskById('a9')?.result, 'after!', 'rebuilt index serves the real task');
});

test('archive search parity with queryTasks, and no resident cache', () => {
  const { dir, store } = tempStore();
  const emp = store.state.employees[0];
  const lines: string[] = [];
  for (let i = 0; i < 30; i++) {
    lines.push(
      archiveLine(
        archivedTask(store, `a${i}`, {
          status: i % 3 === 0 ? 'failed' : 'done',
          result: i % 5 === 0 ? 'needle result' : `plain ${i}`,
          createdAt: new Date(1700000000000 + i * 60000).toISOString(),
        }),
      ),
    );
  }
  const file = writeArchive(dir, lines);
  const archived = store.archivedTasks();
  for (const query of [
    {},
    { q: 'needle' },
    { statuses: ['failed'] as never },
    { employeeId: emp.id },
    { offset: 5, limit: 7 },
    { q: 'plain', offset: 3, limit: 4 },
  ]) {
    const expected = queryTasks(store.state, query, archived);
    const actual = store.queryTaskHistory(store.state, query);
    assert.equal(actual.total, expected.total, `total for ${JSON.stringify(query)}`);
    assert.deepEqual(actual.counts, expected.counts);
    assert.deepEqual(
      actual.tasks.map((t) => t.id),
      expected.tasks.map((t) => t.id),
      `page for ${JSON.stringify(query)}`,
    );
  }
  // External append is visible on the next read: nothing resident.
  appendFileSync(file, `${archiveLine(archivedTask(store, 'late', { result: 'late arrival' }))}\n`);
  assert.equal(store.archivedTaskById('late')?.result, 'late arrival');
  assert.ok(existsSync(file));
});
