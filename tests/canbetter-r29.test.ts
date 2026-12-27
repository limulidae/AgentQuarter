import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import { serviceStatuses, testService } from '../server/services.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 29 (can-it-be-better): safety backups were written before every
 * import / AI-plan apply / template replace but could only be found by
 * digging through data/backups — while the undo-refusal message told
 * the boss to restore one. And a CLI service's "verified working"
 * label never demoted: uninstall the program or fail its Test and the
 * card still claimed verified (API services already demoted).
 */

test('r29: safety backups are listed and restorable through the API', async () => {
  const srv = await startTestServer();
  try {
    const empty = (await (await srv.api('/api/config/backups')).json()) as {
      backups: unknown[];
      keep: number;
    };
    assert.deepEqual(empty.backups, []);
    assert.equal(empty.keep, 20);

    // Importing writes a safety backup; it must show up, readable.
    const exported = await (await srv.api('/api/config/export')).json();
    const imported = await srv.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(exported),
    });
    assert.equal(imported.status, 200);
    const listed = (await (await srv.api('/api/config/backups')).json()) as {
      backups: { name: string; label: string; readable: boolean; employees?: number }[];
    };
    assert.equal(listed.backups.length, 1);
    assert.equal(listed.backups[0].label, 'import');
    assert.equal(listed.backups[0].readable, true);
    assert.ok((listed.backups[0].employees ?? 0) > 0);

    // Restoring it goes through the import path and leaves a fresh
    // safety copy of the company it replaced.
    const restored = await srv.api('/api/config/backups/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: listed.backups[0].name }),
    });
    assert.equal(restored.status, 200);
    const after = (await (await srv.api('/api/config/backups')).json()) as { backups: unknown[] };
    assert.equal(after.backups.length, 2);

    // Traversal and non-backup names are refused, nothing changes.
    for (const name of ['../state.json', 'state.json', 'org-before-import-x.json', 42]) {
      const refused = await srv.api('/api/config/backups/restore', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      assert.equal(refused.status, 400, `name ${String(name)} must be refused`);
    }

    // A corrupt backup is listed as unreadable instead of breaking the
    // list, and restoring it is a plain refusal.
    const corrupt = 'org-before-ai-plan-2026-01-01T00-00-00-000Z.json';
    mkdirSync(join(srv.dataDir, 'backups'), { recursive: true });
    writeFileSync(join(srv.dataDir, 'backups', corrupt), 'not json{');
    // Pre-migration state backups share the folder but are a different
    // format; they must never be offered as a company restore.
    writeFileSync(join(srv.dataDir, 'backups', 'state-before-v1-2026.json'), '{}');
    const withCorrupt = (await (await srv.api('/api/config/backups')).json()) as {
      backups: { name: string; label: string; readable: boolean }[];
    };
    const entry = withCorrupt.backups.find((b) => b.name === corrupt);
    assert.ok(entry, 'corrupt backup is listed');
    assert.equal(entry.label, 'ai-plan');
    assert.equal(entry.readable, false);
    assert.ok(!withCorrupt.backups.some((b) => b.name.startsWith('state-before')));
    const refused = await srv.api('/api/config/backups/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: corrupt }),
    });
    assert.equal(refused.status, 400);
  } finally {
    srv.close();
  }
});

function makeWorld(): { store: Store; config: AppConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r29-'));
  const dataDir = join(dir, 'data');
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
    configPath: join(dir, 'config.local.json'),
    setup: null,
    services: {},
  };
  return { store, config, dir };
}

test('r29: a verified CLI demotes when the program is gone or its Test failed', async () => {
  const { store, config, dir } = makeWorld();
  const verifiedAt = new Date(Date.now() - 60_000).toISOString();
  config.services = { 'claude-code': { connectedAt: verifiedAt, verifiedAt } };
  config.adapters = {
    'claude-code': { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
  };
  let report = await serviceStatuses(config, store.state);
  assert.equal(
    report.services.find((s) => s.id === 'claude-code')!.status,
    'joined-unverified',
    'uninstalled program must not read verified working',
  );

  // Installed again, but a Test failed after the verified success.
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const fake = join(bin, 'claude');
  writeFileSync(fake, '#!/bin/sh\necho "2.0 (fake)"\n');
  chmodSync(fake, 0o755);
  config.adapters = { 'claude-code': { command: fake, args: [], timeoutMs: 1000 } };
  config.services = {
    'claude-code': {
      connectedAt: verifiedAt,
      verifiedAt,
      testFailedAt: new Date().toISOString(),
    },
  };
  report = await serviceStatuses(config, store.state);
  assert.equal(report.services.find((s) => s.id === 'claude-code')!.status, 'test-failed');
});

test('r29: a failed CLI Test is recorded on the joined service', async () => {
  const { config } = makeWorld();
  const verifiedAt = new Date(Date.now() - 60_000).toISOString();
  config.services = { 'claude-code': { connectedAt: verifiedAt, verifiedAt } };
  config.adapters = {
    'claude-code': { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
  };
  const result = await testService(config, { id: 'claude-code' });
  assert.equal(result.ok, false);
  assert.ok(config.services['claude-code']!.testFailedAt, 'failure recorded so the verified label demotes');
});
