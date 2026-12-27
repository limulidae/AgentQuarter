import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBrainRegistry } from './brains.js';
import { mockBrain, QuarterdClient, type BrainExecutor } from './client.js';
import {
  registrationFromStored,
  sanitizeServerName,
  validateRemoteUrl,
  type QuarterdRegistration,
} from './deployment.js';
import {
  QUARTERD_LOCAL_PROTOCOL_VERSION,
  type DaemonToLocal,
  type LocalToDaemon,
  type QuarterdBrainConfig,
  type QuarterdDaemonStatus,
  type QuarterdTask,
} from './protocol.js';
import { planSessionRun } from './session.js';
import type { SessionDescriptor, SessionOutcome } from '../shared/session.js';
import type { AdapterKind } from '../shared/types.js';
import {
  parseContinuation,
  parseContinuationPolicy,
  type ContinuationVerdict,
} from '../shared/continuation.js';
import {
  cliProgramName,
  DEFAULT_CLI_TEMPLATES,
  killAllCliChildren,
  killCliTask,
  KNOWN_CLI_PROGRAMS,
  runCli,
  runCliProbe,
  runningCliCount,
  sanitizePassEnv,
  type CliTemplate,
  type EnvSnapshot,
} from './runner.js';

/**
 * quarterd, the background daemon. Division of labour:
 *
 * - Main program (office): UI/server, org chart, tasks, approvals,
 *   routines, architect, notifications, and all policy — max rounds,
 *   task tiering, verification rules, reviewer assignment, budget
 *   caps. It never spawns a subscription CLI itself, and it alone
 *   decides whether a completion claim is trusted.
 * - quarterd (this process) is thin: execution, session binding,
 *   continuation mechanics (AQ_STATUS parsing, round counting,
 *   cancel), budget counting on the host, deployment-mode
 *   gatekeeping (who may use this computer's AI), subscription CLI
 *   invocation with draft restrictions, CLI probes
 *   (version/account/models), and the outbound tunnel to a registered
 *   remote server. Mock/demo and API-key brains stay in main.
 *
 * Main talks to quarterd over local IPC (NDJSON on 127.0.0.1, token in
 * a 0600 discovery file — see protocol.ts). The same task path serves
 * the local office and a registered remote server; only the caller
 * and the brain allowlist differ. quarterd survives the browser tab
 * closing (it is supervised by main, or run standalone), and main's
 * Connect screen can start/stop it and shows its plain status.
 */

export function quarterdVersion(): string {
  // Packaged together with main at the same version: read the nearest
  // package.json named agent-quarter (repo root in dev, app/ in the
  // download bundle, where dist-server/quarterd sits two levels down).
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === 'agent-quarter' && typeof pkg.version === 'string') return pkg.version;
    } catch {
      /* keep walking up */
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'unknown';
}

export interface QuarterdDaemonOptions {
  dataDir: string;
  /** config.local.json path (registration + standalone brains). */
  configPath?: string;
  /** Explicit registration (env pairing); wins over the config file. */
  registration?: QuarterdRegistration | null;
  /** Explicit local-only: ignore any stored registration. */
  forceLocalOnly?: boolean;
  /** Custom standalone brains from AQ_QUARTERD_CONFIG. */
  customBrains?: QuarterdBrainConfig[];
  allowOutward?: boolean;
  hostId?: string;
  /** Exit when this parent process dies (main-spawned supervision). */
  parentPid?: number;
  log?: (line: string) => void;
}

interface RegistryEntry {
  brain: QuarterdBrainConfig;
  source: 'main' | 'standalone' | 'custom';
}

const MAX_LINE_BYTES = 8 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 10_000;

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function templateFrom(raw: unknown, base?: CliTemplate): CliTemplate | null {
  if (!isRecord(raw) || typeof raw.command !== 'string') return base ?? null;
  return {
    command: raw.command,
    args:
      Array.isArray(raw.args) && raw.args.every((a) => typeof a === 'string')
        ? (raw.args as string[])
        : (base?.args ?? ['{prompt}']),
    timeoutMs:
      typeof raw.timeoutMs === 'number' && raw.timeoutMs > 0 ? raw.timeoutMs : (base?.timeoutMs ?? 300_000),
    env: isRecord(raw.env)
      ? Object.fromEntries(
          Object.entries(raw.env).filter(([, v]) => typeof v === 'string') as [string, string][],
        )
      : base?.env,
    passEnv: sanitizePassEnv(raw.passEnv) ?? base?.passEnv,
  };
}

