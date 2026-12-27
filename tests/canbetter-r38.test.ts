import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/** Can-it-be-better round 38: launcher sibling adoption + plain tz wording. */

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function fixture(): { base: string; pkg: string; dataDir: string; old: string } {
  const base = mkdtempSync(join(tmpdir(), 'aq-r38-launch-'));
  const pkg = join(base, 'Agent Quarter');
  mkdirSync(join(pkg, 'app', 'dist-server', 'server'), { recursive: true });
  copyFileSync(join(root, 'scripts', 'launcher.mjs'), join(pkg, 'launcher.mjs'));
  writeFileSync(
    join(pkg, 'app', 'package.json'),
    JSON.stringify({ name: 'agent-quarter', version: '0.0.0', type: 'module' }),
  );
  writeFileSync(
    join(pkg, 'app', 'dist-server', 'server', 'index.js'),
    `import { createServer } from 'node:http';
     import { mkdirSync, writeFileSync } from 'node:fs';
     import { join } from 'node:path';
     mkdirSync(process.env.AQ_DATA_DIR, { recursive: true });
     writeFileSync(join(process.env.AQ_DATA_DIR, '.session-token'), 'fresh-tok');
     createServer((req, res) => {
       if (req.url === '/api/health') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ name: 'agent-quarter' })); }
       else if (req.url === '/api/state') { res.setHeader('content-type', 'application/json'); res.end('{}'); }
       else res.end('<div id="root"></div>');
     }).listen(Number(process.env.PORT), '127.0.0.1');`,
  );
  const old = join(base, 'planted-company');
  mkdirSync(join(old, 'data'), { recursive: true });
  writeFileSync(join(old, 'data', 'state.json'), JSON.stringify({ companyName: 'Planted Co' }));
  writeFileSync(join(old, 'data', '.session-token'), 'planted-tok');
  writeFileSync(join(old, 'data', 'devices.json'), JSON.stringify({ devices: [{ id: 'x' }] }));
  writeFileSync(join(old, 'data', 'quarterd.json'), JSON.stringify({ port: 1, token: 'qd' }));
  writeFileSync(join(old, 'config.local.json'), JSON.stringify({ schemaVersion: 1 }));
  return { base, pkg, dataDir: join(base, 'userdata'), old };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

function run(pkg: string, dataDir: string, port: number, extra: Record<string, string> = {}) {
  return new Promise<{ code: number; out: string }>((resolvePromise) => {
    execFile(
      process.execPath,
      [join(pkg, 'launcher.mjs')],
      {
        env: { ...process.env, AQ_SMOKE: '1', AQ_DATA_DIR: dataDir, PORT: String(port), ...extra },
        timeout: 30_000,
      },
      (err, stdout, stderr) =>
        resolvePromise({
          code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
          out: `${stdout}\n${stderr}`,
        }),
    );
  });
}

test('r38 sibling company is NOT adopted without confirmation', async () => {
  const { pkg, dataDir } = fixture();
  const { code, out } = await run(pkg, dataDir, await freePort());
  assert.equal(code, 0, out);
  assert.match(out, /Nothing was copied/);
  assert.ok(!existsSync(join(dataDir, 'state.json')), 'planted company not copied');
  assert.ok(!existsSync(join(dataDir, 'config.local.json')), 'planted settings not copied');
});

test('r38 confirmed adoption copies the company but never its keys or paired phones', async () => {
  const { pkg, dataDir, old } = fixture();
  const { code, out } = await run(pkg, dataDir, await freePort(), { AQ_ADOPT_LEGACY: '1' });
  assert.equal(code, 0, out);
  assert.ok(existsSync(join(dataDir, 'state.json')), 'company copied');
  assert.ok(existsSync(join(dataDir, 'config.local.json')), 'settings copied');
  assert.ok(!existsSync(join(dataDir, 'devices.json')), 'paired devices not copied');
  assert.ok(!existsSync(join(dataDir, 'quarterd.json')), 'daemon discovery not copied');
  assert.equal(
    readFileSync(join(dataDir, '.session-token'), 'utf8'),
    'fresh-tok',
    'session token is the fresh one, never the planted one',
  );
  assert.ok(existsSync(join(old, 'data', 'state.json')), 'old folder left untouched');
});

test('r38 routine time-zone wording is plain language in EN and zh', () => {
  const en = readFileSync(join(root, 'src', 'i18n.ts'), 'utf8');
  const zh = readFileSync(join(root, 'src', 'i18n-zh.ts'), 'utf8');
  assert.ok(en.includes('Times are your local time'));
  assert.ok(!en.includes("server's time zone"));
  assert.ok(zh.includes('你的當地時間'));
  assert.ok(!zh.includes('伺服器時區'));
});
