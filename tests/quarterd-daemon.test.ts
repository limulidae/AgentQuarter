import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAdapter } from '../server/adapters.js';
import type { AppConfig } from '../server/config.js';
import { QuarterdHost } from '../server/quarterdManager.js';
import type { Employee, ModelConfig, Task } from '../shared/types.js';

/**
 * Division of labour, end to end: main (office) never spawns a
 * subscription CLI itself. The quarterd background daemon owns local
 * AI execution; main supervises it, routes local tasks and probes
 * through local IPC, and can start/stop it. Local-only mode uses the
 * same execution path as remote mode.
 */

function fakeConfig(): { config: AppConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-daemon-'));
  const script = join(dir, 'fake-claude.mjs');
  writeFileSync(
    script,
    [
      'const args = process.argv.slice(2);',
      "if (args.includes('--version')) { console.log('fake-claude 1.2.3'); process.exit(0); }",
      "console.log(`quarterd ran pid=${process.pid} args=${args.join(' ')}`);",
    ].join('\n'),
  );
  const config = {
    port: 0,
    token: 'test',
    dataDir: join(dir, 'data'),
    configPath: join(dir, 'config.local.json'),
    workspaces: [join(dir, 'data', 'workspaces')],
    adapters: {
      'claude-code': {
        command: process.execPath,
        args: [script, '-p', '{prompt}', '--model', '{model}'],
        timeoutMs: 30_000,
      },
    },
    draftAdapters: {
      'claude-code': {
        command: process.execPath,
        args: [script, '--draft-restricted', '{prompt}'],
        timeoutMs: 30_000,
      },
    },
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: true,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
    services: {},
    quarterdRegistration: null,
  } as unknown as AppConfig;
  writeFileSync(config.configPath!, '{}');
  return { config, dir };
}

test('quarterd daemon: main supervises it and routes CLI work through IPC', async () => {
  const { config } = fakeConfig();
  const audits: string[] = [];
  const host = new QuarterdHost(config, (action) => audits.push(action));
  try {
    const started = await host.startDaemon();
    assert.equal(started.daemon.state, 'running');
    assert.ok(started.daemon.pid && started.daemon.pid !== process.pid);
    assert.equal(started.mode, 'local-only');
    assert.equal(started.state, 'local-only');
    assert.ok(audits.includes('quarterd.started'));

    // Local task: main -> IPC -> quarterd -> CLI child of quarterd.
    const result = await host.dispatchLocal(config, {
      brain: 'claude-code',
      prompt: 'hello from the office',
      model: 'opus',
      phase: 'execute',
      cwd: join(config.dataDir, 'workspaces'),
      employee: 'Finn',
      taskId: 'task-1',
    });
    assert.equal(result.ok, true, result.error ?? '');
    assert.match(result.output, /quarterd ran pid=\d+/);
    assert.match(result.output, /hello from the office/);
    const cliPid = Number(/pid=(\d+)/.exec(result.output)?.[1]);
    assert.notEqual(cliPid, process.pid);
    assert.notEqual(cliPid, started.daemon.pid);

    // Draft phase uses quarterd's restricted draft template, never
    // the unrestricted execute template.
    const draft = await host.dispatchLocal(config, {
      brain: 'claude-code',
      prompt: 'draft the mail',
      model: '',
      phase: 'draft',
      cwd: join(config.dataDir, 'workspaces'),
      employee: 'Finn',
      taskId: 'task-2',
    });
    assert.equal(draft.ok, true, draft.error ?? '');
    assert.match(draft.output, /--draft-restricted/);

    // Probes (version/account/models) also run in quarterd, but only
    // for known CLIs or configured template commands — quarterd is
    // not a general command runner for main.
    const probe = await host.probe(process.execPath, [
      join(config.dataDir, '..', 'fake-claude.mjs'),
      '--version',
    ]);
    assert.equal(probe.ok, true);
    assert.match(probe.out, /fake-claude 1\.2\.3/);
    const refusedProbe = await host.probe('/bin/echo', ['hello']);
    assert.equal(refusedProbe.ok, false);

    // Stop: status is plain, dispatch fails honestly, nothing runs.
    const stopped = await host.stopDaemon();
    assert.equal(stopped.daemon.state, 'stopped');
    const refused = await host.dispatchLocal(config, {
      brain: 'claude-code',
      prompt: 'should not run',
      model: '',
      phase: 'execute',
      cwd: join(config.dataDir, 'workspaces'),
      employee: 'Finn',
      taskId: 'task-3',
    });
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? '', /stopped/);
    assert.match(refused.error ?? '', /Nothing was run/);

    // Start again from the manager (the Connect screen path).
    const restarted = await host.startDaemon();
    assert.equal(restarted.daemon.state, 'running');
    const again = await host.dispatchLocal(config, {
      brain: 'claude-code',
      prompt: 'back again',
      model: '',
      phase: 'execute',
      cwd: join(config.dataDir, 'workspaces'),
      employee: 'Finn',
      taskId: 'task-4',
    });
    assert.equal(again.ok, true, again.error ?? '');
  } finally {
    await host.shutdown();
  }
});