/**
 * Standalone registry + registration from config.local.json, so a
 * quarterd started by hand (remote host, main not running) offers the
 * same brains the office would. Main's `configure` replaces these.
 */
export function standaloneFromConfigFile(
  configPath: string | undefined,
  remoteCwd: string,
): { brains: QuarterdBrainConfig[]; registration: QuarterdRegistration | null } {
  let local: Record<string, unknown> = {};
  if (configPath && existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
      if (isRecord(parsed)) local = parsed;
    } catch {
      /* unreadable settings: demo brain only, local-only */
    }
  }
  const adapters: Record<string, CliTemplate> = { ...DEFAULT_CLI_TEMPLATES };
  if (isRecord(local.adapters)) {
    for (const [kind, raw] of Object.entries(local.adapters)) {
      const t = templateFrom(raw, adapters[kind]);
      if (t) adapters[kind] = t;
    }
  }
  const draftAdapters: Record<string, CliTemplate> = {};
  if (isRecord(local.draftAdapters)) {
    for (const [kind, raw] of Object.entries(local.draftAdapters)) {
      const t = templateFrom(raw, adapters[kind]);
      if (t) draftAdapters[kind] = t;
    }
  }
  const ack = local.acknowledgeDraftRisk;
  const draftRiskAcknowledged = (
    ack === true
      ? [
          'claude-code',
          'cursor',
          'antigravity',
          'gemini',
          'opencode',
          'muse-code',
          'codex',
          'copilot',
          'grok',
        ]
      : Array.isArray(ack)
        ? ack.filter((a): a is string => typeof a === 'string')
        : []
  ) as never[];
  const services = isRecord(local.services) ? local.services : {};
  const joinedServiceIds = Object.entries(services)
    .filter(([, v]) => isRecord(v) && typeof v.connectedAt === 'string' && v.connectedAt)
    .map(([id]) => id);
  return {
    brains: buildBrainRegistry({
      adapters,
      draftAdapters,
      draftRiskAcknowledged,
      draftReadOnlyTools: Array.isArray(local.draftReadOnlyTools)
        ? local.draftReadOnlyTools.filter((t): t is string => typeof t === 'string')
        : undefined,
      joinedServiceIds,
      remoteCwd,
    }),
    registration: registrationFromStored(local.quarterd),
  };
}

export class QuarterdDaemon {
  private server: Server | null = null;
  private clients = new Set<Socket>();
  private registry = new Map<string, RegistryEntry>();
  private tunnel: QuarterdClient | null = null;
  private registration: QuarterdRegistration | null;
  private allowOutward: boolean;
  private envSnapshot: EnvSnapshot | undefined;
  private token = randomBytes(32).toString('base64url');
  private startedAt = new Date().toISOString();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;
  /** Single-instance lock held by this daemon, once start() wins it. */
  private lockHeld = false;
  /**
   * Continuation mechanics state: rounds executed per task key (the
   * host-side count main cross-checks against its budget ledger),
   * and keys the boss cancelled (with the round cancelled at, so a
   * later Continue granting a higher round is not blocked).
   */
  private roundsRun = new Map<string, number>();
  /**
   * Remote-originated runs in flight right now (taskKey -> outward).
   * Revoking remote access (local-only) or outward policy must stop
   * work already running, not just refuse the next dispatch.
   */
  private remoteRuns = new Map<number, { taskKey: string; outward: boolean }>();
  private remoteRunSeq = 0;
  private cancelledAtRound = new Map<string, number>();
  readonly version = quarterdVersion();

