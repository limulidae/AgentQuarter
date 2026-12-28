import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AppConfig } from '../server/config.js';
import {
  PASEO_PROVIDER_BY_ADAPTER,
  PASEO_VERSION,
  PaseoExecutor,
  draftPolicyFor,
  paseoProviderFor,
  planModeFrom,
  timelineText,
  type PaseoAgentHandleLike,
  type PaseoSdk,
  type PaseoWaitResult,
} from '../server/paseoExecutor.js';

/**
 * Paseo executor unit tests with a fake SDK + fake daemon spawn:
 * provider mapping, draft policy per adapter, env stripping, status
 * errors, session resume/fresh-agent, cancel/timeout/permission.
 * No real daemon or provider runs here (tests/paseo-smoke.mjs is the
 * real-daemon smoke, outside the default suite).
 */

function makeConfig(over: Partial<AppConfig> = {}): AppConfig {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-paseo-'));
  return {
    port: 0,
    token: '',
    dataDir,
    configPath: join(dataDir, 'config.local.json'),
    workspaces: [dataDir],
    adapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
    services: {},
    ...over,
  } as AppConfig;
}

interface FakeWorld {
  executor: PaseoExecutor;
  created: Record<string, unknown>[];
  sent: { id: string; text: string }[];
  cancelled: string[];
  deleted: string[];
  spawns: { command: string; args: string[]; env: NodeJS.ProcessEnv }[];
  setWait: (result: PaseoWaitResult) => void;
  setWaitQueue: (results: PaseoWaitResult[]) => void;
  hangWaitUntilCancel: () => void;
  permissionResponses: { agentId: string; requestId: string; behavior: string }[];
  relayPatches: boolean[];
  orphanStops: string[];
  setModes: (modes: { id: string; label?: string; isUnattended?: boolean }[] | undefined) => void;
  setRefSendError: (message: string | null) => void;
}

function fakeWorld(
  config: AppConfig,
  options: { existingDaemon?: boolean; healthy?: boolean; binExists?: boolean } = {},
): FakeWorld {
  const created: Record<string, unknown>[] = [];
  const sent: { id: string; text: string }[] = [];
  const cancelled: string[] = [];
  const deleted: string[] = [];
  const spawns: FakeWorld['spawns'] = [];
  let wait: PaseoWaitResult = { status: 'idle', error: null, lastMessage: 'done' };
  let waitQueue: PaseoWaitResult[] = [];
  let waitGate: (() => void) | null = null;
  const permissionResponses: FakeWorld['permissionResponses'] = [];
  const relayPatches: boolean[] = [];
  const orphanStops: string[] = [];
  let relayOn = false;
  let modes: { id: string; label?: string; isUnattended?: boolean }[] | undefined;
  let refSendError: string | null = null;
  let seq = 0;

  const handle = (id: string): PaseoAgentHandleLike => ({
    id,
    waitForFinish: async () => {
      if (waitGate)
        await new Promise<void>((r) => {
          waitGate = r;
        });
      return waitQueue.shift() ?? wait;
    },
    send: async (text: string) => {
      if (refSendError) throw new Error(refSendError);
      sent.push({ id, text });
    },
    timeline: { refetch: async () => ({ items: [] }) },
  });

  const sdk: PaseoSdk = {
    createClient: () => ({
      connect: async () => undefined,
      close: async () => undefined,
      agents: {
        create: async (opts) => {
          created.push(opts);
          seq += 1;
          return handle(`agent-${seq}`);
        },
        ref: (id) => handle(id),
      },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: 'claude',
              status: 'ready',
              models: [{ id: 'opus' }, { id: 'sonnet', isDefault: true }],
            },
            { provider: 'grok', status: 'unavailable', error: 'not installed' },
          ],
        }),
        listModes: async () => (modes ? { modes } : { error: 'Provider is not available' }),
        listModels: async () => ({}),
        diagnostic: async () => ({}),
      },
    }),
    createDaemonClient: () => ({
      connect: async () => undefined,
      close: async () => undefined,
      cancelAgent: async (id) => {
        cancelled.push(id);
        waitGate?.();
        waitGate = null;
      },
      deleteAgent: async (id) => {
        deleted.push(id);
      },
      respondToPermission: async (agentId, requestId, response) => {
        permissionResponses.push({ agentId, requestId, behavior: response.behavior });
      },
      patchDaemonConfig: async (config) => {
        relayPatches.push(config.relay.enabled);
        relayOn = config.relay.enabled;
        return { config: { relay: { enabled: relayOn } } };
      },
      getDaemonPairingOffer: async () => ({
        url: 'https://app.paseo.sh/#offer=test-offer',
        relayEnabled: relayOn,
      }),
    }),
  };

  const executor = new PaseoExecutor({
    sdk,
    spawnDaemon: (command, args, env) => {
      spawns.push({ command, args, env });
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = undefined;
      child.exitCode = null;
      child.signalCode = null;
      if (options.healthy === false) {
        setTimeout(() => child.emit('exit', 1), 10);
      }
      return child as unknown as ChildProcess;
    },
    stopOrphanDaemon: async (_bin, home) => {
      orphanStops.push(home);
    },
    fetchHealth: async (port) =>
      port === 6767 ? options.existingDaemon === true : options.healthy !== false,
    paseoCliBin: () => (options.binExists === false ? '/nonexistent/paseo' : process.execPath),
  });
  executor.bind(config);
  return {
    executor,
    created,
    sent,
    cancelled,
    deleted,
    spawns,
    setWait: (r) => {
      wait = r;
    },
    setWaitQueue: (results) => {
      waitQueue = [...results];
    },
    hangWaitUntilCancel: () => {
      waitGate = () => undefined;
    },
    permissionResponses,
    relayPatches,
    orphanStops,
    setModes: (m) => {
      modes = m;
    },
    setRefSendError: (m) => {
      refSendError = m;
    },
  };
}

