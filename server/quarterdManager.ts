import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBrainRegistry } from '../quarterd/brains.js';
import { quarterdVersion } from '../quarterd/daemon.js';
import type { QuarterdMode, QuarterdRegistration } from '../quarterd/deployment.js';
import {
  QUARTERD_LOCAL_PROTOCOL_VERSION,
  type DaemonToLocal,
  type LocalToDaemon,
  type QuarterdDaemonStatus,
} from '../quarterd/protocol.js';
import type { EnvSnapshot } from '../quarterd/runner.js';
import type { SessionDescriptor, SessionOutcome } from '../shared/session.js';
import { findAppRoot, type AppConfig } from './config.js';
import { CONFIG_SCHEMA_VERSION } from './migrate.js';

/**
 * Main's quarterd manager. Division of labour:
 *
 * - Main program (this process): office UI/server, org chart, tasks,
 *   approvals, routines, architect. It never spawns a subscription
 *   CLI itself.
 * - quarterd (background daemon): owns local AI execution — who may
 *   use this computer's AI, subscription CLI invocation, CLI probes,
 *   and the tunnel to a registered remote server.
 *
 * The manager spawns/supervises quarterd (or attaches to one the owner
 * started standalone), talks to it over local IPC (NDJSON on
 * 127.0.0.1, token from the 0600 discovery file), forwards its audit
 * lines into the company audit log, and routes every local CLI task
 * and probe through it — local-only mode uses the same execution path
 * as remote mode. quarterd survives the browser tab closing; the
 * Connect screen can start/stop it and shows its plain status.
 * Mock/demo and API-key brains stay in main.
 */

export interface QuarterdStatus {
  mode: QuarterdMode;
  /** Registered server's public face; null in local-only mode. */
  server: { name: string; url: string } | null;
  /** Tunnel state: local-only / connecting / online / offline. */
  state: string;
  /** Brain ids a remote server may dispatch to (host allowlist). */
  brains: string[];
  /** Background program (quarterd) status for the Connect screen. */
  daemon: {
    state: 'running' | 'stopped' | 'starting' | 'offline' | 'incompatible';
    pid: number | null;
    version: string | null;
    runningTasks: number;
    error: string | null;
  };
}

export type QuarterdAudit = (action: string, detail: string) => void;

export interface LocalTaskRequest {
  brain: string;
  prompt: string;
  model: string;
  phase: 'draft' | 'execute';
  outward?: boolean;
  approvalId?: string;
  cwd: string;
  employee: string;
  taskId: string;
  /** Employee's continuing CLI session, when their brain supports one. */
  session?: SessionDescriptor;
  /** Continuation policy from main; quarterd enforces/reports it. */
  continuation?: import('../shared/continuation.js').ContinuationPolicy;
}

const KNOWN_SIGNIN_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CURSOR_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'SSH_AUTH_SOCK',
];

let requestSeq = 0;
function nextId(prefix: string): string {
  requestSeq += 1;
  return `${prefix}-${process.pid}-${requestSeq}`;
}