  /**
   * Boss cancelled this task's loop: kill its current CLI run and
   * refuse further rounds at or below the cancelled round. Main
   * owns the decision; quarterd only enforces it mechanically.
   */
  async cancelTask(taskKey: string, options: { atRound?: number; kill?: boolean } = {}): Promise<number> {
    const known = this.roundsRun.get(taskKey) ?? 0;
    this.cancelledAtRound.set(taskKey, Math.max(options.atRound ?? known, known));
    // Draft/review rounds finish their current run (main parks the
    // task after); ordinary execute rounds are stopped now.
    return options.kill === false ? 0 : killCliTask(taskKey);
  }

  constructor(private opts: QuarterdDaemonOptions) {
    this.allowOutward = opts.allowOutward === true;
    const remoteCwd = join(opts.dataDir, 'workspaces');
    const standalone = standaloneFromConfigFile(opts.configPath, remoteCwd);
    for (const brain of standalone.brains) {
      this.registry.set(brain.id, { brain, source: 'standalone' });
    }
    for (const brain of opts.customBrains ?? []) {
      this.registry.set(brain.id, { brain, source: 'custom' });
    }
    this.registration = opts.forceLocalOnly ? null : (opts.registration ?? standalone.registration);
  }

  private log(line: string): void {
    (this.opts.log ?? console.log)(line);
  }

  private discoveryFile(): string {
    return join(this.opts.dataDir, 'quarterd.json');
  }

  status(): QuarterdDaemonStatus {
    const brains = [...this.registry.values()].map((e) => e.brain);
    return {
      running: true,
      pid: process.pid,
      version: this.version,
      protocolVersion: 1,
      localProtocolVersion: QUARTERD_LOCAL_PROTOCOL_VERSION,
      startedAt: this.startedAt,
      mode: this.registration ? 'remote' : 'local-only',
      server: this.registration ? { name: this.registration.serverName, url: this.registration.url } : null,
      tunnelState: this.registration ? (this.tunnel?.state ?? 'offline') : 'local-only',
      allowOutward: this.allowOutward,
      remoteBrains: brains.filter((b) => b.remote).map((b) => b.id),
      localBrains: brains.map((b) => b.id),
      runningTasks: runningCliCount(),
    };
  }

  private audit(action: string, detail: string): void {
    const line = JSON.stringify({ at: new Date().toISOString(), action, detail });
    try {
      const file = join(this.opts.dataDir, 'quarterd-audit.log');
      try {
        if (statSync(file).size > 1024 * 1024) renameSync(file, `${file}.old`);
      } catch {
        /* no log yet */
      }
      appendFileSync(file, `${line}\n`, { mode: 0o600 });
    } catch {
      /* audit file must never break dispatch */
    }
    this.broadcast({ type: 'audit', action, detail });
  }

  private broadcast(message: DaemonToLocal): void {
    const line = `${JSON.stringify(message)}\n`;
    for (const socket of this.clients) {
      try {
        socket.write(line);
      } catch {
        /* main gone */
      }
    }
  }

  /** Executors for the tunnel hello: remote-offered brains only. */
  private tunnelBrains(): Record<string, BrainExecutor> {
    const out: Record<string, BrainExecutor> = {};
    for (const { brain } of this.registry.values()) {
      if (!brain.remote) continue;
      out[brain.id] = async (task) => {
        // Keyed by a daemon-minted run id, not the server-supplied
        // taskKey: duplicate taskIds must not overwrite each other.
        const runId = ++this.remoteRunSeq;
        this.remoteRuns.set(runId, {
          taskKey: task.continuation?.cancelKey ?? task.taskId,
          outward: task.outward === true && task.phase !== 'draft',
        });
        try {
          return await this.execute(brain.id, task, 'remote');
        } finally {
          this.remoteRuns.delete(runId);
        }
      };
    }
    return out;
  }

  /** Stop in-flight remote runs (all, or outward-only). Returns count. */
  private async stopRemoteRuns(outwardOnly: boolean): Promise<number> {
    const runs = [...this.remoteRuns.values()].filter((r) => !outwardOnly || r.outward);
    const killed = await Promise.all(runs.map((r) => this.cancelTask(r.taskKey)));
    return killed.reduce((a, b) => a + b, 0);
  }