const runInput = {
  adapter: 'claude-code' as const,
  model: 'opus',
  prompt: 'do it',
  cwd: '/tmp',
  phase: 'execute' as const,
  employeeName: 'Finn',
  taskId: 'task-1',
  sessionEligible: true,
};

test('provider mapping covers every CLI adapter; mock/API stay in main', () => {
  assert.deepEqual(PASEO_PROVIDER_BY_ADAPTER, {
    'claude-code': 'claude',
    codex: 'codex',
    copilot: 'copilot',
    opencode: 'opencode',
    antigravity: 'antigravity',
    'muse-code': 'muse',
    grok: 'grok',
    cursor: 'grok',
    gemini: 'gemini',
  });
  assert.equal(paseoProviderFor('mock'), null);
  assert.equal(paseoProviderFor('openai-compatible'), null);
  assert.equal(PASEO_VERSION, '0.22.4');
});

test('draft policy: claude plan + disallowed write/bash/web + secret paths', () => {
  const plan = draftPolicyFor('claude-code', undefined, {});
  assert.equal(plan.kind, 'restricted');
  if (plan.kind !== 'restricted') return;
  assert.equal(plan.policy.modeId, 'plan');
  const denied = plan.policy.options?.disallowedTools as string[];
  for (const tool of ['Edit', 'Write', 'NotebookEdit', 'Bash', 'WebFetch', 'WebSearch']) {
    assert.ok(denied.includes(tool), tool);
  }
  assert.ok(denied.some((d) => d.startsWith('Read(') && d.includes('.env')));
  assert.equal(plan.policy.toolPolicy.unmatched, 'deny');
  assert.deepEqual(
    plan.policy.toolPolicy.preapproved.map((t) => t.name),
    ['Read', 'Grep', 'Glob'],
  );
  // Owner read-only list: Bash(...) entries are never preapproved.
  const custom = draftPolicyFor('claude-code', undefined, {
    readOnlyTools: ['Read', 'Bash(git status)'],
  });
  assert.equal(custom.kind, 'restricted');
  if (custom.kind === 'restricted') {
    assert.deepEqual(
      custom.policy.toolPolicy.preapproved.map((t) => t.name),
      ['Read'],
    );
  }
});

