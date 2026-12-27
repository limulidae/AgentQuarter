import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditToCsv, buildAuditExport, queryAudit } from '../server/auditExport.js';
import type { AuditEntry, OfficeState } from '../shared/types.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 30 (can-it-be-better, GUI + functional completeness): the
 * audit log kept the newest 500 entries but the UI could only ever
 * show the newest 60 the state push carries — entries 61-500 were
 * invisible, unsearchable and not downloadable.
 */

function entry(partial: Partial<AuditEntry>): AuditEntry {
  return {
    id: 'a1',
    at: '2026-12-27T00:00:00.000Z',
    action: 'task.done',
    detail: '"Summarize mail" finished',
    ...partial,
  };
}

function state(audit: AuditEntry[]): OfficeState {
  return { companyName: 'Test Co', audit } as unknown as OfficeState;
}

test('audit search matches action and detail, pages honestly', () => {
  const entries = Array.from({ length: 120 }, (_, i) =>
    entry({ id: `a${i}`, detail: i % 10 === 0 ? 'approval granted' : `routine ${i}` }),
  );
  const page = queryAudit(state(entries), { q: 'APPROVAL', limit: 5 });
  assert.equal(page.total, 12);
  assert.equal(page.kept, 120);
  assert.equal(page.entries.length, 5);
  const byAction = queryAudit(state(entries), { q: 'task.done', offset: 115, limit: 60 });
  assert.equal(byAction.total, 120);
  assert.equal(byAction.entries.length, 5);
  assert.equal(queryAudit(state(entries), { q: 'nothing-matches' }).total, 0);
});

test('audit export whitelists fields and neutralizes CSV formulas', () => {
  const smuggled = entry({ detail: '=2+2' }) as AuditEntry & { apiKey: string };
  smuggled.apiKey = 'sk-secret';
  const broken = { id: 7, at: null, action: 'x', detail: 42 } as unknown as AuditEntry;
  const audit = buildAuditExport(state([smuggled, broken]));
  assert.equal(audit.kind, 'agent-quarter-audit-log');
  assert.deepEqual(Object.keys(audit.entries[0]).sort(), ['action', 'at', 'detail', 'id']);
  assert.ok(!JSON.stringify(audit).includes('sk-secret'));
  assert.deepEqual(audit.entries[1], { id: '', at: '', action: 'x', detail: '' });
  const csv = auditToCsv(audit);
  assert.ok(csv.startsWith('\uFEFFat,action,detail\r\n'));
  assert.ok(csv.includes("'=2+2"), 'formula detail stays text in Excel');
});

test('audit routes are guarded and validate query strictly', async () => {
  const server = await startTestServer();
  try {
    const noToken = await fetch(`${server.base}/api/audit`);
    assert.equal(noToken.status, 401);
    const noTokenExport = await fetch(`${server.base}/api/audit/export`);
    assert.equal(noTokenExport.status, 401);
    assert.equal((await server.api('/api/audit?bogus=1')).status, 400);
    assert.equal((await server.api('/api/audit?limit=-1')).status, 400);
    assert.equal((await server.api('/api/audit/export?format=xml')).status, 400);
    const page = await server.api('/api/audit?limit=5');
    assert.equal(page.status, 200);
    const body = (await page.json()) as { entries: unknown[]; total: number; kept: number };
    assert.ok(Array.isArray(body.entries));
    assert.equal(typeof body.total, 'number');
    assert.equal(typeof body.kept, 'number');
    const csv = await server.api('/api/audit/export?format=csv');
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-disposition') ?? '', /agent-quarter-audit-log-.*\.csv/);
    // fetch strips the BOM when decoding; the unit test above checks it.
    assert.ok((await csv.text()).startsWith('at,action,detail'));
  } finally {
    server.close();
  }
});