  private startTunnel(): void {
    if (!this.registration) return;
    if (!this.tunnel) {
      this.tunnel = new QuarterdClient({
        mode: 'remote',
        registration: this.registration,
        hostId: this.opts.hostId ?? hostname(),
        brains: this.tunnelBrains(),
        allowOutward: this.allowOutward,
        version: this.version,
        onAudit: (action, detail) => this.audit(action, detail),
        log: (line) => this.log(line),
      });
      this.tunnel.start();
      return;
    }
    // Re-hello with the current brain allowlist / registration.
    this.tunnel.updatePolicy(this.tunnelBrains(), this.allowOutward);
    this.tunnel.registerRemote(this.registration);
  }

  /**
   * Run one task on a registry brain. The single execution path for
   * local IPC and remote tunnel tasks; `source` decides the allowlist
   * (remote: offered brains only) and outward policy.
   */
  async execute(
    brainId: string,
    task: QuarterdTask,
    source: 'local' | 'remote',
    local?: { cwd: string; session?: SessionDescriptor },
  ): Promise<{
    ok: boolean;
    output: string;
    error: string | null;
    session?: SessionOutcome;
    continuation?: ContinuationVerdict;
  }> {
    // Continuation mechanics gate: main policy travels with the
    // dispatch; quarterd refuses a round past the cap or a round the
    // boss already cancelled, whatever the caller asks. It never
    // raises the cap and never trusts a completion claim — the
    // verdict is reported back for main policy to judge.
    const policy = task.continuation ? parseContinuationPolicy(task.continuation) : undefined;
    if (task.continuation && !policy) {
      return { ok: false, output: '', error: 'Malformed continuation policy; nothing was run.' };
    }
    const taskKey = policy?.cancelKey ?? task.taskId;
    if (policy) {
      if (policy.round > policy.maxRounds) {
        return {
          ok: false,
          output: '',
          error: `Round ${policy.round} is past this task's limit of ${policy.maxRounds} rounds; quarterd refused to run it.`,
        };
      }
      const cancelledAt = this.cancelledAtRound.get(taskKey);
      if (cancelledAt !== undefined && policy.round <= cancelledAt) {
        return {
          ok: false,
          output: '',
          error: 'This task was cancelled; quarterd refused to run another round for it.',
        };
      }
      if (cancelledAt !== undefined) this.cancelledAtRound.delete(taskKey);
    }
    const entry = this.registry.get(brainId);
    if (!entry || (source === 'remote' && !entry.brain.remote)) {
      return {
        ok: false,
        output: '',
        error:
          source === 'remote'
            ? `Brain "${brainId}" is not registered on this host. quarterd only runs brains the host owner allowlisted locally.`
            : `Brain "${brainId}" is not available in quarterd on this computer. Connect the AI service in the office, or give this employee a different brain.`,
      };
    }
    const brain = entry.brain;
    if (brain.demo) {
      const r = await mockBrain(task);
      return policy ? { ...r, continuation: this.verdict(taskKey, policy, r.output) } : r;
    }
    if (task.phase === 'draft' && !brain.draftTemplate) {
      return {
        ok: false,
        output: '',
        error:
          brain.draftError ??
          `Draft phase is blocked for ${brain.adapter}: tool restriction cannot be guaranteed for this runtime, so an outward-action draft could act before approval.`,
      };
    }
    const template = task.phase === 'draft' ? brain.draftTemplate : brain.executeTemplate;
    if (!template || !template.command) {
      return {
        ok: false,
        output: '',
        error: `Adapter ${brain.adapter} has no command configured (config.local.json)`,
      };
    }
    const cwd = local?.cwd ?? brain.cwd ?? join(this.opts.dataDir, 'workspaces');
    try {
      mkdirSync(cwd, { recursive: true });
    } catch (err) {
      return {
        ok: false,
        output: '',
        error: `Could not prepare the workspace folder ${cwd}: ${String(err instanceof Error ? err.message : err)}`,
      };
    }
    // Per-employee session continuity (local tasks only; the tunnel
    // never carries a descriptor, so remote work stays one-shot).
    // quarterd applies the CLI's resume flags here — main only stores
    // the record. Unsupported setups run one-shot and say so in the
    // outcome; a failed resume is never retried without the session.
    let runTemplate = template;
    let sessionOutcome: SessionOutcome | undefined;
    if (source === 'local' && local?.session) {
      const plan = await planSessionRun(
        brain.adapter as AdapterKind,
        template,
        local.session,
        cwd,
        this.envSnapshot,
      );
      sessionOutcome = plan.outcome;
      if (plan.extraArgs) runTemplate = { ...template, args: [...template.args, ...plan.extraArgs] };
    }
    const result = await runCli(
      runTemplate,
      {
        prompt: task.prompt,
        model: task.model ?? '',
        cwd,
        employee: task.employee ?? (source === 'remote' ? 'quarterd' : 'Agent Quarter'),
        taskKey,
      },
      this.envSnapshot,
    );
    if (sessionOutcome?.status === 'active') {
      // A Claude conversation exists once the program actually ran,
      // even when the task failed; Cursor's chat exists from
      // create-chat. Only a program that never started leaves the
      // session unestablished.
      sessionOutcome = {
        ...sessionOutcome,
        established: sessionOutcome.established === true || result.spawned === true,
      };
    }
    const withSession = sessionOutcome ? { ...result, session: sessionOutcome } : result;
    return policy
      ? { ...withSession, continuation: this.verdict(taskKey, policy, result.output) }
      : withSession;
  }

