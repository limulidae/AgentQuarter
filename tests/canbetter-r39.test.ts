import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mockBrain, QuarterdClient } from '../quarterd/client.js';
import { QuarterdDaemon } from '../quarterd/daemon.js';

/**
 * Round 39 (security leftovers from the round-37 audit):
 * #3 local-only / outward-policy revocation stops in-flight remote
 *    work and reaches the tunnel even when brains did not change.
 * #4 one boss approval cannot be replayed for a second outward run
 *    at the same round (later continuation rounds stay allowed).
 * #6 remote-originated runs are concurrency-capped on the host.
 * #7 two quarterd started at once cannot both win: atomic lock.
 */

function remoteClient(overrides: Record<string, unknown> = {}): QuarterdClient {
  return new QuarterdClient({
    mode: 'remote',
    registration: { serverName: 'Fake office', url: 'ws://127.0.0.1:1/quarterd', token: 'x' },
    hostId: 'test-host',
    brains: { demo: mockBrain },
    allowOutward: true,
    log: () => undefined,
    ...overrides,
  } as never);
}

test('r39 #6: remote tasks are concurrency-capped on the host', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const client = remoteClient({
    maxConcurrentRemote: 2,
    brains: {
      demo: async () => {
        await gate;
        return { ok: true, output: 'done', error: null };
      },
    },
  });
  const task = (id: string) =>
    client.handleRemoteTask({ type: 'task', taskId: id, brain: 'demo', prompt: 'hi' });
  const first = task('t1');
  const second = task('t2');
  const third = await task('t3');
  assert.equal(third.ok, false);
  assert.match(String(third.error), /already running 2 remote tasks/);
  release();
  assert.equal((await first).ok, true);
  assert.equal((await second).ok, true);
  // A slot freed up: the next remote task runs.
  assert.equal((await task('t4')).ok, true);
});

test('r39 #4: a boss approval cannot be replayed at the same round', async () => {
  const client = remoteClient();
  const outward = (round: number) =>
    client.handleRemoteTask({
      type: 'task',
      taskId: `wire-${round}-${Math.random()}`,
      brain: 'demo',
      prompt: 'send the approved mail',
      outward: true,
      approvalId: 'task:abc',
      continuation: { round, maxRounds: 5, cancelKey: 'abc' },
    });
  assert.equal((await outward(1)).ok, true, 'first approved outward run executes');
  const replay = await outward(1);
  assert.equal(replay.ok, false, 'same approval + same round is a replay');
  assert.match(String(replay.error), /already used/);
  assert.equal((await outward(2)).ok, true, 'next round of the approved task still runs');
});

test('r39 #7: a second quarterd on the same data dir cannot start; stale lock is taken over', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-r39-lock-'));
  const first = new QuarterdDaemon({ dataDir, forceLocalOnly: true, log: () => undefined });
  await first.start();
  try {
    const second = new QuarterdDaemon({ dataDir, forceLocalOnly: true, log: () => undefined });
    await assert.rejects(() => second.start(), /already running/);
  } finally {
    await first.stop();
  }
  // Lock left behind by a dead pid: the next daemon takes over.
  writeFileSync(join(dataDir, 'quarterd.lock'), '999999\n');
  const third = new QuarterdDaemon({ dataDir, forceLocalOnly: true, log: () => undefined });
  await third.start();
  await third.stop();
});

test('r39 #3: configure pushes outward policy to the tunnel even when brains are unchanged', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-r39-policy-'));
  const daemon = new QuarterdDaemon({
    dataDir,
    forceLocalOnly: true,
    allowOutward: true,
    log: () => undefined,
  });
  const policies: boolean[] = [];
  const internals = daemon as unknown as {
    tunnel: { updatePolicy: (brains: unknown, allowOutward: boolean) => void } | null;
    onMessage: (message: unknown, send: (m: unknown) => void) => Promise<void>;
  };
  internals.tunnel = {
    updatePolicy: (_brains, allowOutward) => policies.push(allowOutward),
  };
  await internals.onMessage({ type: 'configure', id: 1, brains: [], allowOutward: false }, () => undefined);
  assert.deepEqual(policies, [false], 'tunnel learned outward is off without a brain change');
});

test('r39 #3: switching to local-only stops a remote run already in flight', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-r39-kill-'));
  const sleeper = join(dataDir, 'sleep.mjs');
  writeFileSync(sleeper, 'setTimeout(() => console.log("finished sleeping"), 30_000);\n');
  const daemon = new QuarterdDaemon({
    dataDir,
    forceLocalOnly: true,
    log: () => undefined,
    customBrains: [
      {
        id: 'sleeper',
        adapter: 'claude-code',
        remote: true,
        executeTemplate: { command: process.execPath, args: [sleeper], timeoutMs: 60_000 },
        draftTemplate: null,
      },
    ],
  });
  const internals = daemon as unknown as {
    tunnelBrains: () => Record<
      string,
      (task: unknown) => Promise<{ ok: boolean; output: string; error: string | null }>
    >;
    onMessage: (message: unknown, send: (m: unknown) => void) => Promise<void>;
  };
  const run = internals.tunnelBrains()['sleeper']({
    type: 'task',
    taskId: 'remote-1',
    brain: 'sleeper',
    prompt: 'long job',
  });
  // Let the CLI child actually spawn before revoking.
  await new Promise((r) => setTimeout(r, 700));
  await internals.onMessage({ type: 'local-only', id: 2 }, () => undefined);
  const result = await Promise.race([
    run,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('remote run kept going after local-only')), 10_000),
    ),
  ]);
  assert.equal(result.ok, false, 'in-flight remote run was stopped, not left to finish');
  assert.doesNotMatch(result.output, /finished sleeping/);
});

test('r39 #6: remote task starts are rate-capped per minute', async () => {
  const client = remoteClient({ maxRemoteStartsPerMinute: 2 });
  const task = (id: string) =>
    client.handleRemoteTask({ type: 'task', taskId: id, brain: 'demo', prompt: 'hi' });
  assert.equal((await task('r1')).ok, true);
  assert.equal((await task('r2')).ok, true);
  const third = await task('r3');
  assert.equal(third.ok, false);
  assert.match(String(third.error), /in the last minute/);
});
