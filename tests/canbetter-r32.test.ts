import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAuditExport, queryAudit } from '../server/auditExport.js';
import { RETAIN_AUDIT_ENTRIES, Store } from '../server/store.js';
import { publicState } from '../server/publicState.js';
import type { AuditEntry, OfficeState } from '../shared/types.js';

/**
 * Round 32 (can-it-be-better, GUI + correctness/honesty): audit
 * entries past the newest 500 were silently dropped — the evidence
 * trail for approvals and outward actions lost exactly its oldest
 * history. Overflow now archives to audit-archive.jsonl and
 * search/export/totals merge it back in.
 */

function entry(id: string, detail = id): AuditEntry {
  return { id, at: '2026-12-27T00:00:00.000Z', action: 'task.done', detail };
}

test('audit overflow archives instead of dropping, newest first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r32-'));
  try {
    const store = new Store(dir);
    const seeded = store.state.audit.length;
    for (let i = 0; i < RETAIN_AUDIT_ENTRIES + 25; i += 1) {
      store.audit('test.entry', `entry ${i}`);
    }
    assert.equal(store.state.audit.length, RETAIN_AUDIT_ENTRIES);
    const archived = store.readArchivedAudit();
    assert.equal(archived.length, seeded + 25);
    // Oldest archived is the last of the seeded entries / entry 0 era;
    // newest archived is entry 24 (the 25th written, first pushed out
    // after the seeded ones).
    assert.equal(archived[0].detail, 'entry 24');
    assert.equal(store.auditArchiveCount(), seeded + 25);
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(dir, 'audit-archive.jsonl')).mode & 0o777, 0o600);
    }
    store.save();
    // Restart: archive survives, live bound holds, nothing re-dropped.
    // (save() itself may add one audit entry, pushing one more out.)
    const reopened = new Store(dir);
    assert.equal(reopened.state.audit.length, RETAIN_AUDIT_ENTRIES);
    const total = reopened.state.audit.length + reopened.readArchivedAudit().length;
    assert.ok(total >= seeded + RETAIN_AUDIT_ENTRIES + 25, `total ${total}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit search/export merge archived entries, de-duplicated by id', () => {
  const live = [entry('a3', 'newest'), entry('a2', 'approval granted')];
  const archived = [entry('a2', 'approval granted'), entry('a1', 'approval granted long ago')];
  const state = { companyName: 'Test Co', audit: live } as unknown as OfficeState;
  const page = queryAudit(state, { q: 'approval' }, archived);
  assert.equal(page.total, 2);
  assert.equal(page.kept, 3);
  assert.deepEqual(
    page.entries.map((e) => e.id),
    ['a2', 'a1'],
  );
  const exported = buildAuditExport(state, archived);
  assert.equal(exported.counts.total, 3);
  assert.deepEqual(
    exported.entries.map((e) => e.id),
    ['a3', 'a2', 'a1'],
  );
});

test('torn archive lines are skipped, broadcast total includes archive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r32-'));
  try {
    const store = new Store(dir);
    appendFileSync(
      join(dir, 'audit-archive.jsonl'),
      `${JSON.stringify(entry('old-1'))}\n{"id":"torn",\nnot json\n`,
    );
    assert.deepEqual(
      store.readArchivedAudit().map((e) => e.id),
      ['old-1'],
    );
    const pushed = publicState(store.state, [], store.auditArchiveCount());
    assert.equal(pushed.history?.auditTotal, store.state.audit.length + 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