test('draft policy: codex read-only sandbox, opencode plan + permission deny', () => {
  const codex = draftPolicyFor('codex', undefined, {});
  assert.equal(codex.kind, 'restricted');
  if (codex.kind === 'restricted') {
    assert.equal(codex.policy.options?.sandbox_mode, 'read-only');
    assert.equal(codex.policy.options?.approval_policy, 'never');
    assert.equal(codex.policy.options?.web_search, 'disabled');
    assert.deepEqual(codex.policy.toolPolicy.preapproved, []);
    assert.equal(codex.policy.toolPolicy.unmatched, 'deny');
  }
  const opencode = draftPolicyFor('opencode', undefined, {});
  assert.equal(opencode.kind, 'restricted');
  if (opencode.kind === 'restricted') {
    assert.equal(opencode.policy.modeId, 'plan');
    const permission = opencode.policy.options?.permission as Record<string, string>;
    assert.equal(permission.edit, 'deny');
    assert.equal(permission.bash, 'deny');
    assert.equal(permission.webfetch, 'deny');
  }
});

test('draft policy: mode-required adapters blocked without plan mode, restricted with one', () => {
  for (const adapter of ['copilot', 'antigravity', 'muse-code', 'grok', 'cursor', 'gemini'] as const) {
    const blocked = draftPolicyFor(adapter, [{ id: 'default' }, { id: 'full-access' }], {});
    assert.equal(blocked.kind, 'blocked', adapter);
    if (blocked.kind === 'blocked') assert.match(blocked.error, /act before approval/);
    const noModes = draftPolicyFor(adapter, undefined, {});
    assert.equal(noModes.kind, 'blocked', `${adapter} unknown modes blocked`);
    const restricted = draftPolicyFor(adapter, [{ id: 'default' }, { id: 'plan' }], {});
    assert.equal(restricted.kind, 'restricted', adapter);
    if (restricted.kind === 'restricted') {
      assert.equal(restricted.policy.modeId, 'plan');
      assert.equal(restricted.policy.toolPolicy.unmatched, 'deny');
    }
    const acked = draftPolicyFor(adapter, undefined, { acknowledged: true });
    assert.equal(acked.kind, 'acknowledged', adapter);
  }
  assert.equal(planModeFrom([{ id: 'auto-review' }]), null, 'auto-review is not a draft mode');
  assert.equal(planModeFrom([{ id: 'ask-before-edits' }]), 'ask-before-edits');
});

