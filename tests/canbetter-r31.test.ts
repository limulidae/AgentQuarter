import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import { classifyApiFailure } from '../server/adapters.js';
import { classifyCliFailure, runCli } from '../quarterd/runner.js';
import {
  connectService,
  demoteServiceVerified,
  markServiceVerified,
  serviceStatuses,
  testService,
} from '../server/services.js';
import { createTask, runTask } from '../server/dispatch.js';

/**
 * Round 31 (can-it-be-better): a dispatch-time failure that proves the
 * service itself can no longer run — API 401, 402 / insufficient_quota,
 * a CLI saying sign-in is rejected or the usage limit is hit — never
 * demoted the "verified working" label; only a failed Test or an
 * uninstall did. Now structured failureKind demotes on unambiguous
 * evidence only (never 403, a general 429, timeouts, or model
 * errors), the card shows when proof last arrived / why it was
 * demoted, and the next real success re-verifies.
 */

function makeWorld(): { store: Store; config: AppConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r31-'));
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

test('r31: API failure classification demotes only on unambiguous evidence', () => {
  assert.equal(classifyApiFailure(401, '{"error":{"code":"invalid_api_key"}}'), 'auth');
  assert.equal(classifyApiFailure(402, 'payment required'), 'quota');
  // OpenAI reports exhausted quota as 429 + insufficient_quota: demotes.
  assert.equal(
    classifyApiFailure(
      429,
      '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
    ),
    'quota',
  );
  assert.equal(classifyApiFailure(429, '{"error":{"message":"Insufficient balance"}}'), 'quota');
  // A general rate limit, a 403, a model error, a 5xx: never demote.
  assert.equal(classifyApiFailure(429, '{"error":{"code":"rate_limit_exceeded"}}'), undefined);
  assert.equal(classifyApiFailure(403, '{"error":{"message":"forbidden"}}'), undefined);
  assert.equal(classifyApiFailure(404, '{"error":{"code":"model_not_found"}}'), undefined);
  assert.equal(classifyApiFailure(500, 'internal error'), undefined);
});

test('r31: CLI failure classification is narrow; work product cannot demote', async () => {
  assert.equal(classifyCliFailure('Invalid API key · Please run /login'), 'auth');
  assert.equal(classifyCliFailure('Error: authentication required'), 'auth');
  assert.equal(classifyCliFailure("You've hit your session limit · resets 3pm"), 'quota');
  assert.equal(classifyCliFailure('usage limit reached'), 'quota');
  assert.equal(classifyCliFailure('429 rate limit, try again later'), undefined);
  assert.equal(classifyCliFailure('permission denied writing file'), undefined);
  assert.equal(classifyCliFailure('model not found: xyz'), undefined);
  assert.equal(classifyCliFailure('the server is overloaded'), undefined);

  const { dir } = makeWorld();
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const authFail = join(bin, 'authfail');
  writeFileSync(authFail, '#!/bin/sh\necho "Invalid API key" >&2\nexit 1\n');
  chmodSync(authFail, 0o755);
  const r1 = await runCli(
    { command: authFail, args: [], timeoutMs: 5000 },
    { prompt: 'hi', model: '', cwd: dir, employee: 'Test' },
  );
  assert.equal(r1.ok, false);
  assert.equal(r1.failureKind, 'auth');

  // A long work product that merely mentions the phrase, with a generic
  // stderr, is not evidence about the service.
  const chatty = join(bin, 'chatty');
  writeFileSync(
    chatty,
    `#!/bin/sh\nprintf '%s' "${'analysis of invalid api key handling '.repeat(30)}"\necho "boom" >&2\nexit 1\n`,
  );
  chmodSync(chatty, 0o755);
  const r2 = await runCli(
    { command: chatty, args: [], timeoutMs: 5000 },
    { prompt: 'hi', model: '', cwd: dir, employee: 'Test' },
  );
  assert.equal(r2.ok, false);
  assert.equal(r2.failureKind, undefined);
});

test('r31: demotion is visible in status, audits once, success re-verifies', async () => {
  const { store, config, dir } = makeWorld();
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const claude = join(bin, 'claude');
  writeFileSync(claude, '#!/bin/sh\necho "1.2.3 (fake)"\n');
  chmodSync(claude, 0o755);
  config.adapters = { 'claude-code': { command: claude, args: [], timeoutMs: 1000 } };
  await connectService(store, config, { id: 'claude-code' });
  markServiceVerified(config, 'svc-claude-code');
  let info = (await serviceStatuses(config, store.state)).services.find((s) => s.id === 'claude-code')!;
  assert.equal(info.status, 'verified');
  assert.ok(info.verifiedAt, 'freshness date is exposed for the card');

  const name = demoteServiceVerified(config, 'svc-claude-code', 'quota');
  assert.equal(name, 'Claude Code');
  info = (await serviceStatuses(config, store.state)).services.find((s) => s.id === 'claude-code')!;
  assert.equal(info.status, 'test-failed');
  assert.equal(info.demotedReason, 'quota');
  assert.ok(info.demotedAt);
  assert.equal(info.verifiedAt, undefined);

  // Repeated failures while already demoted stay quiet (no audit spam).
  assert.equal(demoteServiceVerified(config, 'svc-claude-code', 'quota'), null);

  // The CLI Test only probes sign-in and spends no quota: passing it
  // must not restore "verified" after the allowance ran out.
  const tested = await testService(config, { id: 'claude-code' });
  assert.equal(tested.ok, true);
  info = (await serviceStatuses(config, store.state)).services.find((s) => s.id === 'claude-code')!;
  assert.equal(info.status, 'test-failed');
  assert.equal(info.demotedReason, 'quota');

  // A real task success re-verifies and clears the demotion.
  markServiceVerified(config, 'svc-claude-code');
  info = (await serviceStatuses(config, store.state)).services.find((s) => s.id === 'claude-code')!;
  assert.equal(info.status, 'verified');
  assert.equal(info.demotedReason, undefined);
});

test('r31: dispatch 401 demotes + audits; 403/429 do not; success re-verifies', async () => {
  const { store, config } = makeWorld();
  let mode: 'auth' | 'forbidden' | 'ratelimit' | 'ok' = 'auth';
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (mode === 'ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: 'Done.\nAQ_STATUS: {"status": "complete", "nextStep": ""}',
                },
              },
            ],
          }),
        );
      } else if (mode === 'auth') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":{"code":"invalid_api_key"}}');
      } else if (mode === 'forbidden') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"forbidden"}}');
      } else {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end('{"error":{"code":"rate_limit_exceeded"}}');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    await connectService(store, config, {
      id: 'custom',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'llama3',
    });
    markServiceVerified(config, 'svc-custom');
    const employee = store.state.employees[0];
    const dispatch = async (title: string) => {
      const task = createTask(store, config, {
        title,
        prompt: title,
        employeeId: employee.id,
        outward: false,
        confidential: false,
        modelOverrideId: 'svc-custom',
        source: 'manual',
        routineId: null,
      });
      await runTask(store, config, task.id);
      return store.state.tasks.find((t) => t.id === task.id)!;
    };
    const statusOf = async () =>
      (await serviceStatuses(config, store.state)).services.find((s) => s.id === 'custom')!;

    // 401: demoted, reason visible, exactly one audit entry.
    await dispatch('first');
    let info = await statusOf();
    assert.equal(info.status, 'test-failed');
    assert.equal(info.demotedReason, 'auth');
    const demotions = () => store.state.audit.filter((a) => a.action === 'service.verified_demoted').length;
    assert.equal(demotions(), 1);
    await dispatch('second');
    assert.equal(demotions(), 1, 'already demoted: no repeat audit');

    // Success re-verifies.
    mode = 'ok';
    await dispatch('third');
    info = await statusOf();
    assert.equal(info.status, 'verified');
    assert.ok(info.verifiedAt);

    // 403 and a general 429 never demote.
    mode = 'forbidden';
    await dispatch('fourth');
    assert.equal((await statusOf()).status, 'verified');
    mode = 'ratelimit';
    await dispatch('fifth');
    assert.equal((await statusOf()).status, 'verified');
    assert.equal(demotions(), 1);
  } finally {
    server.close();
  }
});