export class QuarterdHost {
  private config: AppConfig | null;
  private auditFn: QuarterdAudit | null;
  private socket: Socket | null = null;
  private buffer = '';
  private daemonStatus: QuarterdDaemonStatus | null = null;
  private child: ChildProcess | null = null;
  private childStderr = '';
  private desiredStopped = false;
  private starting: Promise<boolean> | null = null;
  private lastError: string | null = null;
  private incompatible: string | null = null;
  private configuredFingerprint = '';
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private restartAttempt = 0;
  private pending = new Map<
    string,
    { resolve: (m: DaemonToLocal) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private pendingTasks = new Map<
    string,
    {
      resolve: (r: {
        ok: boolean;
        output: string;
        error: string | null;
        failureKind?: 'auth' | 'quota';
        session?: SessionOutcome;
        continuation?: import('../shared/continuation.js').ContinuationVerdict;
      }) => void;
      timer: ReturnType<typeof setTimeout>;
      outward: boolean;
    }
  >();
  private pendingProbes = new Map<
    string,
    {
      resolve: (r: { ok: boolean; code: number | null; out: string }) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(config?: AppConfig | null, audit?: QuarterdAudit | null) {
    this.config = config ?? null;
    this.auditFn = audit ?? null;
  }

  /** Bind (or rebind) to the office config + audit sink. */
  bind(config: AppConfig, audit?: QuarterdAudit): void {
    if (this.config && this.config.dataDir !== config.dataDir) {
      // A different office/data directory (tests, company switch):
      // drop the old daemon connection; a daemon we spawned for the
      // old directory is stopped so daemons do not accumulate.
      const oldChild = this.child;
      this.disconnectSocket();
      this.child = null;
      this.daemonStatus = null;
      this.configuredFingerprint = '';
      this.desiredStopped = false;
      this.incompatible = null;
      if (oldChild && oldChild.exitCode === null) {
        void this.shutdownDaemonProcess(oldChild);
      }
    }
    this.config = config;
    if (audit) this.auditFn = audit;
  }

  /**
   * The daemon connection must never keep the office (or a test
   * process) alive by itself: an idle quarterd socket is unref'd so
   * the parent can exit, and quarterd's parent-death watchdog then
   * stops the daemon. While work is in flight the socket is ref'd,
   * so a process awaiting a task/probe/request cannot exit mid-run.
   */
  private updateSocketRef(): void {
    if (!this.socket) return;
    const busy = this.pending.size + this.pendingTasks.size + this.pendingProbes.size > 0;
    if (busy) this.socket.ref();
    else this.socket.unref();
  }

  private audit(action: string, detail: string): void {
    try {
      this.auditFn?.(action, detail);
    } catch {
      /* audit must never break dispatch */
    }
  }

  /** Start quarterd in the background at office boot (non-blocking). */
  start(): void {
    if (!this.config) return;
    void this.ensureRunning().catch(() => undefined);
  }

  status(): QuarterdStatus {
    const daemon = this.daemonStatus;
    const registration = this.config?.quarterdRegistration ?? null;
    const mode: QuarterdMode = daemon ? daemon.mode : registration ? 'remote' : 'local-only';
    const server = daemon
      ? daemon.server
      : registration
        ? { name: registration.serverName, url: registration.url }
        : null;
    return {
      mode,
      server,
      state: daemon ? daemon.tunnelState : registration ? 'offline' : 'local-only',
      brains: daemon ? daemon.remoteBrains : this.configuredRemoteBrains(),
      daemon: {
        state: this.incompatible
          ? 'incompatible'
          : daemon && this.socket
            ? 'running'
            : this.desiredStopped
              ? 'stopped'
              : this.starting
                ? 'starting'
                : 'offline',
        pid: daemon?.pid ?? this.child?.pid ?? null,
        version: daemon?.version ?? null,
        runningTasks: daemon?.runningTasks ?? 0,
        error: this.incompatible ?? this.lastError,
      },
    };
  }

  private configuredRemoteBrains(): string[] {
    if (!this.config) return ['demo'];
    return buildBrainRegistry(this.registryInput(this.config))
      .filter((b) => b.remote)
      .map((b) => b.id);
  }

  private registryInput(config: AppConfig) {
    return {
      adapters: config.adapters,
      draftAdapters: config.draftAdapters,
      draftRiskAcknowledged: config.draftRiskAcknowledged,
      draftReadOnlyTools: config.draftReadOnlyTools,
      joinedServiceIds: Object.entries(config.services ?? {})
        .filter(([, v]) => Boolean(v?.connectedAt))
        .map(([id]) => id),
      remoteCwd: join(config.dataDir, 'workspaces'),
    };
  }

  /**
   * Environment hand-over for quarterd: passEnv values main explicitly
   * names for a CLI, plus which sign-in variables exist here (names
   * only, for the plain failure note). Sent over token-authenticated
   * local IPC, never logged or persisted by quarterd.
   */
  private envSnapshot(config: AppConfig): EnvSnapshot {
    const passValues: Record<string, string> = {};
    const templates = [...Object.values(config.adapters), ...Object.values(config.draftAdapters ?? {})];
    for (const template of templates) {
      for (const name of template?.passEnv ?? []) {
        if (process.env[name] !== undefined) passValues[name] = process.env[name]!;
      }
    }
    return {
      passValues,
      presentNames: KNOWN_SIGNIN_ENV.filter(
        (name) => process.env[name] !== undefined && process.env[name] !== '',
      ),
      promptViaStdin: process.env.AQ_PROMPT_VIA_STDIN === '1',
    };
  }

  private configureMessage(config: AppConfig): { message: LocalToDaemon; fingerprint: string } {
    const brains = buildBrainRegistry(this.registryInput(config));
    const envSnapshot = this.envSnapshot(config);
    const fingerprint = createHash('sha256').update(JSON.stringify({ brains, envSnapshot })).digest('hex');
    return {
      fingerprint,
      message: {
        type: 'configure',
        id: nextId('configure'),
        brains,
        // Outward work through the tunnel stays refused unless a future
        // host policy says otherwise; boss approval alone is not enough
        // for a remote server to send as the boss.
        allowOutward: false,
        envSnapshot,
      },
    };
  }

  private send(message: LocalToDaemon): boolean {
    if (!this.socket || this.socket.destroyed) return false;
    try {
      this.socket.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private request(
    message: LocalToDaemon & { id: string },
    timeoutMs = 10_000,
  ): Promise<DaemonToLocal | null> {
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(message.id);
        this.updateSocketRef();
        resolvePromise(null);
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(message.id, { resolve: resolvePromise, timer });
      this.updateSocketRef();
      if (!this.send(message)) {
        clearTimeout(timer);
        this.pending.delete(message.id);
        this.updateSocketRef();
        resolvePromise(null);
      }
    });
  }

  private disconnectSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.daemonStatus = null;
    this.configuredFingerprint = '';
    try {
      socket?.destroy();
    } catch {
      /* already gone */
    }
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.resolve({ type: 'ack', id, ok: false, error: 'quarterd disconnected' });
    }
    this.pending.clear();
    for (const pending of this.pendingTasks.values()) {
      clearTimeout(pending.timer);
      pending.resolve({
        ok: false,
        output: '',
        error: pending.outward
          ? 'The quarterd background program stopped while this outward task was running, so whether it went through is unknown. Check before approving or dispatching again.'
          : 'The quarterd background program stopped while this task was running. Start it again from the Connect screen, then dispatch again.',
      });
    }
    this.pendingTasks.clear();
    for (const [probeId, pending] of this.pendingProbes) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, code: null, out: '' });
      void probeId;
    }
    this.pendingProbes.clear();
    this.updateSocketRef();
  }

  private onDaemonMessage(message: DaemonToLocal): void {
    switch (message.type) {
      case 'welcome':
      case 'heartbeat':
        this.daemonStatus = message.status;
        return;
      case 'audit':
        this.audit(message.action, message.detail);
        return;
      case 'result': {
        const pending = this.pendingTasks.get(message.taskId);
        if (pending) {
          this.pendingTasks.delete(message.taskId);
          this.updateSocketRef();
          clearTimeout(pending.timer);
          pending.resolve({
            ok: message.ok,
            output: message.output,
            error: message.error,
            // Whitelist: an older/other daemon must not invent kinds.
            ...(message.failureKind === 'auth' || message.failureKind === 'quota'
              ? { failureKind: message.failureKind }
              : {}),
            session: message.session,
            continuation: message.continuation,
          });
        }
        return;
      }
      case 'probe-result': {
        const pending = this.pendingProbes.get(message.probeId);
        if (pending) {
          this.pendingProbes.delete(message.probeId);
          this.updateSocketRef();
          clearTimeout(pending.timer);
          pending.resolve({ ok: message.ok, code: message.code, out: message.out });
        }
        return;
      }
      case 'configured':
      case 'status':
      case 'ack': {
        if ('status' in message && message.status) this.daemonStatus = message.status;
        const pending = this.pending.get(message.id);
        if (pending) {
          this.pending.delete(message.id);
          this.updateSocketRef();
          clearTimeout(pending.timer);
          pending.resolve(message);
        }
        return;
      }
    }
  }

  /** Connect to a running daemon via its discovery file. */
  private async attach(): Promise<boolean> {
    if (!this.config) return false;
    let discovery: { pid?: number; port?: number; token?: string; version?: string };
    try {
      discovery = JSON.parse(
        readFileSync(join(this.config.dataDir, 'quarterd.json'), 'utf8'),
      ) as typeof discovery;
    } catch {
      return false;
    }
    if (!discovery.port || !discovery.token) return false;
    const socket = connect(discovery.port, '127.0.0.1');
    socket.setEncoding('utf8');
    const welcomed = await new Promise<QuarterdDaemonStatus | null>((resolvePromise) => {
      let buffer = '';
      const timer = setTimeout(() => {
        socket.destroy();
        resolvePromise(null);
      }, 3000);
      timer.unref?.();
      socket.on('connect', () => {
        socket.write(
          `${JSON.stringify({
            type: 'hello',
            protocolVersion: QUARTERD_LOCAL_PROTOCOL_VERSION,
            token: discovery.token,
            version: quarterdVersion(),
          })}\n`,
        );
      });
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const index = buffer.indexOf('\n');
        if (index < 0) return;
        clearTimeout(timer);
        try {
          const message = JSON.parse(buffer.slice(0, index)) as DaemonToLocal;
          if (message.type === 'welcome') {
            // Keep any bytes after the welcome line for the main handler.
            this.buffer = buffer.slice(index + 1);
            resolvePromise(message.status);
            return;
          }
        } catch {
          /* not our daemon */
        }
        socket.destroy();
        resolvePromise(null);
      });
      socket.on('error', () => {
        clearTimeout(timer);
        resolvePromise(null);
      });
    });
    if (!welcomed) return false;
    if (
      welcomed.localProtocolVersion !== QUARTERD_LOCAL_PROTOCOL_VERSION ||
      welcomed.version !== quarterdVersion()
    ) {
      this.incompatible =
        `The quarterd background program (version ${welcomed.version}) does not match this office ` +
        `(version ${quarterdVersion()}). They are packaged together at the same version; ` +
        'stop the old quarterd and start the office again so both match. No AI work was sent to it.';
      socket.destroy();
      return false;
    }
    this.incompatible = null;
    this.socket = socket;
    this.updateSocketRef();
    this.daemonStatus = welcomed;
    this.restartAttempt = 0;
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      if (this.buffer.length > 16 * 1024 * 1024) {
        this.disconnectSocket();
        return;
      }
      let index: number;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (!line.trim()) continue;
        try {
          this.onDaemonMessage(JSON.parse(line) as DaemonToLocal);
        } catch {
          /* ignore a malformed line; the next heartbeat resyncs status */
        }
      }
    });
    const onDown = () => {
      if (this.socket !== socket) return;
      this.disconnectSocket();
      if (!this.desiredStopped && this.config && !this.config.stopping) {
        this.scheduleRestart();
      }
    };
    socket.on('close', onDown);
    socket.on('error', onDown);
    // Replay anything that arrived with the welcome line.
    if (this.buffer.includes('\n')) {
      const buffered = this.buffer;
      this.buffer = '';
      socket.emit('data', buffered);
    }
    return true;
  }

  private scheduleRestart(): void {
    if (this.restartTimer || this.desiredStopped) return;
    const delay = Math.min(30_000, 1000 * 2 ** this.restartAttempt);
    this.restartAttempt += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.ensureRunning().catch(() => undefined);
    }, delay);
    this.restartTimer.unref?.();
  }

  private spawnDaemon(): boolean {
    if (!this.config) return false;
    const root = findAppRoot(dirname(fileURLToPath(import.meta.url)));
    const devEntry = join(root, 'quarterd', 'main.ts');
    const builtEntry = join(root, 'dist-server', 'quarterd', 'main.js');
    const fromTs = fileURLToPath(import.meta.url).endsWith('.ts');
    const args = fromTs && existsSync(devEntry) ? ['--import', 'tsx', devEntry] : [builtEntry];
    const env: NodeJS.ProcessEnv = { ...process.env };
    // The master key and any one-off pairing env must never reach the
    // daemon (or, through it, an agent CLI).
    delete env.AQ_TOKEN;
    delete env.AQ_QUARTERD_PAIRING;
    delete env.AQ_QUARTERD_URL;
    delete env.AQ_QUARTERD_TOKEN;
    delete env.AQ_QUARTERD_MODE;
    env.AQ_DATA_DIR = this.config.dataDir;
    env.AQ_CONFIG_PATH = this.config.configPath ?? join(root, 'config.local.json');
    env.AQ_QUARTERD_PARENT_PID = String(process.pid);
    this.childStderr = '';
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, args, {
        cwd: root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.lastError = `Could not start the quarterd background program: ${String(err)}`;
      return false;
    }
    this.child = child;
    // A supervised daemon never keeps its parent alive on its own;
    // the office server (or in-flight work) owns the event loop, and
    // quarterd's parent-death watchdog stops it after we exit.
    child.unref();
    (child.stdout as { unref?: () => void } | null)?.unref?.();
    (child.stderr as { unref?: () => void } | null)?.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      process.stdout.write(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      this.childStderr = (this.childStderr + chunk.toString()).slice(-2000);
      process.stderr.write(chunk);
    });
    child.on('exit', (code) => {
      if (this.child === child) this.child = null;
      if (!this.desiredStopped && !this.config?.stopping && code !== 0) {
        this.lastError =
          `The quarterd background program stopped unexpectedly (code ${code}). ` +
          'It restarts automatically; AI work waits until it is back.';
        this.scheduleRestart();
      }
    });
    return true;
  }

  /** Make sure quarterd is running and configured; false = honest offline. */
  async ensureRunning(): Promise<boolean> {
    if (!this.config || this.desiredStopped) return false;
    if (this.socket && this.daemonStatus) {
      await this.configureIfChanged();
      return true;
    }
    if (this.starting) return this.starting;
    this.starting = (async () => {
      try {
        if (await this.attach()) {
          await this.syncRegistration();
          await this.configureIfChanged();
          this.lastError = null;
          return true;
        }
        if (this.incompatible) return false;
        if (!this.child && !this.spawnDaemon()) return false;
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          if (await this.attach()) {
            await this.syncRegistration();
            await this.configureIfChanged();
            this.lastError = null;
            return true;
          }
          if (this.incompatible) return false;
          if (!this.child) break;
          await new Promise((r) => setTimeout(r, 150));
        }
        this.lastError =
          'The quarterd background program did not start. ' +
          (this.childStderr.trim()
            ? `It said: ${this.childStderr.trim().split('\n').slice(-2).join(' ')}`
            : 'Check the office logs, then start it from the Connect screen.');
        return false;
      } finally {
        this.starting = null;
      }
    })();
    return this.starting;
  }

  /**
   * The office config is the owner's recorded choice. If quarterd was
   * started standalone with an env pairing and the office has no
   * registration, adopt the daemon's truth for display (the token is
   * not known to main, so nothing is persisted). If the office has a
   * registration the daemon does not, hand it over.
   */
  private async syncRegistration(): Promise<void> {
    if (!this.config || !this.daemonStatus) return;
    const registration = this.config.quarterdRegistration ?? null;
    const daemon = this.daemonStatus;
    if (registration && (daemon.mode !== 'remote' || daemon.server?.url !== registration.url)) {
      await this.request({
        type: 'register',
        id: nextId('register'),
        serverName: registration.serverName,
        url: registration.url,
        token: registration.token,
      });
    }
  }

  private async configureIfChanged(): Promise<void> {
    if (!this.config || !this.socket) return;
    const { message, fingerprint } = this.configureMessage(this.config);
    if (fingerprint === this.configuredFingerprint) return;
    const reply = await this.request(message as LocalToDaemon & { id: string });
    if (reply?.type === 'configured') this.configuredFingerprint = fingerprint;
  }

  /** Owner pressed Start in the Connect screen. */
  async startDaemon(): Promise<QuarterdStatus> {
    this.desiredStopped = false;
    this.incompatible = null;
    const ok = await this.ensureRunning();
    if (ok) {
      this.audit(
        'quarterd.started',
        "The quarterd background program was started; it runs this computer's AI agents for the office",
      );
    }
    return this.status();
  }

  /** Owner pressed Stop: quarterd stops, CLI work honestly waits. */
  async stopDaemon(): Promise<QuarterdStatus> {
    this.desiredStopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const child = this.child;
    if (this.socket) {
      await this.request({ type: 'shutdown', id: nextId('shutdown') }, 3000);
    }
    this.disconnectSocket();
    if (child && child.exitCode === null) {
      await this.shutdownDaemonProcess(child);
    }
    this.child = null;
    this.daemonStatus = null;
    return this.status();
  }

  private async shutdownDaemonProcess(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null) return;
    // Someone is explicitly awaiting this exit, so the child and the
    // timeout must hold the event loop until it settles (an idle
    // daemon is unref'd; an awaited shutdown is not idle).
    child.ref();
    (child.stdout as { ref?: () => void } | null)?.ref?.();
    (child.stderr as { ref?: () => void } | null)?.ref?.();
    const exited = new Promise<void>((resolvePromise) => {
      child.once('exit', () => resolvePromise());
      setTimeout(resolvePromise, 4000);
    });
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    await exited;
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }

  /** Office shutdown: stop quarterd and its CLI children with us. */
  async shutdown(): Promise<void> {
    this.desiredStopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const child = this.child;
    if (this.socket) {
      await this.request({ type: 'cancel-all', id: nextId('cancel') }, 6000);
      await this.request({ type: 'shutdown', id: nextId('shutdown') }, 3000);
    }
    this.disconnectSocket();
    if (child && child.exitCode === null) await this.shutdownDaemonProcess(child);
    this.child = null;
  }

  /** Synchronous stop for callers that cannot await (shutdown path). */
  stop(): void {
    void this.shutdown().catch(() => undefined);
  }

  /** Stop every CLI quarterd is running (office shutdown path). */
  async cancelAll(): Promise<number> {
    const before = this.daemonStatus?.runningTasks ?? 0;
    if (this.socket) await this.request({ type: 'cancel-all', id: nextId('cancel') }, 6000);
    return before;
  }

  /**
   * Owner registers this host to one named remote server. Persisted
   * first (a crash must not leave a live tunnel nobody recorded),
   * then quarterd (re)starts the tunnel to exactly that server.
   */
  async register(registration: QuarterdRegistration): Promise<QuarterdStatus> {
    if (!this.config) throw new Error('The office is not ready yet. Try again in a moment.');
    writeQuarterdToConfigFile(this.config.configPath ?? 'config.local.json', registration);
    this.config.quarterdRegistration = registration;
    this.desiredStopped = false;
    const ok = await this.ensureRunning();
    if (!ok) {
      throw new Error(
        'The registration was saved, but the quarterd background program is not running, ' +
          'so this computer is not connected to the remote server yet. Start quarterd from the Connect screen.',
      );
    }
    const reply = await this.request({
      type: 'register',
      id: nextId('register'),
      serverName: registration.serverName,
      url: registration.url,
      token: registration.token,
    });
    if (reply?.type === 'ack' && !reply.ok) {
      throw new Error(reply.error ?? 'quarterd refused that registration.');
    }
    return this.status();
  }

  /** Back to local-only: erase the registration, kill the tunnel. */
  async switchToLocalOnly(): Promise<QuarterdStatus> {
    if (!this.config) throw new Error('The office is not ready yet. Try again in a moment.');
    const previous = this.config.quarterdRegistration ?? null;
    writeQuarterdToConfigFile(this.config.configPath ?? 'config.local.json', null);
    this.config.quarterdRegistration = null;
    if (this.socket) {
      await this.request({ type: 'local-only', id: nextId('local-only') });
    } else if (!previous) {
      this.audit(
        'quarterd.local-only',
        "This computer's AI agents are local-only; no remote server may use them",
      );
    } else {
      this.audit(
        'quarterd.local-only',
        `Remote server "${previous.serverName}" was disconnected; this computer's AI agents are local-only again and remote tasks are refused`,
      );
    }
    return this.status();
  }

  /**
   * Run one local CLI task through quarterd — the same execution path
   * a remote server's task takes on this host. Main never spawns the
   * subscription CLI itself.
   */
  async dispatchLocal(
    config: AppConfig,
    req: LocalTaskRequest,
  ): Promise<{
    ok: boolean;
    output: string;
    error: string | null;
    failureKind?: 'auth' | 'quota';
    session?: SessionOutcome;
    continuation?: import('../shared/continuation.js').ContinuationVerdict;
  }> {
    this.bind(config);
    if (this.desiredStopped) {
      return {
        ok: false,
        output: '',
        error:
          "The quarterd background program is stopped, so this computer's AI cannot run. " +
          'Start it from the Connect screen, then dispatch again. Nothing was run.',
      };
    }
    const ok = await this.ensureRunning();
    if (!ok || !this.socket) {
      return {
        ok: false,
        output: '',
        error:
          this.incompatible ??
          "The quarterd background program is not running, so this computer's AI cannot run right now. " +
            'Start it from the Connect screen, then dispatch again. Nothing was run.',
      };
    }
    const taskId = `${req.taskId}:${nextId('run')}`;
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        this.pendingTasks.delete(taskId);
        this.updateSocketRef();
        resolvePromise({
          ok: false,
          output: '',
          error: req.outward
            ? 'quarterd did not report back in time, so whether this outward task went through is unknown. Check before approving or dispatching again.'
            : 'quarterd did not report back in time. The task may still be running on this computer; check the Connect screen status before dispatching again.',
        });
      }, 20 * 60_000);
      timer.unref?.();
      this.pendingTasks.set(taskId, {
        resolve: resolvePromise,
        timer,
        outward: req.outward === true && req.phase !== 'draft',
      });
      this.updateSocketRef();
      const sent = this.send({
        type: 'task',
        taskId,
        brain: req.brain,
        prompt: req.prompt,
        model: req.model,
        phase: req.phase,
        outward: req.outward,
        approvalId: req.approvalId,
        cwd: req.cwd,
        employee: req.employee,
        session: req.session,
        continuation: req.continuation,
        envSnapshot: this.envSnapshot(config),
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingTasks.delete(taskId);
        this.updateSocketRef();
        resolvePromise({
          ok: false,
          output: '',
          error:
            'The quarterd background program is not reachable, so this task was not run. Start it from the Connect screen, then dispatch again.',
        });
      }
    });
  }

  /**
   * Boss cancelled one task's loop: quarterd kills that task's
   * current CLI run and refuses its further rounds. Best-effort —
   * main's own stop flag still parks the task if quarterd is gone.
   */
  async cancelTask(taskKey: string, kill = true): Promise<void> {
    if (this.socket) {
      await this.request({ type: 'cancel-task', id: nextId('cancel-task'), taskKey, kill }, 6000).catch(
        () => undefined,
      );
    }
  }

  /** CLI probe (version/account/models) through quarterd. */
  async probe(
    command: string,
    args: string[],
    timeoutMs = 8000,
  ): Promise<{ ok: boolean; code: number | null; out: string }> {
    if (this.desiredStopped) return { ok: false, code: null, out: '' };
    if (!this.config) {
      // A probe before the office bound a config (unit tests): use a
      // throwaway data directory; the daemon is generic for probes.
      const { mkdtempSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const dataDir = mkdtempSync(join(tmpdir(), 'aq-quarterd-probe-'));
      this.config = {
        dataDir,
        configPath: join(dataDir, 'config.local.json'),
        adapters: {},
        draftAdapters: {},
        draftRiskAcknowledged: [],
        draftUseEmployeeWorkspace: true,
        workspaces: [join(dataDir, 'workspaces')],
        allowedHosts: [],
        allowedOrigins: [],
        port: 0,
        token: '',
        devMode: false,
      } as AppConfig;
    }
    const ok = await this.ensureRunning();
    if (!ok || !this.socket) return { ok: false, code: null, out: '' };
    const probeId = nextId('probe');
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        this.pendingProbes.delete(probeId);
        this.updateSocketRef();
        resolvePromise({ ok: false, code: null, out: '' });
      }, timeoutMs + 5000);
      timer.unref?.();
      this.pendingProbes.set(probeId, { resolve: resolvePromise, timer });
      this.updateSocketRef();
      if (!this.send({ type: 'probe', probeId, command, args, timeoutMs })) {
        clearTimeout(timer);
        this.pendingProbes.delete(probeId);
        this.updateSocketRef();
        resolvePromise({ ok: false, code: null, out: '' });
      }
    });
  }
}

/** The one manager main's adapters/services dispatch through. */
export const localQuarterd = new QuarterdHost();

/**
 * Persist (or erase) the quarterd registration in config.local.json,
 * preserving every other setting. Same tmp+rename+0600 pattern as
 * the office-address writer. Main owns the settings file; quarterd
 * owns the tunnel it describes.
 */
export function writeQuarterdToConfigFile(
  configPath: string,
  registration: QuarterdRegistration | null,
): void {
  let local: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      local = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    } catch {
      throw new Error(
        'Your settings file could not be read, so the change was not saved. Nothing was changed.',
      );
    }
  }
  if (typeof local.schemaVersion !== 'number') local.schemaVersion = CONFIG_SCHEMA_VERSION;
  if (registration) {
    local.quarterd = {
      mode: 'remote',
      serverName: registration.serverName,
      url: registration.url,
      token: registration.token,
    };
  } else {
    // Local-only is the default; no section means nobody remote.
    delete local.quarterd;
  }
  const tmp = `${configPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(local, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, configPath);
  try {
    chmodSync(configPath, 0o600);
  } catch {
    /* Windows: POSIX modes unsupported; file is still local-only. */
  }
}