test('start: isolated home, loopback, relay off, secret-stripped env, password 0600', async () => {
  const config = makeConfig();
  const world = fakeWorld(config, { existingDaemon: true });
  process.env.AQ_TEST_SECRET_TOKEN = 'should-not-leak';
  process.env.AQ_TOKEN = 'should-not-leak';
  try {
    const status = await world.executor.start();
    assert.equal(status.state, 'running');
    assert.equal(status.version, PASEO_VERSION);
    assert.equal(status.relayEnabled, false);
    assert.equal(status.existingDaemon.detected, true, 'own daemon reported, not adopted');
    assert.equal(world.spawns.length, 1);
    const spawn = world.spawns[0];
    assert.equal(spawn.command, process.execPath);
    assert.deepEqual(spawn.args.slice(1), ['daemon', 'run', '--home', join(config.dataDir, 'paseo')]);
    assert.match(String(spawn.env.PASEO_LISTEN), /^127\.0\.0\.1:\d+$/);
    assert.equal(spawn.env.PASEO_RELAY_ENABLED, undefined, 'env must not make relay immutable');
    assert.ok(String(spawn.env.PASEO_PASSWORD).length >= 16);
    assert.equal(spawn.env.AQ_TEST_SECRET_TOKEN, undefined);
    assert.equal(spawn.env.AQ_TOKEN, undefined);
    const passwordFile = join(config.dataDir, 'paseo-password');
    assert.equal(readFileSync(passwordFile, 'utf8').trim(), spawn.env.PASEO_PASSWORD);
    if (process.platform !== 'win32') {
      assert.equal(statSync(passwordFile).mode & 0o777, 0o600);
    }
    // ACP registration carries the labels the real daemon requires.
    const homeConfig = JSON.parse(readFileSync(join(config.dataDir, 'paseo', 'config.json'), 'utf8')) as {
      agents: { providers: Record<string, { label: string; command: string[] }> };
    };
    assert.deepEqual(homeConfig.agents.providers.grok.command, ['grok', 'acp']);
    assert.equal(homeConfig.agents.providers.grok.label, 'Grok Build');
    assert.deepEqual(homeConfig.agents.providers.gemini.command, ['gemini', '--acp']);
    assert.equal(
      (homeConfig as { daemon?: { relay?: { enabled?: boolean } } }).daemon?.relay?.enabled,
      false,
      'relay persisted off by default in the daemon home',
    );
    assert.equal(homeConfig.agents.providers.gemini.label, 'Gemini CLI');
    assert.deepEqual(
      status.providers.map((p) => p.provider),
      ['claude', 'grok'],
    );
  } finally {
    delete process.env.AQ_TEST_SECRET_TOKEN;
    delete process.env.AQ_TOKEN;
    await world.executor.stop();
  }
});

test('start errors are plain: missing program, daemon exit, executor off', async () => {
  const missing = fakeWorld(makeConfig(), { binExists: false });
  const missingStatus = await missing.executor.start();
  assert.equal(missingStatus.state, 'error');
  assert.match(String(missingStatus.error), /missing from this install/);

  const dying = fakeWorld(makeConfig(), { healthy: false });
  const dyingStatus = await dying.executor.start();
  assert.equal(dyingStatus.state, 'error');
  assert.match(String(dyingStatus.error), /did not start/);

  process.env.AQ_EXECUTOR = 'off';
  try {
    const off = fakeWorld(makeConfig());
    const offStatus = await off.executor.start();
    assert.equal(offStatus.state, 'stopped');
    assert.match(String(offStatus.error), /switched off/);
    const run = await off.executor.run(runInput);
    assert.equal(run.ok, false, 'never fake success when off');
  } finally {
    delete process.env.AQ_EXECUTOR;
  }
});

test('run: execute creates session agent; resume sends to stored id; gone id recreates', async () => {
  const world = fakeWorld(makeConfig());
  await world.executor.start();
  const first = await world.executor.run(runInput);
  assert.equal(first.ok, true);
  assert.equal(first.session?.status, 'active');
  const agentId = first.session?.status === 'active' ? first.session.sessionId : '';
  assert.ok(agentId);
  const create = world.created[0] as {
    config: { provider: string };
    background: boolean;
    labels: Record<string, string>;
  };
  assert.equal(create.config.provider, 'claude/opus');
  assert.equal(create.background, false);
  assert.equal(create.labels['agent-quarter'], 'true');

  const resumed = await world.executor.run({ ...runInput, sessionAgentId: agentId });
  assert.equal(resumed.ok, true);
  assert.equal(world.created.length, 1, 'no new agent on resume');
  assert.deepEqual(world.sent, [{ id: agentId, text: 'do it' }]);

  world.setRefSendError('agent not found');
  const recreated = await world.executor.run({ ...runInput, sessionAgentId: 'gone-id' });
  assert.equal(recreated.ok, true);
  assert.equal(world.created.length, 2, 'fresh agent when stored id is gone');
  world.setRefSendError(null);
  await world.executor.stop();
});