  /** Count this round and parse the AQ_STATUS claim (mechanics only). */
  private verdict(
    taskKey: string,
    policy: { round: number; maxRounds: number },
    output: string,
  ): ContinuationVerdict {
    const roundsRun = (this.roundsRun.get(taskKey) ?? 0) + 1;
    this.roundsRun.set(taskKey, roundsRun);
    // Bounded bookkeeping: forget the oldest task keys.
    while (this.roundsRun.size > 500) {
      const oldest = this.roundsRun.keys().next().value as string;
      this.roundsRun.delete(oldest);
      this.cancelledAtRound.delete(oldest);
    }
    const report = parseContinuation(output);
    return {
      round: policy.round,
      maxRounds: policy.maxRounds,
      status: report.status,
      nextStep: report.nextStep,
      markerFound: report.markerFound,
      invalid: report.invalid,
      roundsRun,
    };
  }

  private lockFile(): string {
    return join(this.opts.dataDir, 'quarterd.lock');
  }

  /**
   * Claim the single-instance lock atomically (exclusive create).
   * The discovery-file check alone races: two quarterd started at
   * the same moment both saw "nobody running", both wrote discovery,
   * and the loser kept holding the tunnel as an orphan nobody could
   * stop. A lock left by a dead pid is stale and taken over once.
   */
  private acquireLock(): void {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(this.lockFile(), `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
        this.lockHeld = true;
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        let holder = 0;
        try {
          holder = Number(readFileSync(this.lockFile(), 'utf8').trim());
        } catch {
          /* unreadable lock: treat as stale below */
        }
        let alive = false;
        let probeError: unknown;
        if (holder > 0) {
          try {
            process.kill(holder, 0);
            alive = true;
          } catch (err) {
            // EPERM: the holder exists but belongs to another user.
            probeError = err;
            alive = (err as NodeJS.ErrnoException).code === 'EPERM';
          }
        }
        if (alive) {
          throw new Error(
            `quarterd is already running in the background (pid ${holder}). ` +
              'Stop it from the office Connect screen first if you meant to replace it.',
            probeError ? { cause: probeError } : undefined,
          );
        }
        try {
          unlinkSync(this.lockFile());
        } catch {
          /* raced removal; the retry decides */
        }
      }
    }
    throw new Error('quarterd could not claim its single-instance lock; not starting a second copy.');
  }

  private releaseLock(): void {
    if (!this.lockHeld) return;
    this.lockHeld = false;
    try {
      if (Number(readFileSync(this.lockFile(), 'utf8').trim()) === process.pid) {
        unlinkSync(this.lockFile());
      }
    } catch {
      /* lock already gone or taken over */
    }
  }

  async start(): Promise<{ port: number }> {
    try {
      return await this.startLocked();
    } catch (err) {
      // A failed start must not leave our lock behind blocking retry.
      this.releaseLock();
      throw err;
    }
  }

  private async startLocked(): Promise<{ port: number }> {
    mkdirSync(this.opts.dataDir, { recursive: true, mode: 0o700 });
    this.acquireLock();
    const existing = await this.existingDaemon();
    if (existing) {
      this.releaseLock();
      throw new Error(
        `quarterd is already running in the background (pid ${existing.pid}, version ${existing.version}). ` +
          'Stop it from the office Connect screen first if you meant to replace it.',
      );
    }
    const server = createServer((socket) => this.onClient(socket));
    this.server = server;
    await new Promise<void>((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolvePromise());
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    // Discovery file: how main finds us. Token inside, 0600, atomic.
    const file = this.discoveryFile();
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ pid: process.pid, port, token: this.token, version: this.version, startedAt: this.startedAt })}\n`,
      { mode: 0o600 },
    );
    renameSync(tmp, file);
    try {
      chmodSync(file, 0o600);
    } catch {
      /* Windows: mode bits are best-effort */
    }
    this.heartbeatTimer = setInterval(() => {
      this.broadcast({ type: 'heartbeat', status: this.status() });
    }, 15_000);
    this.heartbeatTimer.unref?.();
    if (this.opts.parentPid) {
      const parentPid = this.opts.parentPid;
      this.watchdogTimer = setInterval(() => {
        try {
          process.kill(parentPid, 0);
        } catch {
          this.log('quarterd: the office program that started me is gone; stopping.');
          void this.stop().then(() => process.exit(0));
        }
      }, 2_000);
      this.watchdogTimer.unref?.();
    }
    if (this.registration) {
      this.startTunnel();
    } else {
      this.log(
        "quarterd: local-only mode — this computer's AI agents serve only the office " +
          'on this computer. No outbound connection. 本機專用模式，不對外連線。',
      );
    }
    this.log(
      `quarterd ${this.version} running in the background (pid ${process.pid}); ` +
        'the office talks to it locally, subscription sign-ins stay on this computer.',
    );
    return { port };
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.tunnel?.stop();
    this.tunnel = null;
    await killAllCliChildren();
    for (const socket of this.clients) socket.destroy();
    this.clients.clear();
    await new Promise<void>((resolvePromise) => {
      if (!this.server) return resolvePromise();
      this.server.close(() => resolvePromise());
      setTimeout(resolvePromise, 1000).unref?.();
    });
    this.server = null;
    this.releaseLock();
    try {
      const parsed = JSON.parse(readFileSync(this.discoveryFile(), 'utf8')) as { pid?: number };
      if (parsed.pid === process.pid) unlinkSync(this.discoveryFile());
    } catch {
      /* discovery already gone or replaced by a newer daemon */
    }
  }

