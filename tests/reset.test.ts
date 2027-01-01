import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import { resetOffice, saveSetup, setupStatus } from '../server/setup.js';

function makeWorld(): { store: Store; config: AppConfig; dataDir: string; configPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-reset-'));
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'config.local.json');
  const store = new Store(dataDir);
  const config: AppConfig = {
    port: 0,
    token: 'test-token',
    dataDir,
    workspaces: [join(dataDir, 'workspaces')],
    adapters: {},
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
    configPath,
    setup: null,
  };
  return { store, config, dataDir, configPath };
}

test('reset: needs RESET, backs up first, clears company and connections, setup unconfigured', () => {
  const { store, config, dataDir, configPath } = makeWorld();
  saveSetup(store, config, { provider: 'openai', apiKey: 'sk-test-1234', model: 'gpt-4o-mini' });
  store.state.companyName = 'Acme Widgets';
  store.save();
  assert.equal(setupStatus(config, store.state).configured, true);

  assert.throws(() => resetOffice(store, config, { confirm: 'yes' }), /Type RESET/);
  assert.equal(store.state.companyName, 'Acme Widgets');

  const result = resetOffice(store, config, { confirm: 'RESET' });
  assert.equal(result.configured, false);
  assert.equal(result.existingInstall, false);
  assert.equal(setupStatus(config, store.state).configured, false);
  assert.notEqual(store.state.companyName, 'Acme Widgets');
  assert.equal(config.setup, null);
  assert.ok(!readFileSync(configPath, 'utf8').includes('sk-test-1234'));
  const backup = join(dataDir, 'backups', result.backupFile);
  assert.ok(existsSync(backup), 'safety backup exists');
  assert.ok(readFileSync(backup, 'utf8').includes('Acme Widgets'));
  assert.ok(store.state.audit.some((a) => a.action === 'config.reset'));
});

test('reset: backup failure aborts and clears nothing', () => {
  const { store, config, dataDir } = makeWorld();
  store.state.companyName = 'Keep Me';
  store.save();
  // A file where the backups folder should be makes the backup write fail.
  writeFileSync(join(dataDir, 'backups'), 'not a folder');
  assert.throws(() => resetOffice(store, config, { confirm: 'RESET' }), /could not be saved/);
  assert.equal(store.state.companyName, 'Keep Me');
});

test('reset route is master-only and UI asks for RESET in the danger zone', () => {
  const index = readFileSync('server/index.ts', 'utf8');
  assert.match(index, /pathname === '\/api\/config\/reset'\) return true/);
  const app = readFileSync('src/App.tsx', 'utf8');
  assert.match(app, /reset-card/);
  assert.match(app, /resetText\.trim\(\) !== 'RESET'/);
  assert.match(app, /paired \? t\.resetPairedNote/);
  const en = readFileSync('ui/i18n.ts', 'utf8');
  const zh = readFileSync('ui/i18n-zh.ts', 'utf8');
  assert.match(en, /resetTitle: 'Start over'/);
  assert.match(zh, /resetTitle: '重新開始'/);
});