test('run: empty model takes snapshot default; confidential runs in background', async () => {
  const world = fakeWorld(makeConfig());
  await world.executor.start();
  const result = await world.executor.run({
    ...runInput,
    model: '',
    confidential: true,
  });
  assert.equal(result.ok, true);
  const create = world.created[0] as { config: { provider: string }; background: boolean };
  assert.equal(create.config.provider, 'claude/sonnet', 'snapshot default model');
  assert.equal(create.background, true);
  // Unknown provider models: bare provider string.
  assert.equal(world.executor.providerModelString('codex', ''), 'codex');
  await world.executor.stop();
});

test('run: draft uses ephemeral restricted agent and deletes it; blocked draft runs nothing', async () => {
  const world = fakeWorld(makeConfig());
  await world.executor.start();
  const draft = await world.executor.run({
    ...runInput,
    phase: 'draft',
    sessionEligible: false,
    sessionAgentId: 'session-agent',
  });
  assert.equal(draft.ok, true);
  assert.equal(draft.session, undefined, 'draft never touches the session record');
  const create = world.created[0] as {
    config: { modeId?: string; toolPolicy?: { unmatched?: string } };
  };
  assert.equal(create.config.modeId, 'plan');
  assert.equal(create.config.toolPolicy?.unmatched, 'deny');
  assert.deepEqual(world.deleted, ['agent-1'], 'ephemeral draft agent deleted');

  // Antigravity with no plan mode listed: blocked before create.
  world.setModes([{ id: 'default' }, { id: 'full-access' }]);
  const blocked = await world.executor.run({
    ...runInput,
    adapter: 'antigravity',
    model: '',
    phase: 'draft',
    sessionEligible: false,
  });
  assert.equal(blocked.ok, false);
  assert.match(String(blocked.error), /Draft phase blocked for antigravity/);
  assert.equal(world.created.length, 1, 'nothing created for a blocked draft');

  world.setModes([{ id: 'plan' }]);
  const allowed = await world.executor.run({
    ...runInput,
    adapter: 'antigravity',
    model: 'gemini-test',
    phase: 'draft',
    sessionEligible: false,
  });
  assert.equal(allowed.ok, true);
  await world.executor.stop();
});