  /** A live daemon already serving this data directory, if any. */
  private async existingDaemon(): Promise<{ pid: number; version: string } | null> {
    let discovery: { pid?: number; port?: number; token?: string; version?: string };
    try {
      discovery = JSON.parse(readFileSync(this.discoveryFile(), 'utf8')) as typeof discovery;
    } catch {
      return null;
    }
    if (!discovery.pid || discovery.pid === process.pid || !discovery.port || !discovery.token) {
      return null;
    }
    try {
      process.kill(discovery.pid, 0);
    } catch {
      return null; // stale discovery from a dead daemon
    }
    const { connect } = await import('node:net');
    return new Promise((resolvePromise) => {
      const socket = connect(discovery.port!, '127.0.0.1');
      const timer = setTimeout(() => {
        socket.destroy();
        resolvePromise(null);
      }, 1000);
      socket.setEncoding('utf8');
      socket.on('connect', () => {
        socket.write(
          `${JSON.stringify({ type: 'hello', protocolVersion: QUARTERD_LOCAL_PROTOCOL_VERSION, token: discovery.token })}\n`,
        );
      });
      socket.on('data', (chunk: string) => {
        clearTimeout(timer);
        socket.destroy();
        resolvePromise(
          chunk.includes('"welcome"')
            ? { pid: discovery.pid!, version: discovery.version ?? 'unknown' }
            : null,
        );
      });
      socket.on('error', () => {
        clearTimeout(timer);
        resolvePromise(null);
      });
    });
  }

