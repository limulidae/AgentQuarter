/**
 * Real Paseo daemon smoke (not in the default test suite):
 *   node tests/paseo-smoke.mjs
 * Starts the bundled @getpaseo/cli daemon with an isolated home the
 * same way server/paseoExecutor.ts does (loopback free port,
 * generated password, relay off, ACP grok/gemini registration with
 * labels), waits for /api/health, connects the SDK, prints the
 * provider snapshot, then stops the daemon. No agent task runs, so
 * no subscription quota is spent.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cliBin = join(dirname(require.resolve('@getpaseo/cli/package.json')), 'bin', 'paseo');
const { createPaseoClient } = await import('@getpaseo/client');

const dataDir = mkdtempSync(join(tmpdir(), 'aq-paseo-smoke-'));
const home = join(dataDir, 'paseo');
mkdirSync(home, { recursive: true, mode: 0o700 });
writeFileSync(
  join(home, 'config.json'),
  `${JSON.stringify(
    {
      agents: {
        providers: {
          grok: { extends: 'acp', label: 'Grok Build', command: ['grok', 'acp'] },
          gemini: { extends: 'acp', label: 'Gemini CLI', command: ['gemini', '--acp'] },
        },
      },
    },
    null,
    2,
  )}\n`,
  { mode: 0o600 },
);

const port = await new Promise((resolvePromise, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close(() => resolvePromise(address.port));
  });
});
const password = `smoke-${Math.random().toString(36).slice(2)}-${Date.now()}`;
const child = spawn(process.execPath, [cliBin, 'daemon', 'run', '--home', home], {
  cwd: root,
  env: {
    ...process.env,
    PASEO_LISTEN: `127.0.0.1:${port}`,
    PASEO_PASSWORD: password,
    PASEO_RELAY_ENABLED: 'false',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: process.platform !== 'win32',
});
let log = '';
child.stdout.on('data', (chunk) => (log += chunk));
child.stderr.on('data', (chunk) => (log += chunk));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let client;
try {
  const deadline = Date.now() + 30_000;
  let healthy = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1500),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.status === 'ok') {
        healthy = true;
        break;
      }
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  if (!healthy) throw new Error(`daemon did not become healthy.\n${log.slice(-2000)}`);
  console.log(`health ok on 127.0.0.1:${port}`);

  client = createPaseoClient({ url: `ws://127.0.0.1:${port}/ws`, password });
  await client.connect();
  const snapshot = await Promise.race([
    client.providers.snapshot(),
    sleep(8000).then(() => {
      throw new Error('provider snapshot timed out');
    }),
  ]);
  const entries = snapshot.entries ?? [];
  for (const entry of entries) {
    console.log(
      `provider ${entry.provider}: ${entry.status}` +
        `${entry.defaultModeId ? ` defaultMode=${entry.defaultModeId}` : ''}` +
        `${entry.error ? ` error=${entry.error}` : ''}`,
    );
  }
  if (!entries.length) throw new Error('provider snapshot was empty');
  console.log(`smoke ok: ${entries.length} providers`);
} finally {
  await client?.close().catch(() => undefined);
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  } else {
    child.kill('SIGTERM');
  }
  await Promise.race([
    new Promise((r) => child.once('exit', r)),
    sleep(5000).then(() => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }),
  ]);
  rmSync(dataDir, { recursive: true, force: true });
}