test('run: timeout and permission cancel the agent; empty output is failure', async () => {
  const world = fakeWorld(makeConfig());
  await world.executor.start();
  world.setWait({ status: 'timeout', error: null, lastMessage: 'partial' });
  const timedOut = await world.executor.run({ ...runInput, timeoutMs: 60_000 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.output, 'partial');
  assert.match(String(timedOut.error), /took too long/);
  assert.equal(world.cancelled.length, 1);

  // Execute permission with no answerable request: stopped plainly.
  world.setWait({ status: 'permission', error: null, lastMessage: null });
  const permission = await world.executor.run(runInput);
  assert.equal(permission.ok, false);
  assert.match(String(permission.error), /could not answer/);
  assert.equal(world.cancelled.length, 2);

  // Draft permission: never approved, nothing acted on.
  const draftPermission = await world.executor.run({
    ...runInput,
    phase: 'draft',
    sessionEligible: false,
  });
  assert.equal(draftPermission.ok, false);
  assert.match(String(draftPermission.error), /nothing was approved or acted on/);
  assert.deepEqual(world.permissionResponses, [], 'draft never auto-approves');

  world.setWait({ status: 'idle', error: null, lastMessage: '   ' });
  const empty = await world.executor.run(runInput);
  assert.equal(empty.ok, false);
  assert.match(String(empty.error), /without giving an answer/);

  world.setWait({ status: 'error', error: 'not logged in', lastMessage: null });
  const auth = await world.executor.run(runInput);
  assert.equal(auth.ok, false);
  assert.equal(auth.failureKind, 'auth');
  await world.executor.stop();
});

test('cancel/delete go through the daemon client', async () => {
  const world = fakeWorld(makeConfig());
  await world.executor.start();
  assert.equal(await world.executor.cancel('no-such-task'), 0);
  assert.equal(await world.executor.deleteAgent('agent-9'), true);
  assert.deepEqual(world.deleted, ['agent-9']);
  await world.executor.stop();
});

test('timelineText picks the last assistant text defensively', () => {
  assert.equal(
    timelineText({
      items: [
        { type: 'user_message', text: 'hi' },
        { type: 'assistant_message', text: 'first' },
        { role: 'assistant', content: [{ text: 'last ' }, { text: 'answer' }] },
      ],
    }),
    'last answer',
  );
  assert.equal(timelineText(null), '');
  assert.equal(timelineText({ items: [] }), '');
});

test('run: execute approves permission requests and finishes; unattended mode preferred', async () => {
  const world = fakeWorld(makeConfig());
  await world.executor.start();
  world.setModes([{ id: 'plan' }, { id: 'default' }, { id: 'bypassPermissions', isUnattended: true }]);
  world.setWaitQueue([
    {
      status: 'permission',
      error: null,
      lastMessage: null,
      final: { pendingPermissions: [{ id: 'req-1', name: 'Write' }] },
    },
    { status: 'idle', error: null, lastMessage: 'wrote it' },
  ]);
  const result = await world.executor.run(runInput);
  assert.equal(result.ok, true);
  assert.equal(result.output, 'wrote it');
  assert.deepEqual(world.permissionResponses, [
    { agentId: 'agent-1', requestId: 'req-1', behavior: 'allow' },
  ]);
  const create = world.created[0] as { config: { modeId?: string } };
  assert.equal(create.config.modeId, 'bypassPermissions', 'unattended mode for execute');
  await world.executor.stop();
});

test('run: cancelled task is a stop, never success with prompt echo', async () => {
  const world = fakeWorld(makeConfig());
  await world.executor.start();
  world.setWait({ status: 'idle', error: null, lastMessage: 'do it' });
  world.hangWaitUntilCancel();
  const running = world.executor.run(runInput);
  // Let createAgent register the running agent, then stop it.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await world.executor.cancel('task-1'), 1);
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.output, '', 'prompt echo is not partial work');
  assert.match(String(result.error), /Stopped by the boss/);
  await world.executor.stop();
});

test('run: empty model with no reported default fails plainly, creates nothing', async () => {
  const world = fakeWorld(makeConfig());
  await world.executor.start();
  const result = await world.executor.run({ ...runInput, adapter: 'grok', model: '' });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /no model chosen/);
  assert.equal(world.created.length, 0);
  await world.executor.stop();
});

test('relay: toggle patches daemon config; pairing offer carries url + state', async () => {
  const world = fakeWorld(makeConfig());
  await world.executor.start();
  assert.equal(world.executor.status().relayEnabled, false);
  const on = await world.executor.setRelayEnabled(true);
  assert.equal(on.relayEnabled, true);
  const offer = await world.executor.pairingOffer();
  assert.match(offer.url, /offer=test-offer/);
  assert.equal(offer.relayEnabled, true);
  const off = await world.executor.setRelayEnabled(false);
  assert.equal(off.relayEnabled, false);
  assert.deepEqual(world.relayPatches, [true, false]);
  await world.executor.stop();
});

test('run: provider error surfaces the actionable detail line', async () => {
  const world = fakeWorld(makeConfig());
  await world.executor.start();
  world.setWait({
    status: 'error',
    error: 'Claude Code process exited with code 1',
    lastMessage:
      '[System Error] Claude Code process exited with code 1\n\ncode: 1\n\ncannot be used with root/sudo privileges',
  });
  const result = await world.executor.run(runInput);
  assert.equal(result.ok, false);
  assert.match(String(result.error), /root\/sudo privileges/);
  await world.executor.stop();
});

test('start: leftover daemon in our home is stopped before spawn', async () => {
  const config = makeConfig();
  const home = join(config.dataDir, 'paseo');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'paseo.pid'), JSON.stringify({ pid: process.pid }));
  const world = fakeWorld(config);
  const status = await world.executor.start();
  assert.equal(status.state, 'running');
  assert.deepEqual(world.orphanStops, [home]);
  await world.executor.stop();
});
