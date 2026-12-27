import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildTaskHistoryExport, taskHistoryToCsv } from '../server/taskExport.js';
import type { OfficeState, Task } from '../shared/types.js';
import { startTestServer, type TestServer } from './server-harness.js';

/**
 * Round 41 (GUI + functional completeness): the task-history export
 * redacted a confidential task's thread/verification but exported its
 * title, prompt, draft, result and error verbatim; and architect
 * planning calls had no owner, no daily cap and no audit trail, so a
 * paired phone could burn quota at 10 calls/minute indefinitely and
 * reject the boss's pending plan.
 */

function task(partial: Partial<Task>): Task {
  return {
    id: 't1',
    title: 'SECRET-TITLE',
    prompt: 'SECRET-PROMPT',
    employeeId: 'ada',
    departmentId: 'vault',
    status: 'done',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: 'mock',
    phase: 'execute',
    draft: 'SECRET-DRAFT',
    draftModelUsedId: null,
    draftIsMock: false,
    result: 'SECRET-RESULT',
    resultIsMock: false,
    error: 'SECRET-ERROR',
    source: 'manual',
    routineId: null,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:01:00.000Z',
    ...partial,
  };
}

function state(tasks: Task[]): OfficeState {
  return {
    companyName: 'Test Co',
    departments: [
      { id: 'vault', name: 'Vault', confidentialOnlyInternal: true },
      { id: 'open', name: 'Open' },
    ],
    employees: [{ id: 'ada', name: 'Ada' }],
    tasks,
  } as unknown as OfficeState;
}

test('confidential task content is withheld from export JSON and CSV as a whole', () => {
  const byDept = task({ id: 'a' }); // confidential via department rule
  const byMark = task({ id: 'b', departmentId: 'open', confidential: true });
  const open = task({ id: 'c', departmentId: 'open', title: 'Public title' });
  const history = buildTaskHistoryExport(state([byDept, byMark, open]), []);
  const json = JSON.stringify(history);
  const csv = taskHistoryToCsv(history);
  // SECRET-TITLE: the open task's title is 'Public title', so the
  // confidential titles must appear nowhere. The other fixture
  // strings are identical across tasks, so exactly one occurrence
  // (the open task's) may survive in each format.
  assert.ok(!json.includes('SECRET-TITLE') && !csv.includes('SECRET-TITLE'));
  for (const secret of ['SECRET-PROMPT', 'SECRET-DRAFT', 'SECRET-RESULT', 'SECRET-ERROR']) {
    assert.equal(json.split(secret).length - 1, 1, `${secret} appears once (open task) in JSON`);
    assert.equal(csv.split(secret).length - 1, 1, `${secret} appears once (open task) in CSV`);
  }
  const exported = history.tasks.find((t) => t.id === 'a');
  assert.equal(exported?.title, '[redacted: confidential]');
  assert.equal(exported?.confidential, true);
  assert.equal(history.tasks.find((t) => t.id === 'c')?.title, 'Public title');
});

async function pairDevice(server: TestServer, name: string): Promise<string> {
  const start = await server.api('/api/pairing/start', { method: 'POST', body: '{}' });
  const { code } = (await start.json()) as { code: string };
  const claim = await fetch(`${server.base}/api/pairing/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, deviceName: name }),
  });
  assert.equal(claim.status, 200);
  return (claim.headers.get('set-cookie') ?? '').split(';')[0];
}

function deviceFetch(server: TestServer, cookie: string, path: string, init: RequestInit = {}) {
  return fetch(`${server.base}${path}`, {
    ...init,
    headers: {
      cookie,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
}

test('architect: daily cap, owner-only job/reject, audit trail; refresh-models master-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r41-'));
  const planJson = JSON.stringify({
    reply: 'Here is the plan.',
    plan: { ops: [{ op: 'create_department', ref: 'dept-media', name: 'Media', floor: 2 }] },
  });
  const command = join(dir, 'claude');
  writeFileSync(command, `#!/bin/sh\ncat <<'JSON'\n${planJson}\nJSON\n`);
  chmodSync(command, 0o755);
  process.env.AQ_ARCHITECT_DAILY_CAP = '2';
  const server = await startTestServer({
    adapters: { 'claude-code': { command, args: ['-p', '{prompt}'] } },
  });
  try {
    let res = await server.api('/api/models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'My Claude', adapter: 'claude-code', model: '' }),
    });
    assert.equal(res.status, 200);
    const model = (await res.json()) as { id: string };
    const cookie = await pairDevice(server, 'Phone');

    const chat = () =>
      server.api('/api/architect/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'build a media department', brainId: model.id }),
      });

    // First call: job belongs to the master; the phone cannot collect it.
    res = await chat();
    assert.equal(res.status, 202);
    const { jobId } = (await res.json()) as { jobId: string };
    const stolen = await deviceFetch(server, cookie, `/api/architect/chat/${jobId}`);
    assert.equal(stolen.status, 404, 'another device cannot poll the boss job');

    let planId = '';
    for (let i = 0; i < 100 && !planId; i++) {
      const poll = await server.api(`/api/architect/chat/${jobId}`);
      const job = (await poll.json()) as { status: string; plan?: { id: string } };
      if (job.status === 'done') planId = job.plan?.id ?? '';
      else await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(planId, 'plan produced');

    // The phone cannot reject the boss's pending plan; apply still works.
    const reject = await deviceFetch(server, cookie, '/api/architect/reject', {
      method: 'POST',
      body: JSON.stringify({ planId }),
    });
    assert.equal(reject.status, 200);
    res = await server.api('/api/architect/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ planId }),
    });
    assert.equal(res.status, 200, 'device reject did not drop the boss plan');

    // Undo request text is stripped for devices.
    const brains = (await (await deviceFetch(server, cookie, '/api/architect/brains')).json()) as {
      undo: { request: string } | null;
    };
    assert.equal(brains.undo?.request, '');

    // Second call fits the cap; third is refused plainly.
    res = await chat();
    assert.equal(res.status, 202);
    res = await chat();
    assert.equal(res.status, 429);
    const refused = (await res.json()) as { error: string };
    assert.match(refused.error, /daily limit 2/);

    // Every accepted call left an audit entry (no message text).
    const audit = (await (await server.api('/api/audit?limit=50')).json()) as {
      entries?: { action: string; detail: string }[];
    };
    const chats = (audit.entries ?? []).filter((e) => e.action === 'architect.chat');
    assert.equal(chats.length, 2);
    assert.ok(!chats.some((e) => e.detail.includes('build a media')));

    // Force-refresh probes are master-only like connect/test.
    const refresh = await deviceFetch(server, cookie, '/api/services/refresh-models', {
      method: 'POST',
      body: JSON.stringify({ serviceId: 'claude-code', force: true }),
    });
    assert.equal(refresh.status, 403);
  } finally {
    delete process.env.AQ_ARCHITECT_DAILY_CAP;
    server.close();
  }
});
