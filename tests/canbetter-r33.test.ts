import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { startTestServer, type TestServer } from './server-harness.js';

/**
 * Round 33 (can-it-be-better, GUI + security): the company backup was
 * master-only, but a paired phone could bulk-download the entire task
 * history (every prompt, draft and result, archived included) and the
 * whole audit log in one file — the most sensitive content in the
 * office. Bulk export is master-only now; reading/searching in the
 * office stays an everyday paired power, and the page knows it is
 * paired (welcome) so the buttons explain instead of answering 403.
 * GUI: phone task toolbar controls were clipped at the right edge
 * (min-width beat flex-basis), and the architect FAB sat on the last
 * lines of desktop pages.
 */

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

async function pairDevice(server: TestServer, name: string): Promise<string> {
  const start = await server.api('/api/pairing/start', { method: 'POST', body: '{}' });
  assert.equal(start.status, 200);
  const { code } = (await start.json()) as { code: string };
  const claim = await fetch(`${server.base}/api/pairing/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, deviceName: name }),
  });
  assert.equal(claim.status, 200);
  return (claim.headers.get('set-cookie') ?? '').split(';')[0];
}

test('r33: a paired device cannot bulk-download task history or the audit log', async () => {
  const server = await startTestServer();
  try {
    const cookie = await pairDevice(server, 'Phone');
    for (const path of [
      '/api/tasks/export?format=json',
      '/api/tasks/export?format=csv',
      '/api/audit/export?format=json',
      '/api/audit/export?format=csv',
    ]) {
      const res = await fetch(`${server.base}${path}`, { headers: { cookie } });
      assert.equal(res.status, 403, path);
      const body = (await res.json()) as { error: string };
      assert.match(body.error, /master key/);
      assert.match(body.error, /主鑰匙/);
    }
    // Everyday powers stay: read state, search tasks and the log.
    for (const path of ['/api/state', '/api/tasks?q=x', '/api/audit?q=x']) {
      const res = await fetch(`${server.base}${path}`, { headers: { cookie } });
      assert.equal(res.status, 200, path);
    }
    // Welcome tells the page it is paired (and only about itself).
    const welcome = (await (await fetch(`${server.base}/api/welcome`, { headers: { cookie } })).json()) as {
      signedIn: boolean;
      paired: boolean;
    };
    assert.equal(welcome.signedIn, true);
    assert.equal(welcome.paired, true);
    const masterWelcome = (await (await server.api('/api/welcome')).json()) as {
      paired: boolean;
    };
    assert.equal(masterWelcome.paired, false);

    // Setup status reaches the phone reduced (demo honesty), but
    // setup writes and credential details stay master-only.
    const statusRes = await fetch(`${server.base}/api/setup/status`, { headers: { cookie } });
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as Record<string, unknown>;
    assert.equal(typeof status.demo, 'boolean');
    for (const field of ['provider', 'model', 'baseUrl', 'cliKind', 'keyMasked']) {
      assert.ok(!(field in status), `paired status must not carry ${field}`);
    }
    const save = await fetch(`${server.base}/api/setup/save`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(save.status, 403);

    // The master key still downloads both.
    for (const path of ['/api/tasks/export?format=json', '/api/audit/export?format=csv']) {
      const res = await server.api(path);
      assert.equal(res.status, 200, path);
    }
  } finally {
    await server.close();
  }
});

test('r33: download buttons explain on paired devices, EN+zh', () => {
  const app = read('src/App.tsx');
  assert.match(app, /paired \|\| downloading !== null/);
  assert.match(app, /paired \|\| auditDownloading !== null/);
  assert.match(app, /t\.downloadMasterOnly/);
  assert.match(read('src/i18n.ts'), /downloadMasterOnly:/);
  assert.match(read('src/i18n-zh.ts'), /downloadMasterOnly:/);
});

test('r33: phone toolbar controls can shrink; desktop reserves FAB room', () => {
  const css = read('src/styles.css');
  const mobile =
    /@media \(max-width: 760px\) \{\s*\.panel-head \.search-input,\s*\.panel-head select \{([^}]*)\}/.exec(
      css,
    );
  assert.ok(mobile, 'mobile panel-head rule exists');
  assert.match(mobile[1], /min-width: 0/);
  assert.match(css, /\.app \{\n(?:[^}]*\n)*?\s*padding: 10px 18px 96px;/);
});
