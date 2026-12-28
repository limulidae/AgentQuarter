import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { createPaseoClient } from '@getpaseo/client';
import { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import type { AdapterKind } from '../shared/types.js';
import type { SessionOutcome } from '../shared/session.js';
import {
  childEnv,
  classifyCliFailure,
  friendlyCliName,
  killProcessTree,
  sanitizePassEnv,
  type RunResult,
} from './cliProbe.js';
import type { AppConfig } from './config.js';

/**
 * The Paseo executor: Agent Quarter's only execution layer for
 * subscription-CLI brains, and the sole importer of @getpaseo/*.
 *
 * AQ bundles a pinned Paseo (see PASEO_VERSION) and runs its daemon
 * itself: isolated home under <dataDir>/paseo, loopback-only listen
 * address on a free port, generated password (0600 file in dataDir),
 * relay off unless the owner switches it on in the devices drawer
 * (master-only), secret-stripped environment. A Paseo daemon
 * the user already runs (default port 6767) is detected and reported
 * in status, never adopted: AQ always supervises its own, so version
 * and home are known. Version mismatch / missing / stopped daemon is
 * a plain error with a restart action — never a fake success.
 *
 * Division of labour: main owns org, tasks, approvals, routines,
 * verification, budget, and continuation parsing (AQ_STATUS). This
 * executor owns daemon lifecycle, provider mapping, draft tool
 * restrictions (best-effort, honestly labeled — see draftPolicyFor),
 * per-employee agent sessions, cancel, and timeouts.
 *
 * Sessions: one Paseo agent per employee + slot (normal /
 * confidential; confidential agents are background agents), resumed
 * by id. Draft-phase and architect-planning runs deliberately do NOT
 * reuse that agent: its mode/tool policy were fixed at creation for
 * normal work, so a draft on it could act before approval. Drafts
 * get a fresh ephemeral agent created with the draft restrictions
 * and deleted afterwards; continuity rides in the prompt summary.
 */

export const PASEO_VERSION = '0.22.4';
const DEFAULT_PASEO_PORT = 6767;

/** AQ adapter kind -> Paseo provider id. Grok Build / legacy Cursor
 *  and Gemini are ACP providers AQ registers in the daemon home. */
export const PASEO_PROVIDER_BY_ADAPTER: Partial<Record<AdapterKind, string>> = {
  'claude-code': 'claude',
  codex: 'codex',
  copilot: 'copilot',
  opencode: 'opencode',
  antigravity: 'antigravity',
  'muse-code': 'muse',
  grok: 'grok',
  cursor: 'grok',
  gemini: 'gemini',
};

export function paseoProviderFor(adapter: AdapterKind): string | null {
  return PASEO_PROVIDER_BY_ADAPTER[adapter] ?? null;
}

/** Adapters whose draft restriction needs a plan/strict mode the
 *  provider actually lists; without one the draft is blocked. */
const DRAFT_MODE_REQUIRED: AdapterKind[] = [
  'copilot',
  'antigravity',
  'muse-code',
  'grok',
  'cursor',
  'gemini',
];

export const DRAFT_SAFE_ADAPTERS: AdapterKind[] = ['mock', 'openai-compatible'];
export const DRAFT_RESTRICTED_ADAPTERS: AdapterKind[] = [
  'claude-code',
  'codex',
  'opencode',
  ...DRAFT_MODE_REQUIRED,
];
export const DEFAULT_DRAFT_READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'];

/**
 * Credential files a Claude draft must never read, wherever they sit
 * (carried over from the retired quarterd draft denylist): a
 * prompt-injected draft must not pull secrets into the text the boss
 * then approves. Denied for Read/Grep/Glob alike so the three cannot
 * drift apart. Best-effort: provider enforcement, not a sandbox.
 */
export const DRAFT_SECRET_PATHS = [
  '**/.env',
  '**/.env.*',
  '**/.envrc',
  '**/config.local.json',
  '**/.session-token',
  '**/paseo-password',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '**/*.pfx',
  '**/id_rsa*',
  '**/id_ed25519*',
  '**/id_ecdsa*',
  '**/.netrc',
  '**/.npmrc',
  '**/.git-credentials',
  '**/credentials.json',
  '~/.ssh/**',
  '~/.aws/**',
  '~/.gnupg/**',
  '~/.config/gh/**',
];

export interface DraftPolicy {
  modeId?: string;
  options?: Record<string, unknown>;
  toolPolicy: {
    preapproved: { kind: 'tool'; name: string }[];
    unmatched: 'deny';
    denyMessage: string;
  };
  /** Plain label of what actually restricts this draft. */
  label: string;
}

export type DraftPlan =
  | { kind: 'no-tools' }
  | { kind: 'restricted'; policy: DraftPolicy }
  | { kind: 'acknowledged'; policy: DraftPolicy }
  | { kind: 'blocked'; error: string };

const DRAFT_DENY_MESSAGE =
  'Draft phase: this tool is not allowed before the boss approves the draft. ' +
  'Produce the draft/plan only; do not act outward.';

function draftToolPolicy(preapprovedNames: string[]): DraftPolicy['toolPolicy'] {
  return {
    preapproved: [...new Set(preapprovedNames)].map((name) => ({ kind: 'tool' as const, name })),
    unmatched: 'deny',
    denyMessage: DRAFT_DENY_MESSAGE,
  };
}

/** Pick a plan/strict mode from what the provider lists, if any. */
export function planModeFrom(modes: { id: string; label?: string }[] | undefined): string | null {
  if (!modes) return null;
  const byId = modes.find((m) => /(^|[-_])(plan|planning|ask|read-only|readonly|strict)([-_]|$)/i.test(m.id));
  if (byId) return byId.id;
  const byLabel = modes.find((m) => /\b(plan|planning|ask|read[- ]only|strict)\b/i.test(m.label ?? ''));
  return byLabel?.id ?? null;
}

/**
 * Draft-phase restriction per adapter. Best-effort and labeled as
 * such: Paseo's toolPolicy only decides permission requests the
 * provider sends to the daemon, and provider modes/options are the
 * provider's own enforcement. Where no restriction can be named
 * (no plan mode listed), the draft is blocked unless the owner
 * explicitly acknowledged the risk in config.local.json.
 *
 * `modes` is the provider's listed modes when known (undefined =
 * not checked yet; adapters that require a listed mode block then).
 */
export function draftPolicyFor(
  adapter: AdapterKind,
  modes?: { id: string; label?: string }[],
  opts?: { readOnlyTools?: string[]; acknowledged?: boolean },
): DraftPlan {
  if (DRAFT_SAFE_ADAPTERS.includes(adapter)) return { kind: 'no-tools' };
  const acknowledged = opts?.acknowledged === true;
  const blocked = (why: string): DraftPlan =>
    acknowledged
      ? {
          kind: 'acknowledged',
          policy: {
            toolPolicy: draftToolPolicy([]),
            label: `owner-acknowledged draft risk (${why}); tool policy denies unlisted tools`,
          },
        }
      : {
          kind: 'blocked',
          error:
            `Draft phase blocked for ${adapter}: ${why}, so an outward-action draft could ` +
            `act before approval. Give this employee a brain with a restricted draft mode ` +
            `(Claude Code, Codex, OpenCode), or explicitly add "${adapter}" to ` +
            `acknowledgeDraftRisk in config.local.json if you accept the risk.`,
        };
  switch (adapter) {
    case 'claude-code': {
      const readOnly = (opts?.readOnlyTools?.length ? opts.readOnlyTools : DEFAULT_DRAFT_READ_ONLY_TOOLS)
        .map((t) => t.replace(/\(.*$/, '').trim())
        .filter((t) => /^[A-Za-z][A-Za-z0-9_-]*$/.test(t) && t !== 'Bash');
      return {
        kind: 'restricted',
        policy: {
          modeId: 'plan',
          options: {
            disallowedTools: [
              'Edit',
              'Write',
              'NotebookEdit',
              'Bash',
              'WebFetch',
              'WebSearch',
              ...['Read', 'Grep', 'Glob'].flatMap((tool) =>
                DRAFT_SECRET_PATHS.map((path) => `${tool}(${path})`),
              ),
            ],
          },
          toolPolicy: draftToolPolicy(readOnly),
          label:
            'Claude plan mode + disallowed write/bash/web tools + deny-unlisted tool policy (best-effort)',
        },
      };
    }
    case 'codex':
      return {
        kind: 'restricted',
        policy: {
          options: {
            sandbox_mode: 'read-only',
            approval_policy: 'never',
            web_search: 'disabled',
          },
          toolPolicy: draftToolPolicy([]),
          label: 'Codex read-only sandbox, approvals never, web search disabled (best-effort)',
        },
      };
    case 'opencode':
      return {
        kind: 'restricted',
        policy: {
          modeId: 'plan',
          options: {
            permission: { edit: 'deny', bash: 'deny', webfetch: 'deny', external_directory: 'deny' },
          },
          toolPolicy: draftToolPolicy(['read', 'grep', 'glob', 'list']),
          label: 'OpenCode plan mode + permission deny for edit/bash/web (best-effort)',
        },
      };
    default: {
      if (!DRAFT_MODE_REQUIRED.includes(adapter)) {
        return blocked('no draft restriction is known for this runtime');
      }
      const modeId = planModeFrom(modes);
      if (!modeId) {
        return blocked(
          modes === undefined
            ? 'its plan/strict draft mode could not be confirmed with the executor'
            : 'it offers no plan/strict mode for drafts',
        );
      }
      return {
        kind: 'restricted',
        policy: {
          modeId,
          toolPolicy: draftToolPolicy([]),
          label: `${adapter} ${modeId} mode + deny-unlisted tool policy (best-effort)`,
        },
      };
    }
  }
}

/** resolveDraftPlan shape kept for dispatch/setup/architect callers.
 *  Mode-required adapters report restricted here (the executor checks
 *  the provider's actual modes at run time and blocks plainly then);
 *  acknowledged adapters report acknowledged. */
export function resolveDraftPlan(
  config: { draftRiskAcknowledged?: AdapterKind[]; draftReadOnlyTools?: string[] },
  model: { adapter: AdapterKind },
): DraftPlan {
  const acknowledged = (config.draftRiskAcknowledged ?? []).includes(model.adapter);
  if (DRAFT_MODE_REQUIRED.includes(model.adapter) && !acknowledged) {
    // Optimistic at planning time, enforced at run time: the mode
    // list only exists once the daemon is up, and blocking every
    // such brain in the UI before that check would be its own lie.
    return {
      kind: 'restricted',
      policy: {
        toolPolicy: draftToolPolicy([]),
        label: 'plan/strict mode checked with the provider at run time (best-effort)',
      },
    };
  }
  return draftPolicyFor(model.adapter, undefined, {
    readOnlyTools: config.draftReadOnlyTools,
    acknowledged,
  });
}

// ---- SDK surface (injectable for tests) -----------------------------

export interface PaseoWaitResult {
  status: 'idle' | 'error' | 'permission' | 'timeout';
  error: string | null;
  lastMessage: string | null;
  /** Agent snapshot; pendingPermissions carries requests to answer. */
  final?: { pendingPermissions?: { id: string; name?: string }[] } | null;
}

export interface PaseoMode {
  id: string;
  label?: string;
  /** Provider says this mode runs without permission prompts. */
  isUnattended?: boolean;
}

/** Mode that runs execute-phase work without permission prompts, if
 *  the provider lists one (Claude bypass, Codex/Antigravity
 *  full-access). Execute phase is work the boss already assigned or
 *  approved; nobody sits inside AQ to answer prompts. Providers with
 *  no unattended mode (Grok Build ACP) get their permission requests
 *  approved by the executor instead — execute phase only, never
 *  draft. */
export function unattendedModeFrom(modes: PaseoMode[] | undefined): string | null {
  return modes?.find((m) => m.isUnattended)?.id ?? null;
}

export interface PaseoAgentHandleLike {
  id: string;
  waitForFinish(timeoutMs?: number): Promise<PaseoWaitResult>;
  send(text: string): Promise<void>;
  timeline: { refetch(options?: Record<string, unknown>): Promise<unknown> };
}

export interface PaseoProviderEntry {
  provider: string;
  status: string;
  enabled?: boolean;
  error?: string;
  models?: { id: string; isDefault?: boolean }[];
  modes?: PaseoMode[];
  defaultModeId?: string | null;
}

export interface PaseoClientLike {
  connect(): Promise<void>;
  close(): Promise<void>;
  agents: {
    create(options: Record<string, unknown>): Promise<PaseoAgentHandleLike>;
    ref(id: string): PaseoAgentHandleLike;
  };
  providers: {
    snapshot(options?: Record<string, unknown>): Promise<{ entries?: PaseoProviderEntry[] }>;
    listModes(provider: string): Promise<{ modes?: PaseoMode[]; error?: string }>;
    listModels(provider: string): Promise<unknown>;
    diagnostic(provider: string): Promise<unknown>;
  };
}

export interface DaemonClientLike {
  connect(): Promise<void>;
  close(): Promise<void>;
  cancelAgent(agentId: string): Promise<void>;
  deleteAgent(agentId: string): Promise<void>;
  respondToPermission(
    agentId: string,
    requestId: string,
    response: { behavior: 'allow' } | { behavior: 'deny'; message?: string },
  ): Promise<void>;
  patchDaemonConfig(config: {
    relay: { enabled: boolean };
  }): Promise<{ config?: { relay?: { enabled?: boolean } } }>;
  getDaemonPairingOffer(): Promise<{ url: string; qr?: string | null; relayEnabled: boolean }>;
}

export interface PaseoSdk {
  createClient(config: { url: string; password: string }): PaseoClientLike;
  createDaemonClient(config: { url: string; password: string }): DaemonClientLike;
}

const realSdk: PaseoSdk = {
  createClient: (config) =>
    createPaseoClient({ url: config.url, password: config.password }) as unknown as PaseoClientLike,
  createDaemonClient: (config) =>
    new DaemonClient({
      url: config.url,
      clientId: 'agent-quarter',
      password: config.password,
    }) as unknown as DaemonClientLike,
};

export interface ExecutorRunInput {
  adapter: AdapterKind;
  /** Specific model name; '' = provider default. */
  model: string;
  prompt: string;
  cwd: string;
  phase: 'draft' | 'execute';
  confidential?: boolean;
  employeeName: string;
  taskId: string;
  /** Existing session agent id to resume (execute phase only). */
  sessionAgentId?: string | null;
  /** True when this run should establish/keep a session agent. */
  sessionEligible?: boolean;
  timeoutMs?: number;
}

export interface ExecutorStatus {
  state: 'stopped' | 'starting' | 'running' | 'error';
  /** Pinned bundled Paseo version. */
  version: string;
  port: number | null;
  pid: number | null;
  home: string | null;
  relayEnabled: boolean;
  runningTasks: number;
  /** A Paseo daemon the user runs themselves (default port), if seen.
   *  Reported only; AQ never adopts it. */
  existingDaemon: { detected: boolean; port: number };
  providers: { provider: string; status: string; error?: string }[];
  error: string | null;
}

export interface PaseoExecutorDeps {
  sdk?: PaseoSdk;
  spawnDaemon?: (command: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  fetchHealth?: (port: number, timeoutMs: number) => Promise<boolean>;
  paseoCliBin?: () => string;
  /** Stop a leftover daemon in our home (tests inject a recorder). */
  stopOrphanDaemon?: (bin: string, home: string) => Promise<void>;
}

/** A previous AQ process that died without shutdown leaves its
 *  detached daemon holding our isolated home; a fresh daemon then
 *  refuses to start. Stop the leftover through Paseo's own CLI
 *  (`daemon stop --home`), bounded and best-effort. */
function defaultStopOrphanDaemon(bin: string, home: string): Promise<void> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [bin, 'daemon', 'stop', '--home', home, '--json'], {
      env: childEnv(),
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolvePromise();
    }, 15_000);
    child.once('error', () => {
      clearTimeout(timer);
      resolvePromise();
    });
    child.once('exit', () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

function defaultPaseoCliBin(): string {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve('@getpaseo/cli/package.json');
  return join(dirname(pkgPath), 'bin', 'paseo');
}

async function defaultFetchHealth(port: number, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as { status?: unknown } | null;
    return body?.status === 'ok';
  } catch {
    return false;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    sleep(ms).then(() => {
      throw new Error(`${label} timed out after ${Math.round(ms / 1000)}s`);
    }),
  ]);
}

/** Assistant text from a timeline page, defensively (shape varies by
 *  provider): last assistant/message item carrying text wins. */
export function timelineText(page: unknown): string {
  const items: unknown[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    const type = typeof record.type === 'string' ? record.type : '';
    const role = typeof record.role === 'string' ? record.role : '';
    if (/assistant|message/i.test(type) || role === 'assistant') items.push(record);
    for (const entry of Object.values(record)) walk(entry, depth + 1);
  };
  walk(page, 0);
  for (let i = items.length - 1; i >= 0; i--) {
    const record = items[i] as Record<string, unknown>;
    for (const key of ['text', 'content', 'message', 'finalText']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
      if (Array.isArray(value)) {
        const joined = value
          .map((part) =>
            part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
              ? ((part as { text: string }).text as string)
              : '',
          )
          .join('')
          .trim();
        if (joined) return joined;
      }
    }
  }
  return '';
}

export class PaseoExecutor {
  private config: AppConfig | null = null;
  private sdk: PaseoSdk;
  private injectedSdk: boolean;
  private spawnDaemon: NonNullable<PaseoExecutorDeps['spawnDaemon']>;
  private fetchHealth: NonNullable<PaseoExecutorDeps['fetchHealth']>;
  private paseoCliBin: () => string;
  private stopOrphanDaemon: (bin: string, home: string) => Promise<void>;
  private child: ChildProcess | null = null;
  private client: PaseoClientLike | null = null;
  private daemonClient: DaemonClientLike | null = null;
  private state: ExecutorStatus['state'] = 'stopped';
  private port: number | null = null;
  private error: string | null = null;
  private providers: ExecutorStatus['providers'] = [];
  private providerEntries: PaseoProviderEntry[] = [];
  private existingDaemon = { detected: false, port: DEFAULT_PASEO_PORT };
  private starting: Promise<void> | null = null;
  /** taskId -> agentId for cancel. */
  private running = new Map<string, string>();
  private modesCache = new Map<string, { at: number; modes: PaseoMode[] }>();
  /** Relay (remote pairing) on/off; persisted in the daemon home
   *  config, off unless the owner switched it on. */
  private relayEnabled = false;
  /** taskIds the boss stopped mid-run; their result is a stop,
   *  never a success (a cancelled agent's lastMessage can be the
   *  prompt echo). */
  private cancelledTasks = new Set<string>();
  private logTail: string[] = [];

  constructor(deps: PaseoExecutorDeps = {}) {
    this.sdk = deps.sdk ?? realSdk;
    this.injectedSdk = deps.sdk !== undefined;
    this.spawnDaemon =
      deps.spawnDaemon ??
      ((command, args, env) =>
        spawn(command, args, {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        }));
    this.fetchHealth = deps.fetchHealth ?? defaultFetchHealth;
    this.paseoCliBin = deps.paseoCliBin ?? defaultPaseoCliBin;
    this.stopOrphanDaemon = deps.stopOrphanDaemon ?? defaultStopOrphanDaemon;
  }

  bind(config: AppConfig): void {
    this.config = config;
  }

  private home(): string {
    return join(this.config?.dataDir ?? join(process.cwd(), 'data'), 'paseo');
  }

  status(): ExecutorStatus {
    return {
      state: this.state,
      version: PASEO_VERSION,
      port: this.port,
      pid: this.child?.pid ?? null,
      home: this.config ? this.home() : null,
      relayEnabled: this.relayEnabled,
      runningTasks: this.running.size,
      existingDaemon: { ...this.existingDaemon },
      providers: this.providers,
      error: this.error,
    };
  }

  /** ACP provider registration written into our isolated daemon home.
   *  Command overrides come from the owner's adapter templates. */
  paseoHomeConfig(): Record<string, unknown> {
    const grokCommand = this.config?.adapters.grok?.command || 'grok';
    const geminiCommand = this.config?.adapters.gemini?.command || 'gemini';
    return {
      agents: {
        providers: {
          grok: { extends: 'acp', label: 'Grok Build', command: [grokCommand, 'acp'] },
          gemini: { extends: 'acp', label: 'Gemini CLI', command: [geminiCommand, '--acp'] },
        },
      },
    };
  }

  private writeHomeConfig(home: string): void {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = join(home, 'config.json');
    let existing: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      /* first run or unreadable: our registration below is the base */
    }
    const ours = this.paseoHomeConfig() as {
      agents: { providers: Record<string, unknown> };
    };
    const existingAgents =
      existing.agents && typeof existing.agents === 'object'
        ? (existing.agents as Record<string, unknown>)
        : {};
    const existingProviders =
      existingAgents.providers && typeof existingAgents.providers === 'object'
        ? (existingAgents.providers as Record<string, unknown>)
        : {};
    const existingDaemon =
      existing.daemon && typeof existing.daemon === 'object'
        ? (existing.daemon as Record<string, unknown>)
        : {};
    const existingRelay =
      existingDaemon.relay && typeof existingDaemon.relay === 'object'
        ? (existingDaemon.relay as Record<string, unknown>)
        : {};
    // Relay is off unless the owner switched it on (the choice lives
    // here in the daemon home; patchDaemonConfig updates it live).
    this.relayEnabled = existingRelay.enabled === true;
    const merged = {
      ...existing,
      daemon: {
        ...existingDaemon,
        relay: { ...existingRelay, enabled: this.relayEnabled },
      },
      agents: {
        ...existingAgents,
        providers: { ...existingProviders, ...ours.agents.providers },
      },
    };
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  }

  private password(): string {
    const file = join(this.config!.dataDir, 'paseo-password');
    try {
      const existing = readFileSync(file, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{16,}$/.test(existing)) return existing;
    } catch {
      /* first run: generate below */
    }
    const password = randomBytes(24).toString('base64url');
    mkdirSync(this.config!.dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, `${password}\n`, { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      /* Windows: POSIX modes unsupported */
    }
    return password;
  }

  /** Daemon environment: secret-stripped like every agent child, plus
   *  only the PASEO_* settings AQ itself chooses. */
  daemonEnv(port: number, password: string): NodeJS.ProcessEnv {
    // Inherited PASEO_* variables must not steer AQ's daemon (an
    // ambient PASEO_RELAY_ENABLED would also make the relay switch
    // immutable). Relay on/off lives in the daemon home config.
    const base = Object.fromEntries(Object.entries(childEnv()).filter(([key]) => !/^PASEO_/i.test(key)));
    return {
      ...base,
      PASEO_LISTEN: `127.0.0.1:${port}`,
      PASEO_PASSWORD: password,
    };
  }

  async start(): Promise<ExecutorStatus> {
    if (
      process.env.AQ_EXECUTOR === 'off' ||
      // Unit tests inject a fake executor; never spawn a real daemon
      // (or spend a real subscription) from a test process.
      (process.env.NODE_TEST_CONTEXT && !this.injectedSdk && process.env.AQ_EXECUTOR !== 'on')
    ) {
      this.state = 'stopped';
      this.error = 'The AI executor is switched off (AQ_EXECUTOR=off), so subscription brains cannot run.';
      return this.status();
    }
    if (this.state === 'running') return this.status();
    if (!this.starting) {
      this.starting = this.startOnce().finally(() => {
        this.starting = null;
      });
    }
    await this.starting;
    return this.status();
  }

  private async startOnce(): Promise<void> {
    if (!this.config) {
      this.state = 'error';
      this.error = 'The AI executor is not configured yet.';
      return;
    }
    this.state = 'starting';
    this.error = null;
    // Report (never adopt) a daemon the user already runs.
    this.existingDaemon = {
      detected: await this.fetchHealth(DEFAULT_PASEO_PORT, 800).catch(() => false),
      port: DEFAULT_PASEO_PORT,
    };
    const home = this.home();
    try {
      this.writeHomeConfig(home);
      const password = this.password();
      const port = await freePort();
      let bin: string;
      try {
        bin = this.paseoCliBin();
      } catch {
        throw new Error(
          `The bundled Paseo ${PASEO_VERSION} program is missing from this install. ` +
            'Reinstall Agent Quarter, then press Restart executor.',
        );
      }
      if (!existsSync(bin)) {
        throw new Error(
          `The bundled Paseo ${PASEO_VERSION} program is missing from this install. ` +
            'Reinstall Agent Quarter, then press Restart executor.',
        );
      }
      // Leftover daemon from a previous AQ process that died
      // without shutdown: it holds this home, so stop it first
      // (only when its pid file names a live process).
      try {
        const pidInfo = JSON.parse(readFileSync(join(home, 'paseo.pid'), 'utf8')) as {
          pid?: unknown;
        };
        if (typeof pidInfo.pid === 'number' && pidInfo.pid > 0) {
          let alive = false;
          try {
            process.kill(pidInfo.pid, 0);
            alive = true;
          } catch {
            alive = false;
          }
          if (alive) await this.stopOrphanDaemon(bin, home).catch(() => undefined);
        }
      } catch {
        /* no pid file: first run, nothing to stop */
      }
      this.logTail = [];
      const child = this.spawnDaemon(
        process.execPath,
        [bin, 'daemon', 'run', '--home', home],
        this.daemonEnv(port, password),
      );
      this.child = child;
      this.port = port;
      const onData = (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n')) {
          if (line.trim()) this.logTail.push(line.slice(0, 300));
        }
        this.logTail = this.logTail.slice(-20);
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      let exited = false;
      child.once('exit', () => {
        exited = true;
        if (this.child === child && this.state === 'running') {
          this.state = 'error';
          this.error =
            'The Paseo executor stopped unexpectedly. Press Restart executor; ' +
            'tasks that were running did not finish.';
          this.client = null;
          this.daemonClient = null;
        }
      });
      const deadline = Date.now() + 30_000;
      let healthy = false;
      while (Date.now() < deadline) {
        if (exited) break;
        if (await this.fetchHealth(port, 1500).catch(() => false)) {
          healthy = true;
          break;
        }
        await sleep(250);
      }
      if (!healthy) {
        const tail = this.logTail
          .filter((l) => /error|invalid|failed/i.test(l))
          .slice(-2)
          .join(' ');
        throw new Error(
          `The Paseo ${PASEO_VERSION} executor did not start${tail ? `: ${tail}` : ''}. ` +
            'Press Restart executor to try again.',
        );
      }
      const url = `ws://127.0.0.1:${port}/ws`;
      this.client = this.sdk.createClient({ url, password });
      this.daemonClient = this.sdk.createDaemonClient({ url, password });
      await withTimeout(this.client.connect(), 15_000, 'Paseo executor connection');
      await withTimeout(this.daemonClient.connect(), 15_000, 'Paseo executor connection');
      this.state = 'running';
      await this.refreshProviders().catch(() => undefined);
    } catch (err) {
      this.state = 'error';
      this.error = err instanceof Error ? err.message : String(err);
      await this.stopChild().catch(() => undefined);
      this.client = null;
      this.daemonClient = null;
      this.port = null;
    }
  }

  /** Provider snapshot with a hard timeout (waitForReady can hang on
   *  some providers; snapshot + timeout is the honest read). */
  async refreshProviders(): Promise<ExecutorStatus['providers']> {
    if (!this.client) return this.providers;
    const snapshot = await withTimeout(this.client.providers.snapshot(), 8000, 'Provider list');
    this.providerEntries = snapshot.entries ?? [];
    this.providers = this.providerEntries.map((entry) => ({
      provider: entry.provider,
      status: entry.status,
      ...(entry.error ? { error: entry.error } : {}),
    }));
    return this.providers;
  }

  private async stopChild(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (child) await killProcessTree(child).catch(() => undefined);
  }

  async stop(): Promise<ExecutorStatus> {
    await this.cancelAll().catch(() => 0);
    await this.client?.close().catch(() => undefined);
    await this.daemonClient?.close().catch(() => undefined);
    this.client = null;
    this.daemonClient = null;
    await this.stopChild();
    this.state = 'stopped';
    this.port = null;
    this.error = null;
    return this.status();
  }

  async restart(): Promise<ExecutorStatus> {
    await this.stop();
    return this.start();
  }

  async shutdown(): Promise<void> {
    await this.stop();
  }

  /** Cancel the running agent for one office task. Returns 1 when an
   *  agent was asked to stop, 0 when nothing was running for it. */
  async cancel(taskId: string): Promise<number> {
    const agentId = this.running.get(taskId);
    if (!agentId || !this.daemonClient) return 0;
    this.cancelledTasks.add(taskId);
    await this.daemonClient.cancelAgent(agentId).catch(() => undefined);
    return 1;
  }

  async cancelAll(): Promise<number> {
    const agentIds = [...new Set(this.running.values())];
    if (!this.daemonClient) return 0;
    await Promise.all(agentIds.map((id) => this.daemonClient!.cancelAgent(id).catch(() => undefined)));
    return agentIds.length;
  }

  /** Delete a session agent (boss reset / brain switch). Best-effort:
   *  the record is cleared by main either way. */
  async deleteAgent(agentId: string): Promise<boolean> {
    if (!agentId) return false;
    if (this.state !== 'running') await this.start();
    if (!this.daemonClient) return false;
    try {
      await this.daemonClient.deleteAgent(agentId);
      return true;
    } catch {
      return false;
    }
  }

  /** Switch Paseo relay (remote pairing) on or off. Master-only at
   *  the route layer: a paired relay device gets full control of
   *  this computer's AI through Paseo, so this is the owner's call
   *  on this computer. Turning it off is the revoke. */
  async setRelayEnabled(enabled: boolean): Promise<ExecutorStatus> {
    if (this.state !== 'running') await this.start();
    if (this.state !== 'running' || !this.daemonClient) {
      throw new Error(this.error ?? 'The Paseo executor is not running, so relay cannot be changed.');
    }
    const result = await withTimeout(
      this.daemonClient.patchDaemonConfig({ relay: { enabled } }),
      15_000,
      'Relay switch',
    );
    this.relayEnabled = result.config?.relay?.enabled ?? enabled;
    return this.status();
  }

  /** Pairing offer (QR/link) for the Paseo app. The URL is a
   *  credential: master-only at the route layer, never logged. */
  async pairingOffer(): Promise<{ url: string; relayEnabled: boolean }> {
    if (this.state !== 'running') await this.start();
    if (this.state !== 'running' || !this.daemonClient) {
      throw new Error(this.error ?? 'The Paseo executor is not running, so there is no pairing code.');
    }
    const offer = await withTimeout(this.daemonClient.getDaemonPairingOffer(), 15_000, 'Pairing code');
    this.relayEnabled = offer.relayEnabled;
    return { url: offer.url, relayEnabled: offer.relayEnabled };
  }

  private async modesFor(provider: string): Promise<PaseoMode[] | undefined> {
    const cached = this.modesCache.get(provider);
    if (cached && Date.now() - cached.at < 60_000) return cached.modes;
    const entry = this.providerEntries.find((e) => e.provider === provider);
    if (entry?.modes?.length) {
      // Cache only a list that actually offers a draft mode: a
      // provider still loading may list partial modes, and caching
      // that would block drafts for a minute after it is ready.
      if (planModeFrom(entry.modes) || unattendedModeFrom(entry.modes)) {
        this.modesCache.set(provider, { at: Date.now(), modes: entry.modes });
      }
      return entry.modes;
    }
    if (!this.client) return undefined;
    try {
      const result = await withTimeout(this.client.providers.listModes(provider), 8000, 'Provider modes');
      if (result.error || !result.modes) return undefined;
      if (planModeFrom(result.modes) || unattendedModeFrom(result.modes)) {
        this.modesCache.set(provider, { at: Date.now(), modes: result.modes });
      }
      return result.modes;
    } catch {
      return undefined;
    }
  }

  /** provider/model string; empty model takes the snapshot default
   *  when known, else the bare provider (its own default). */
  providerModelString(provider: string, model: string): string {
    if (model.trim()) return `${provider}/${model.trim()}`;
    const entry = this.providerEntries.find((e) => e.provider === provider);
    const fallback = entry?.models?.find((m) => m.isDefault) ?? entry?.models?.[0];
    return fallback ? `${provider}/${fallback.id}` : provider;
  }

  /** Per-agent env: only the sign-in variables the owner named for
   *  this adapter (passEnv) plus template env, never AQ_* names or loaders. */
  private agentEnv(adapter: AdapterKind): Record<string, string> | undefined {
    const template = this.config?.adapters[adapter];
    if (!template) return undefined;
    const env: Record<string, string> = {};
    for (const name of sanitizePassEnv(template.passEnv) ?? []) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    for (const [key, value] of Object.entries(template.env ?? {})) {
      if (!/^AQ_/i.test(key) && !/^(NODE_OPTIONS|LD_|DYLD_)/i.test(key)) env[key] = value;
    }
    return Object.keys(env).length ? env : undefined;
  }

  async run(input: ExecutorRunInput): Promise<RunResult> {
    const provider = paseoProviderFor(input.adapter);
    if (!provider) {
      return {
        ok: false,
        output: '',
        error: `Adapter ${input.adapter} does not run through the Paseo executor.`,
      };
    }
    if (this.state !== 'running') await this.start();
    if (this.state !== 'running' || !this.client || !this.daemonClient) {
      return {
        ok: false,
        output: '',
        error:
          this.error ??
          'The Paseo executor is not running. Open Connect and press Restart executor, then try again.',
      };
    }
    const acknowledged = (this.config?.draftRiskAcknowledged ?? []).includes(input.adapter);
    let policy: DraftPolicy | null = null;
    if (input.phase === 'draft') {
      const modes = DRAFT_MODE_REQUIRED.includes(input.adapter) ? await this.modesFor(provider) : undefined;
      const plan = draftPolicyFor(input.adapter, modes, {
        readOnlyTools: this.config?.draftReadOnlyTools,
        acknowledged,
      });
      if (plan.kind === 'blocked') return { ok: false, output: '', error: plan.error };
      if (plan.kind === 'restricted' || plan.kind === 'acknowledged') policy = plan.policy;
    }
    const timeoutMs =
      input.timeoutMs && input.timeoutMs > 0
        ? input.timeoutMs
        : (this.config?.adapters[input.adapter]?.timeoutMs ?? 300_000);
    const client = this.client;
    // The SDK requires "provider/model"; a bare provider (empty model
    // and no snapshot default yet, e.g. provider still loading) is
    // rejected with a format error nobody can act on. Refresh once,
    // then fail plainly asking for a model choice.
    let providerModel = this.providerModelString(provider, input.model);
    if (!providerModel.includes('/')) {
      await this.refreshProviders().catch(() => undefined);
      providerModel = this.providerModelString(provider, input.model);
    }
    if (!providerModel.includes('/')) {
      const listed = await withTimeout(client.providers.listModels(provider), 8000, 'Provider models').catch(
        () => null,
      );
      const models = (
        Array.isArray(listed) ? listed : ((listed as { models?: unknown[] } | null)?.models ?? [])
      ) as { id?: string; isDefault?: boolean }[];
      const fallback = models.find((m) => m.isDefault && m.id) ?? models.find((m) => m.id);
      if (fallback?.id) providerModel = `${provider}/${fallback.id}`;
    }
    if (!providerModel.includes('/')) {
      return {
        ok: false,
        output: '',
        error:
          `${friendlyCliName(provider)} has no model chosen and has not reported a ` +
          'default model yet. Pick a model for this employee in the AI service tab, then try again.',
        session: { status: 'none' },
      };
    }
    // Execute phase runs unattended (boss assigned/approved it):
    // prefer the provider's no-prompt mode when it lists one.
    const executeModeId =
      input.phase === 'execute'
        ? unattendedModeFrom(await this.modesFor(provider).catch(() => undefined))
        : null;
    const ephemeral = input.phase === 'draft' || input.sessionEligible === false;
    let handle: PaseoAgentHandleLike | null = null;
    let resumed = false;
    if (!ephemeral && input.sessionAgentId) {
      handle = client.agents.ref(input.sessionAgentId);
      resumed = true;
    }
    const createAgent = async (): Promise<PaseoAgentHandleLike> => {
      const env = this.agentEnv(input.adapter);
      return client.agents.create({
        config: {
          provider: providerModel,
          ...(policy?.modeId ? { modeId: policy.modeId } : executeModeId ? { modeId: executeModeId } : {}),
          ...(policy?.options ? { options: policy.options } : {}),
          ...(policy ? { toolPolicy: policy.toolPolicy } : {}),
        },
        cwd: input.cwd,
        title: `${input.employeeName} — Agent Quarter`,
        background: input.confidential === true,
        labels: {
          'agent-quarter': 'true',
          employee: input.employeeName,
          phase: input.phase,
          ...(input.confidential ? { confidential: 'true' } : {}),
        },
        ...(env ? { env } : {}),
        prompt: input.prompt,
      });
    };
    try {
      if (handle) {
        this.running.set(input.taskId, handle.id);
        try {
          await handle.send(input.prompt);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!/not found|unknown|deleted|no such/i.test(message)) throw err;
          // The stored agent is gone (deleted in Paseo, home reset):
          // start a fresh session agent instead of failing forever.
          handle = await createAgent();
          resumed = false;
          this.running.set(input.taskId, handle.id);
        }
      } else {
        handle = await createAgent();
        this.running.set(input.taskId, handle.id);
      }
    } catch (err) {
      this.running.delete(input.taskId);
      const message = err instanceof Error ? err.message : String(err);
      const failureKind = classifyCliFailure(message);
      return {
        ok: false,
        output: '',
        ...(failureKind ? { failureKind } : {}),
        error:
          `Couldn't start ${friendlyCliName(provider)} through the Paseo executor: ${message}. ` +
          'Check that the program is installed and signed in on this computer (AI service tab), then try again.',
        session: { status: 'none' },
      };
    }
    const agentId = handle.id;
    const session: SessionOutcome | undefined = ephemeral
      ? undefined
      : { status: 'active', sessionId: agentId, established: true };
    try {
      // Permission requests: execute-phase work was assigned or
      // approved by the boss, and nobody can answer prompts inside
      // AQ, so the executor approves them (providers with an
      // unattended mode rarely ask). Draft phase NEVER approves:
      // a draft asking to act is stopped below, unapproved.
      const deadline = Date.now() + timeoutMs;
      let approvals = 0;
      let result = await handle.waitForFinish(timeoutMs);
      while (
        result.status === 'permission' &&
        input.phase === 'execute' &&
        !this.cancelledTasks.has(input.taskId) &&
        approvals < 50 &&
        Date.now() < deadline
      ) {
        const pending = result.final?.pendingPermissions ?? [];
        if (!pending.length) break;
        for (const request of pending) {
          await this.daemonClient
            .respondToPermission(agentId, request.id, { behavior: 'allow' })
            .catch(() => undefined);
          approvals += 1;
        }
        result = await handle.waitForFinish(Math.max(1000, deadline - Date.now()));
      }
      if (this.cancelledTasks.has(input.taskId)) {
        const partial = (result.lastMessage ?? '').trim();
        return {
          ok: false,
          // A cancelled agent's lastMessage can be the prompt echo;
          // that is not partial work.
          output: partial === input.prompt.trim() ? '' : partial,
          spawned: true,
          error: 'Stopped by the boss before it finished.',
          ...(session ? { session } : {}),
        };
      }
      if (result.status === 'timeout') {
        await this.daemonClient.cancelAgent(agentId).catch(() => undefined);
        return {
          ok: false,
          output: (result.lastMessage ?? '').trim(),
          spawned: true,
          error:
            `${friendlyCliName(provider)} took too long (over ${Math.max(1, Math.round(timeoutMs / 60_000))} min) ` +
            'and was stopped. Try again, or give this employee a different brain.',
          ...(session ? { session } : {}),
        };
      }
      if (result.status === 'permission') {
        await this.daemonClient.cancelAgent(agentId).catch(() => undefined);
        return {
          ok: false,
          output: (result.lastMessage ?? '').trim(),
          spawned: true,
          error:
            input.phase === 'draft'
              ? `${friendlyCliName(provider)} asked for permission during the draft phase, ` +
                'so the draft was stopped and nothing was approved or acted on. ' +
                'Try again, or give this employee a different brain.'
              : `${friendlyCliName(provider)} stopped to ask for permission in a way Agent ` +
                'Quarter could not answer, so the run was stopped. ' +
                'Check the program\u2019s permission settings on this computer, then try again.',
          ...(session ? { session } : {}),
        };
      }
      let output = (result.lastMessage ?? '').trim();
      if (output === input.prompt.trim()) output = '';
      if (!output || !output.includes('AQ_STATUS:')) {
        // lastMessage can be a preamble ("I'll check first…") while
        // the real answer sits later in the timeline; prefer a
        // timeline answer that carries the status marker.
        const page = await handle.timeline
          .refetch({ direction: 'tail', limit: 20, wholeTurns: true })
          .catch(() => null);
        const fromTimeline = timelineText(page);
        if (
          fromTimeline &&
          fromTimeline !== input.prompt.trim() &&
          (fromTimeline.includes('AQ_STATUS:') || fromTimeline.length > output.length)
        ) {
          output = fromTimeline;
        }
      }
      if (result.status === 'error') {
        const message = result.error ?? 'the provider reported an error';
        const failureKind = classifyCliFailure(`${message}\n${output.slice(0, 600)}`);
        // The actionable reason often sits in the output (e.g.
        // "cannot be used with root/sudo privileges"); surface its
        // last meaningful line instead of only "exited with code 1".
        const detail = output
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line && !/^\[System Error\]$/i.test(line) && !/^code: \d+$/.test(line))
          .at(-1);
        return {
          ok: false,
          output,
          spawned: true,
          ...(failureKind ? { failureKind } : {}),
          error:
            `${friendlyCliName(provider)} stopped with an error: ${message}` +
            (detail && !message.includes(detail) ? ` — ${detail.slice(0, 300)}` : ''),
          ...(session ? { session } : {}),
        };
      }
      if (!output) {
        return {
          ok: false,
          output: '',
          spawned: true,
          error:
            `${friendlyCliName(provider)} finished without giving an answer, so this task was ` +
            'not marked done. Try again, or give this employee a different brain.',
          ...(session ? { session } : {}),
        };
      }
      return {
        ok: true,
        output,
        error: null,
        spawned: true,
        ...(session ? { session } : {}),
        ...(resumed ? {} : {}),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failureKind = classifyCliFailure(message);
      return {
        ok: false,
        output: '',
        spawned: true,
        ...(failureKind ? { failureKind } : {}),
        error: `${friendlyCliName(provider)} run failed through the Paseo executor: ${message}`,
        ...(session ? { session } : {}),
      };
    } finally {
      this.cancelledTasks.delete(input.taskId);
      if (this.running.get(input.taskId) === agentId) this.running.delete(input.taskId);
      if (ephemeral) {
        // Draft/planning agents are single-use by design (above).
        await this.daemonClient.deleteAgent(agentId).catch(() => undefined);
      }
    }
  }
}

/** The office's executor singleton (tests construct their own). */
export const paseoExecutor = new PaseoExecutor();