  private onClient(socket: Socket): void {
    socket.setEncoding('utf8');
    let buffer = '';
    let authed = false;
    const helloTimer = setTimeout(() => {
      if (!authed) socket.destroy();
    }, HELLO_TIMEOUT_MS);
    helloTimer.unref?.();
    const send = (message: DaemonToLocal) => {
      try {
        socket.write(`${JSON.stringify(message)}\n`);
      } catch {
        /* main gone */
      }
    };
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_BYTES) {
        socket.destroy();
        return;
      }
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        let message: LocalToDaemon;
        try {
          message = JSON.parse(line) as LocalToDaemon;
        } catch {
          socket.destroy();
          return;
        }
        if (!authed) {
          if (
            message.type !== 'hello' ||
            message.protocolVersion !== QUARTERD_LOCAL_PROTOCOL_VERSION ||
            typeof message.token !== 'string' ||
            !safeEqual(message.token, this.token)
          ) {
            socket.destroy();
            return;
          }
          authed = true;
          clearTimeout(helloTimer);
          this.clients.add(socket);
          send({ type: 'welcome', status: this.status() });
          continue;
        }
        void this.onMessage(message, send);
      }
    });
    const drop = () => {
      clearTimeout(helloTimer);
      this.clients.delete(socket);
    };
    socket.on('close', drop);
    socket.on('error', drop);
  }

  private async onMessage(message: LocalToDaemon, send: (message: DaemonToLocal) => void): Promise<void> {
    switch (message.type) {
      case 'hello':
        send({ type: 'welcome', status: this.status() });
        return;
      case 'status':
        send({ type: 'status', id: message.id, status: this.status() });
        return;
      case 'configure': {
        const beforeRemote = this.status().remoteBrains.sort().join(',');
        for (const [id, entry] of this.registry) {
          if (entry.source === 'main') this.registry.delete(id);
        }
        for (const brain of message.brains) {
          if (!brain || typeof brain.id !== 'string' || !brain.id) continue;
          this.registry.set(brain.id, { brain, source: 'main' });
        }
        const outwardBefore = this.allowOutward;
        this.allowOutward = message.allowOutward === true;
        if (message.envSnapshot) this.envSnapshot = message.envSnapshot;
        const afterRemote = this.status().remoteBrains.sort().join(',');
        // Policy changes reach the tunnel immediately, even when the
        // brain allowlist did not change: turning outward work off in
        // the office must refuse the next remote outward task, and
        // stop outward runs already in flight.
        this.tunnel?.updatePolicy(this.tunnelBrains(), this.allowOutward);
        if (outwardBefore && !this.allowOutward) void this.stopRemoteRuns(true);
        // The tunnel hello carries the allowlist and outward policy:
        // re-hello when either changes so the office record is truthful.
        if (this.registration && (beforeRemote !== afterRemote || outwardBefore !== this.allowOutward)) {
          this.startTunnel();
        }
        send({ type: 'configured', id: message.id, status: this.status() });
        return;
      }
      case 'task': {
        const task: QuarterdTask = {
          type: 'task',
          taskId: message.taskId,
          brain: message.brain,
          prompt: message.prompt,
          model: message.model,
          phase: message.phase,
          outward: message.outward,
          approvalId: message.approvalId,
          employee: message.employee,
          continuation: message.continuation,
        };
        if (message.envSnapshot) this.envSnapshot = message.envSnapshot;
        // Local outward work still needs the boss-approval reference
        // main recorded; quarterd never invents one.
        if (task.outward && task.phase !== 'draft' && !task.approvalId) {
          send({
            type: 'result',
            taskId: message.taskId,
            ok: false,
            output: '',
            error:
              'Outward actions need the boss approval recorded in the office before quarterd will run them.',
          });
          return;
        }
        const rawSession = message.session as SessionDescriptor | undefined;
        const session =
          rawSession &&
          typeof rawSession.adapter === 'string' &&
          (rawSession.sessionId === null || typeof rawSession.sessionId === 'string') &&
          typeof rawSession.established === 'boolean'
            ? rawSession
            : undefined;
        const result = await this.execute(message.brain, task, 'local', { cwd: message.cwd, session });
        send({ type: 'result', taskId: message.taskId, ...result });
        return;
      }
      case 'probe': {
        const result = await this.probe(message.command, message.args, message.timeoutMs);
        send({ type: 'probe-result', probeId: message.probeId, ...result });
        return;
      }
      case 'register': {
        const checked = validateRemoteUrl(message.url);
        if (!checked.ok || typeof message.token !== 'string' || message.token.length < 8) {
          send({
            type: 'ack',
            id: message.id,
            ok: false,
            error: 'That registration was refused: the address or token is not usable.',
          });
          return;
        }
        // Replacing the registered server stops the old server's
        // in-flight runs; they were authorized by that registration.
        if (this.registration) await this.stopRemoteRuns(false);
        this.registration = {
          serverName: sanitizeServerName(message.serverName, checked.url),
          url: checked.url,
          token: message.token,
        };
        this.startTunnel();
        send({ type: 'ack', id: message.id, ok: true, error: null, status: this.status() });
        return;
      }
      case 'local-only': {
        const previous = this.registration;
        this.registration = null;
        this.tunnel?.switchToLocalOnly();
        // Revoking remote access stops remote work already running
        // on this computer, not just future dispatches.
        const stopped = await this.stopRemoteRuns(false);
        if (stopped > 0) {
          this.audit(
            'quarterd.local-only',
            `Stopped ${stopped} remote task${stopped === 1 ? '' : 's'} that were still running when this computer went local-only`,
          );
        }
        if (!previous) {
          this.audit(
            'quarterd.local-only',
            "This computer's AI agents are local-only; no remote server may use them",
          );
        }
        send({ type: 'ack', id: message.id, ok: true, error: null, status: this.status() });
        return;
      }
      case 'cancel-task': {
        const killed = await this.cancelTask(message.taskKey, { kill: message.kill });
        this.audit(
          'quarterd.task-cancelled',
          `Cancelled task ${message.taskKey} (${killed} running program${killed === 1 ? '' : 's'} stopped)`,
        );
        send({ type: 'ack', id: message.id, ok: true, error: null, status: this.status() });
        return;
      }
      case 'cancel-all': {
        await killAllCliChildren();
        send({
          type: 'ack',
          id: message.id,
          ok: true,
          error: null,
          status: this.status(),
        });
        return;
      }
      case 'shutdown': {
        send({ type: 'ack', id: message.id, ok: true, error: null, status: this.status() });
        this.audit('quarterd.stopped', 'The quarterd background program was stopped');
        setTimeout(() => {
          void this.stop().then(() => process.exit(0));
        }, 50).unref?.();
        return;
      }
    }
  }

  /**
   * Service detection for main (version / account / models). Only
   * known subscription CLIs or a configured template command may be
   * probed — this is not a general command runner, and remote servers
   * have no probe path at all.
   */
  private async probe(
    command: string,
    args: string[],
    timeoutMs: number,
  ): Promise<{ ok: boolean; code: number | null; out: string }> {
    const configured = [...this.registry.values()].some(
      ({ brain }) => brain.executeTemplate?.command === command || brain.draftTemplate?.command === command,
    );
    const known = KNOWN_CLI_PROGRAMS.has(cliProgramName(command));
    if (
      typeof command !== 'string' ||
      !command ||
      command.includes('\0') ||
      (!known && !configured) ||
      !Array.isArray(args) ||
      args.length > 16 ||
      args.some((a) => typeof a !== 'string' || a.length > 500 || a.includes('\0'))
    ) {
      return { ok: false, code: null, out: '' };
    }
    const bounded = Math.min(Math.max(timeoutMs || 8000, 100), 30_000);
    return runCliProbe(command, args, bounded, this.envSnapshot);
  }
}
