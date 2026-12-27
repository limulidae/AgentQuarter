import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SERVICES, serviceDef } from '../shared/services.js';
import { resolveGrokCommand } from '../quarterd/runner.js';
import { migrateCursorServiceToGrok } from '../server/services.js';
import { seedState } from '../server/seed.js';
import type { AppConfig } from '../server/config.js';
import type { Store } from '../server/store.js';

// Cursor became Grok Build (2026-11-30): one product, one catalog
// entry, X Subscription, unified `grok` CLI with legacy
// agent/cursor-agent commands still detected and runnable.

test('catalog has one Grok Build (formerly Cursor) entry, no Cursor entry', () => {
  assert.equal(SERVICES.filter((s) => /cursor/i.test(s.name)).length, 1);
  const def = serviceDef('grok')!;
  assert.equal(def.name, 'Grok Build (formerly Cursor)');
  assert.equal(def.command, 'grok');
  assert.deepEqual(def.alternateCommands, ['agent', 'cursor-agent']);
  assert.ok(def.aliases.includes('cursor'));
  assert.match(def.descEn, /X Subscription/);
  assert.match(def.howEn, /x\.ai\/cli\/unified\/install\.sh/);
  assert.match(def.howEn, /x\.ai\/cli\/unified\/install\.ps1/);
  assert.match(def.howZh, /x\.ai\/cli\/unified\/install\.sh/);
  // Old clients/configs saying "cursor" land on the merged entry.
  assert.equal(serviceDef('cursor')?.id, 'grok');
  // Seed brains: no separate Cursor brain either.
  const names = seedState().models.map((m) => m.name);
  assert.equal(names.filter((n) => /cursor/i.test(n)).length, 1);
});

test('resolveGrokCommand falls back to legacy commands only when grok is absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-grok-'));
  const put = (name: string) => {
    const p = join(dir, name);
    writeFileSync(p, '#!/bin/sh\n');
    chmodSync(p, 0o755);
  };
  assert.equal(resolveGrokCommand('grok', dir, 'linux'), 'grok');
  put('cursor-agent');
  assert.equal(resolveGrokCommand('grok', dir, 'linux'), 'cursor-agent');
  put('agent');
  assert.equal(resolveGrokCommand('grok', dir, 'linux'), 'agent');
  put('grok');
  assert.equal(resolveGrokCommand('grok', dir, 'linux'), 'grok');
  // A configured custom command is never rewritten.
  assert.equal(resolveGrokCommand('/opt/my-cli', dir, 'linux'), '/opt/my-cli');
});

test('migration moves a joined Cursor service and its employees to Grok Build', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-grok-mig-'));
  const state = seedState();
  state.models.push({
    id: 'svc-cursor',
    name: 'Cursor',
    adapter: 'cursor',
    model: '',
    internal: false,
  });
  state.employees[0].defaultModelId = 'svc-cursor';
  state.employees[0].allowedModelIds = ['svc-cursor', 'mock'];
  state.defaultModelId = 'svc-cursor';
  const audits: string[] = [];
  const store = {
    state,
    audit: (_kind: string, msg: string) => audits.push(msg),
    save: () => undefined,
  } as unknown as Store;
  const config = {
    configPath: join(dir, 'config.local.json'),
    services: { cursor: { connectedAt: '2026-12-01T00:00:00.000Z', model: 'auto' } },
    defaultBrainModelId: 'svc-cursor',
    adapters: {},
  } as unknown as AppConfig;
  assert.equal(migrateCursorServiceToGrok(store, config), true);
  const services = config.services as Record<string, unknown>;
  assert.equal(services.cursor, undefined);
  assert.ok(services.grok);
  assert.equal(state.employees[0].defaultModelId, 'svc-grok');
  assert.deepEqual(state.employees[0].allowedModelIds, ['svc-grok', 'mock']);
  assert.equal(state.defaultModelId, 'svc-grok');
  assert.equal(config.defaultBrainModelId, 'svc-grok');
  assert.ok(!state.models.some((m) => m.id === 'svc-cursor'));
  assert.ok(state.models.some((m) => m.id === 'svc-grok'));
  assert.match(audits.join(' '), /merged into Grok Build/);
  // Idempotent: nothing left to migrate.
  assert.equal(migrateCursorServiceToGrok(store, config), false);
});