test('runAdapter routes subscription CLIs through quarterd, mock/API stay in main', async () => {
  const { config } = fakeConfig();
  const employee = {
    id: 'emp-1',
    name: 'Finn',
    title: 'Engineer',
    departmentId: 'dept-1',
    managerId: null,
    isLead: false,
    defaultModelId: 'claude-code',
    allowedModelIds: ['claude-code'],
    fallbackModelIds: [],
    workspace: '',
    status: 'idle',
    currentTaskId: null,
    color: '#000',
  } as Employee;
  const task = {
    id: 'task-9',
    title: 'Check mail',
    prompt: 'check the mail',
    employeeId: 'emp-1',
    departmentId: 'dept-1',
    status: 'running',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as Task;
  const model: ModelConfig = {
    id: 'claude-code',
    name: 'Claude Code',
    adapter: 'claude-code',
    model: '',
    internal: false,
  };
  try {
    const result = await runAdapter(config, model, employee, task, join(config.dataDir, 'workspaces'));
    assert.equal(result.ok, true, result.error ?? '');
    assert.match(result.output, /quarterd ran/);
    assert.match(result.output, /check the mail/);
  } finally {
    const { localQuarterd } = await import('../server/quarterdManager.js');
    await localQuarterd.shutdown();
  }
});

test('quarterd IPC: wrong token and wrong protocol version are disconnected', async () => {
  const { config } = fakeConfig();
  const host = new QuarterdHost(config, () => undefined);
  try {
    await host.startDaemon();
    const discovery = JSON.parse(readFileSync(join(config.dataDir, 'quarterd.json'), 'utf8')) as {
      port: number;
      token: string;
      pid: number;
    };

    const attempt = (hello: Record<string, unknown>) =>
      new Promise<string>((resolvePromise) => {
        const socket = connect(discovery.port, '127.0.0.1');
        let received = '';
        const timer = setTimeout(() => {
          socket.destroy();
          resolvePromise(received);
        }, 2000);
        socket.setEncoding('utf8');
        socket.on('connect', () => socket.write(`${JSON.stringify(hello)}\n`));
        socket.on('data', (chunk: string) => {
          received += chunk;
        });
        socket.on('close', () => {
          clearTimeout(timer);
          resolvePromise(received);
        });
        socket.on('error', () => {
          clearTimeout(timer);
          resolvePromise(received);
        });
      });

    const wrongToken = await attempt({
      type: 'hello',
      protocolVersion: 1,
      token: 'not-the-token',
    });
    assert.ok(!wrongToken.includes('welcome'), 'wrong token gets no welcome');

    const wrongVersion = await attempt({
      type: 'hello',
      protocolVersion: 999,
      token: discovery.token,
    });
    assert.ok(!wrongVersion.includes('welcome'), 'wrong version gets no welcome');

    // The real token still works after the rejected attempts.
    const right = await attempt({
      type: 'hello',
      protocolVersion: 1,
      token: discovery.token,
    });
    assert.match(right, /welcome/);
  } finally {
    await host.shutdown();
  }
});

test('quarterd register/local-only through the manager persists and gates the tunnel', async () => {
  const { config } = fakeConfig();
  const audits: string[] = [];
  const host = new QuarterdHost(config, (action) => audits.push(action));
  try {
    await host.startDaemon();
    assert.equal(host.status().mode, 'local-only');
    // Register to an unreachable server: mode flips, tunnel honestly
    // offline/connecting, registration persisted for daemon restart.
    const registered = await host.register({
      serverName: 'My cloud office',
      url: 'wss://127.0.0.1:9/quarterd',
      token: 'pairing-secret-123',
    });
    assert.equal(registered.mode, 'remote');
    assert.equal(registered.server?.name, 'My cloud office');
    assert.ok(['connecting', 'offline'].includes(registered.state));
    assert.ok(readFileSync(config.configPath!, 'utf8').includes('pairing-secret-123'));
    assert.ok(!JSON.stringify(registered).includes('pairing-secret-123'));

    const local = await host.switchToLocalOnly();
    assert.equal(local.mode, 'local-only');
    assert.equal(local.server, null);
    assert.ok(!readFileSync(config.configPath!, 'utf8').includes('pairing-secret-123'));
    assert.ok(audits.includes('quarterd.local-only'));
  } finally {
    await host.shutdown();
  }
});

test('an idle quarterd connection never keeps the parent process alive', async () => {
  // Regression: in-process tests that dispatched through quarterd
  // without an explicit shutdown hung forever — the daemon child and
  // its IPC socket held the parent's event loop. The child script
  // starts quarterd, probes through it, prints, and must then exit
  // on its own (no shutdown call, no process.exit); quarterd's
  // parent-death watchdog stops the daemon right after.
  const { spawn } = await import('node:child_process');
  const { config, dir } = fakeConfig();
  const script = join(dir, 'exit-check.mts');
  writeFileSync(
    script,
    [
      `import { QuarterdHost } from ${JSON.stringify(join(process.cwd(), 'server/quarterdManager.ts'))};`,
      `const config = ${JSON.stringify(config)};`,
      'const host = new QuarterdHost(config);',
      'const started = await host.startDaemon();',
      "console.log('daemon', started.daemon.state, started.daemon.pid);",
      "const probe = await host.probe(process.execPath, ['--version']);",
      "console.log('probe', probe.ok);",
      '// No shutdown: natural exit is the assertion.',
    ].join('\n'),
  );
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr.on('data', (d: Buffer) => (out += d.toString()));
  const exited = await Promise.race([
    new Promise<boolean>((resolvePromise) => child.once('exit', () => resolvePromise(true))),
    new Promise<boolean>((resolvePromise) => setTimeout(() => resolvePromise(false), 30_000).unref?.()),
  ]);
  if (!exited) child.kill('SIGKILL');
  assert.ok(exited, `parent process hung on idle quarterd:\n${out}`);
  assert.match(out, /daemon running \d+/);
  assert.match(out, /probe true/);
  const daemonPid = Number(out.match(/daemon running (\d+)/)?.[1]);
  // Watchdog (2s tick) stops the orphaned daemon.
  const deadline = Date.now() + 10_000;
  let daemonAlive = true;
  while (Date.now() < deadline) {
    try {
      process.kill(daemonPid, 0);
    } catch {
      daemonAlive = false;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(daemonAlive, false, 'quarterd watchdog must stop the daemon after parent exit');
});
