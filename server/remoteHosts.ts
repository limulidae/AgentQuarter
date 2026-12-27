import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodePairingCode, sanitizeServerName } from '../quarterd/deployment.js';
import { MAX_QUARTERD_PROMPT_CHARS, QUARTERD_PROTOCOL_VERSION } from '../quarterd/protocol.js';
import { SERVICES } from '../shared/services.js';
import type { ModelConfig, OfficeState } from '../shared/types.js';
import type { OfficeAddress } from './officeAddress.js';

/**
 * Remote hosts: this office acting as the remote server.
 *
 * Division of labour: main (this office) owns org/tasks/approvals;
 * each registered host's quarterd owns execution on that host and
 * dials OUT to here over a WebSocket tunnel (`/quarterd`), the
 * cloudflared shape — no inbound port on the host, subscription
 * sign-ins never leave it. The boss generates a pairing code here
 * (master-only), pastes it on the host, and that host's brains appear
 * in the catalog as remote-host brains employees can be assigned.
 *
 * Honesty rules: a host is online only while its tunnel heartbeats;
 * dispatch to an offline/revoked host fails plainly (never queued
 * silently, never faked); revoking drops the tunnel and invalidates
 * the token immediately. Tokens are stored only as SHA-256 hashes in
 * data/remote-hosts.json (0600, outside company backups/exports);
 * the pairing code containing the token is shown once.
 */

export interface RemoteHostRecord {
  id: string;
  /** Owner-chosen label, e.g. "Home desktop". */
  name: string;
  tokenHash: string;
  createdAt: string;
  /** Last hello/heartbeat; null until the host first connects. */
  lastSeenAt: string | null;
  /** Hostname the host reported in hello. */
  hostId: string | null;
  /** Brain ids the host offered at last hello. */
  brains: string[];
  version: string | null;
  allowOutward: boolean;
  capabilities: string[];
}

export interface RemoteHostPublic {
  id: string;
  name: string;
  status: 'online' | 'offline' | 'waiting';
  brains: string[];
  hostId: string | null;
  version: string | null;
  allowOutward: boolean;
  createdAt: string;
  lastSeenAt: string | null;
  runningTasks: number;
}

interface TunnelSocket {
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  terminate: () => void;
  readyState: number;
  on: (event: string, listener: (...args: never[]) => void) => void;
}

interface PendingRemoteTask {
  resolve: (r: {
    ok: boolean;
    output: string;
    error: string | null;
    continuation?: import('../shared/continuation.js').ContinuationVerdict;
  }) => void;
  timer: ReturnType<typeof setTimeout>;
  phase: 'queued' | 'running';
  outward: boolean;
  brain: string;
}

interface LiveHost {
  socket: TunnelSocket;
  lastHeartbeatAt: number;
  running: number;
  pending: Map<string, PendingRemoteTask>;
}

export type RemoteHostAudit = (action: string, detail: string) => void;
export type RemoteHostsChanged = (hosts: RemoteHostPublic[]) => void;

const HELLO_TIMEOUT_MS = 10_000;
const HEARTBEAT_STALE_MS = 45_000;
const MAX_RESULT_CHARS = 2_000_000;
const DISPATCH_TIMEOUT_MS = 15 * 60_000;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export class RemoteHosts {
  private records: RemoteHostRecord[] = [];
  private live = new Map<string, LiveHost>();
  private file: string | null = null;
  private auditFn: RemoteHostAudit | null = null;
  private onChange: RemoteHostsChanged | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private rejectedAt: number[] = [];

  /** Wire persistence + audit + brain-sync callbacks (office boot). */
  init(dataDir: string, audit: RemoteHostAudit, onChange: RemoteHostsChanged): void {
    this.file = join(dataDir, 'remote-hosts.json');
    this.auditFn = audit;
    this.onChange = onChange;
    this.load();
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => this.sweep(), 15_000);
      this.sweepTimer.unref?.();
    }
  }

  private audit(action: string, detail: string): void {
    try {
      this.auditFn?.(action, detail);
    } catch {
      /* audit must never break dispatch */
    }
  }

  private changed(): void {
    try {
      this.onChange?.(this.list());
    } catch {
      /* brain sync failure must not break the tunnel */
    }
  }

  private load(): void {
    if (!this.file) return;
    try {
      if (!existsSync(this.file)) return;
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return;
      this.records = parsed.filter(
        (r): r is RemoteHostRecord =>
          typeof r === 'object' &&
          r !== null &&
          typeof (r as RemoteHostRecord).id === 'string' &&
          typeof (r as RemoteHostRecord).name === 'string' &&
          typeof (r as RemoteHostRecord).tokenHash === 'string' &&
          /^[0-9a-f]{64}$/.test((r as RemoteHostRecord).tokenHash),
      );
      for (const record of this.records) {
        record.brains = Array.isArray(record.brains)
          ? record.brains.filter((b) => typeof b === 'string')
          : [];
        record.capabilities = Array.isArray(record.capabilities)
          ? record.capabilities.filter((c) => typeof c === 'string')
          : [];
        record.allowOutward = record.allowOutward === true;
      }
    } catch {
      /* unreadable hosts file: nobody is registered; pairing again fixes it */
      this.records = [];
    }
  }

  private persist(): void {
    if (!this.file) throw new Error('Remote hosts are not ready yet. Try again in a moment.');
    mkdirSync(join(this.file, '..'), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.records, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* Windows: mode bits are best-effort */
    }
  }

  list(): RemoteHostPublic[] {
    return this.records.map((record) => {
      const live = this.live.get(record.id);
      const online = Boolean(live && Date.now() - live.lastHeartbeatAt <= HEARTBEAT_STALE_MS);
      return {
        id: record.id,
        name: record.name,
        status: online ? 'online' : record.lastSeenAt ? 'offline' : 'waiting',
        brains: record.brains,
        hostId: record.hostId,
        version: record.version,
        allowOutward: record.allowOutward,
        createdAt: record.createdAt,
        lastSeenAt: record.lastSeenAt,
        runningTasks: live ? live.pending.size : 0,
      };
    });
  }

  /**
   * Generate a pairing code for a new host. The code carries this
   * office's name, the wss:// tunnel address derived from the saved
   * office web address, and a fresh long-lived per-host token (stored
   * hashed; shown only inside this code, once). Without a saved
   * office address the code points at this computer only — honest
   * local testing, useless from another computer, and labeled so.
   */
  createPairing(input: {
    name?: string;
    serverName: string;
    officeAddress: OfficeAddress | null;
    port: number;
  }): { host: RemoteHostPublic; pairingCode: string; url: string; localOnlyUrl: boolean } {
    let url: string;
    let localOnlyUrl = false;
    if (input.officeAddress) {
      const origin = new URL(input.officeAddress.origin);
      if (origin.protocol !== 'https:') {
        throw new Error(
          'Remote hosts need an https:// office web address, so the tunnel is encrypted (wss://). ' +
            'Save an https address above (your domain/tunnel with TLS), then generate the pairing code again. ' +
            'Nothing was created.',
        );
      }
      url = `wss://${origin.host}/quarterd`;
    } else {
      url = `ws://127.0.0.1:${input.port}/quarterd`;
      localOnlyUrl = true;
    }
    const token = randomBytes(32).toString('base64url');
    const record: RemoteHostRecord = {
      id: `host-${randomBytes(6).toString('hex')}`,
      name:
        sanitizeServerName(input.name ?? '', undefined) === 'Remote server'
          ? 'My computer'
          : sanitizeServerName(input.name ?? ''),
      tokenHash: hashToken(token),
      createdAt: new Date().toISOString(),
      lastSeenAt: null,
      hostId: null,
      brains: [],
      version: null,
      allowOutward: false,
      capabilities: [],
    };
    this.records.unshift(record);
    try {
      this.persist();
    } catch (err) {
      this.records = this.records.filter((r) => r.id !== record.id);
      throw err;
    }
    const pairingCode = encodePairingCode({
      serverName: sanitizeServerName(input.serverName, url),
      url,
      token,
    });
    this.audit(
      'remote-host.pairing-created',
      `A pairing code was generated for remote host "${record.name}" (${url}); it is shown once and works until revoked`,
    );
    this.changed();
    return { host: this.list().find((h) => h.id === record.id)!, pairingCode, url, localOnlyUrl };
  }

  /** Revoke a host: token invalid, tunnel dropped, brains removed. */
  revoke(id: string): RemoteHostPublic | null {
    const index = this.records.findIndex((r) => r.id === id);
    if (index < 0) return null;
    const [record] = this.records.splice(index, 1);
    this.persist();
    const live = this.live.get(id);
    if (live) {
      this.live.delete(id);
      this.failPending(live, `Remote host "${record.name}" was revoked while this task was running.`);
      try {
        live.socket.close(4403, 'revoked');
      } catch {
        /* already gone */
      }
    }
    this.audit(
      'remote-host.revoked',
      `Remote host "${record.name}" was revoked; its pairing no longer works and its brains were removed`,
    );
    this.changed();
    return {
      id: record.id,
      name: record.name,
      status: 'offline',
      brains: record.brains,
      hostId: record.hostId,
      version: record.version,
      allowOutward: record.allowOutward,
      createdAt: record.createdAt,
      lastSeenAt: record.lastSeenAt,
      runningTasks: 0,
    };
  }

  private failPending(live: LiveHost, message: string): void {
    for (const [taskId, pending] of live.pending) {
      clearTimeout(pending.timer);
      pending.resolve({
        ok: false,
        output: '',
        error: pending.outward
          ? `${message} Whether the outward action went through is unknown. Check before approving or dispatching again.`
          : `${message} Nothing was completed; dispatch again when the host is back.`,
      });
      live.pending.delete(taskId);
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, live] of this.live) {
      if (now - live.lastHeartbeatAt <= HEARTBEAT_STALE_MS) continue;
      this.live.delete(id);
      const record = this.records.find((r) => r.id === id);
      this.failPending(live, `Remote host "${record?.name ?? id}" stopped answering (heartbeat lost).`);
      try {
        live.socket.terminate();
      } catch {
        /* already gone */
      }
      if (record) {
        this.audit(
          'remote-host.offline',
          `Remote host "${record.name}" went offline; its brains are unavailable until it reconnects`,
        );
      }
      this.changed();
    }
  }

  /**
   * One tunnel connection from a host's quarterd. The first message
   * must be a hello with a valid pairing token and protocol version;
   * anything else is disconnected without dispatching anything.
   */
  handleSocket(socket: TunnelSocket): void {
    let record: RemoteHostRecord | null = null;
    const helloTimer = setTimeout(() => {
      if (!record) {
        try {
          socket.close(4401, 'hello timeout');
        } catch {
          /* gone */
        }
      }
    }, HELLO_TIMEOUT_MS);
    helloTimer.unref?.();

    socket.on('message', (data: Buffer) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(data)) as Record<string, unknown>;
      } catch {
        socket.close(4400, 'bad message');
        return;
      }
      if (!record) {
        clearTimeout(helloTimer);
        record = this.authenticate(socket, message);
        return;
      }
      const live = this.live.get(record.id);
      if (!live || live.socket !== socket) return;
      if (message.type === 'heartbeat') {
        live.lastHeartbeatAt = Date.now();
        live.running = typeof message.running === 'number' ? message.running : live.running;
        record.lastSeenAt = new Date().toISOString();
        return;
      }
      if (message.type === 'result' && typeof message.taskId === 'string') {
        const pending = live.pending.get(message.taskId);
        if (!pending) return; // late/duplicate result: nothing waiting on it
        live.pending.delete(message.taskId);
        clearTimeout(pending.timer);
        const output = typeof message.output === 'string' ? message.output : '';
        const rawVerdict = message.continuation as Record<string, unknown> | undefined;
        const continuation =
          rawVerdict &&
          (rawVerdict.status === 'complete' || rawVerdict.status === 'incomplete') &&
          Number.isInteger(rawVerdict.round) &&
          Number.isInteger(rawVerdict.maxRounds) &&
          Number.isInteger(rawVerdict.roundsRun)
            ? {
                round: rawVerdict.round as number,
                maxRounds: rawVerdict.maxRounds as number,
                status: rawVerdict.status as 'complete' | 'incomplete',
                nextStep: typeof rawVerdict.nextStep === 'string' ? rawVerdict.nextStep.slice(0, 2000) : '',
                markerFound: rawVerdict.markerFound === true,
                invalid: rawVerdict.invalid === true,
                roundsRun: rawVerdict.roundsRun as number,
              }
            : undefined;
        pending.resolve({
          ok: message.ok === true,
          output:
            output.length > MAX_RESULT_CHARS
              ? `${output.slice(0, MAX_RESULT_CHARS)}\n[output truncated by Agent Quarter]`
              : output,
          error: typeof message.error === 'string' ? message.error : null,
          continuation,
        });
      }
    });

    const onDown = () => {
      clearTimeout(helloTimer);
      if (!record) return;
      const live = this.live.get(record.id);
      if (!live || live.socket !== socket) return;
      this.live.delete(record.id);
      record.lastSeenAt = new Date().toISOString();
      try {
        this.persist();
      } catch {
        /* last-seen is cosmetic; the disconnect itself is recorded in audit */
      }
      this.failPending(live, `Remote host "${record.name}" disconnected.`);
      this.audit(
        'remote-host.offline',
        `Remote host "${record.name}" disconnected; its brains are unavailable until it reconnects`,
      );
      this.changed();
    };
    socket.on('close', onDown);
    socket.on('error', onDown);
  }

  private authenticate(socket: TunnelSocket, message: Record<string, unknown>): RemoteHostRecord | null {
    const reject = (code: number, reason: string, auditDetail: string): null => {
      const now = Date.now();
      this.rejectedAt = this.rejectedAt.filter((at) => now - at < 60_000);
      this.rejectedAt.push(now);
      // Audit rejections, but bound the noise a token-guessing loop can make.
      if (this.rejectedAt.length <= 20) this.audit('remote-host.rejected', auditDetail);
      try {
        socket.close(code, reason);
      } catch {
        /* gone */
      }
      return null;
    };
    if (message.type !== 'hello' || message.mode !== 'remote') {
      return reject(4401, 'hello first', 'A tunnel connection was refused: it did not say hello first');
    }
    if (message.protocolVersion !== QUARTERD_PROTOCOL_VERSION) {
      return reject(
        4402,
        'protocol version',
        `A host was refused: its quarterd speaks protocol ${String(message.protocolVersion)}, ` +
          `this office speaks ${QUARTERD_PROTOCOL_VERSION}. Update the host so both match (they are packaged together).`,
      );
    }
    const token = typeof message.token === 'string' ? message.token : '';
    const presented = hashToken(token);
    const record = token ? this.records.find((r) => safeEqual(r.tokenHash, presented)) : undefined;
    if (!record) {
      return reject(
        4401,
        'bad token',
        'A host was refused: its pairing token does not match any registered host (wrong or revoked code)',
      );
    }
    const brains = Array.isArray(message.brains)
      ? message.brains
          .filter((b): b is string => typeof b === 'string' && b.length > 0 && b.length <= 200)
          .slice(0, 64)
      : [];
    record.brains = [...new Set(brains)];
    record.hostId = typeof message.hostId === 'string' ? message.hostId.slice(0, 200) : record.hostId;
    record.version =
      typeof message.version === 'string' && message.version ? message.version.slice(0, 40) : null;
    record.allowOutward = message.allowOutward === true;
    record.capabilities = Array.isArray(message.capabilities)
      ? message.capabilities.filter((c): c is string => typeof c === 'string').slice(0, 16)
      : [];
    record.lastSeenAt = new Date().toISOString();
    try {
      this.persist();
    } catch {
      /* brains/status still live in memory this run */
    }
    const previous = this.live.get(record.id);
    if (previous && previous.socket !== socket) {
      this.failPending(previous, `Remote host "${record.name}" reconnected.`);
      try {
        previous.socket.close(4409, 'replaced');
      } catch {
        /* gone */
      }
    }
    this.live.set(record.id, {
      socket,
      lastHeartbeatAt: Date.now(),
      running: 0,
      pending: new Map(),
    });
    this.audit(
      'remote-host.online',
      `Remote host "${record.name}" connected${record.hostId ? ` (${record.hostId})` : ''}; ` +
        `brains offered: ${record.brains.join(', ') || 'none'}`,
    );
    this.changed();
    return record;
  }

  /**
   * Dispatch one task to a remote-host brain through the tunnel.
   * Offline/revoked/not-offered fails plainly right away — work is
   * never silently queued against a host that may never return, and
   * never faked. Phases: queued (accepted here) -> running (sent) ->
   * done/error (result, disconnect, or timeout).
   */
  async dispatch(
    model: ModelConfig,
    prompt: string,
    opts: {
      taskId: string;
      phase: 'draft' | 'execute';
      outward?: boolean;
      approvalId?: string;
      employee: string;
      continuation?: import('../shared/continuation.js').ContinuationPolicy;
    },
  ): Promise<{
    ok: boolean;
    output: string;
    error: string | null;
    continuation?: import('../shared/continuation.js').ContinuationVerdict;
  }> {
    const record = this.records.find((r) => r.id === model.remoteHostId);
    if (!record || !model.remoteBrainId) {
      return {
        ok: false,
        output: '',
        error:
          `"${model.name}" belongs to a remote host that is no longer registered here. ` +
          'Connect the host again from the Connect screen, or give this employee a different brain. Nothing was run.',
      };
    }
    const live = this.live.get(record.id);
    if (!live || Date.now() - live.lastHeartbeatAt > HEARTBEAT_STALE_MS) {
      return {
        ok: false,
        output: '',
        error:
          `Remote host "${record.name}" is offline, so "${model.name}" cannot run right now. ` +
          'Wake that computer / start quarterd there, or give this employee a different brain. Nothing was run or queued.',
      };
    }
    if (!record.brains.includes(model.remoteBrainId)) {
      return {
        ok: false,
        output: '',
        error:
          `Remote host "${record.name}" no longer offers the "${model.remoteBrainId}" brain. ` +
          'Join that AI service on the host, or give this employee a different brain. Nothing was run.',
      };
    }
    if (opts.phase === 'draft' && !record.capabilities.includes('phase')) {
      return {
        ok: false,
        output: '',
        error:
          `Remote host "${record.name}" runs an older quarterd that cannot guarantee draft restrictions, ` +
          'so it will not write outward drafts. Update quarterd on that host, or use a local brain for drafts. Nothing was run.',
      };
    }
    if (opts.outward && opts.phase !== 'draft' && !record.allowOutward) {
      return {
        ok: false,
        output: '',
        error:
          `Remote host "${record.name}" refuses outward actions by policy, so this approved draft was not executed there. ` +
          "Use a local brain to execute it, or allow outward work in that host's quarterd config. Nothing was sent.",
      };
    }
    if (prompt.length > MAX_QUARTERD_PROMPT_CHARS) {
      return {
        ok: false,
        output: '',
        error:
          `This task is too long to send to remote host "${record.name}" ` +
          `(${prompt.length} characters; the tunnel limit is ${MAX_QUARTERD_PROMPT_CHARS}). ` +
          'Shorten it, or use a local brain. Nothing was run.',
      };
    }
    const taskId = `${opts.taskId}:${randomBytes(4).toString('hex')}`;
    return new Promise((resolvePromise) => {
      const pending: PendingRemoteTask = {
        resolve: resolvePromise,
        phase: 'queued',
        outward: opts.outward === true && opts.phase !== 'draft',
        brain: model.remoteBrainId!,
        timer: setTimeout(() => {
          live.pending.delete(taskId);
          resolvePromise({
            ok: false,
            output: '',
            error: pending.outward
              ? `Remote host "${record.name}" did not report back in time, so whether this outward task went through is unknown. Check before approving or dispatching again.`
              : `Remote host "${record.name}" did not report back in time. It may still be working; check its status before dispatching again.`,
          });
        }, DISPATCH_TIMEOUT_MS),
      };
      pending.timer.unref?.();
      live.pending.set(taskId, pending);
      try {
        live.socket.send(
          JSON.stringify({
            type: 'task',
            taskId,
            brain: model.remoteBrainId,
            prompt,
            model: model.model || undefined,
            phase: opts.phase,
            outward: opts.outward === true && opts.phase !== 'draft' ? true : undefined,
            approvalId: opts.approvalId,
            employee: opts.employee,
            continuation: opts.continuation,
          }),
        );
        pending.phase = 'running';
      } catch {
        live.pending.delete(taskId);
        clearTimeout(pending.timer);
        resolvePromise({
          ok: false,
          output: '',
          error: `Remote host "${record.name}" disconnected before the task could be sent. Nothing was run.`,
        });
      }
    });
  }

  shutdown(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const live of this.live.values()) {
      this.failPending(live, 'The office is stopping.');
      try {
        live.socket.close(1001, 'office stopping');
      } catch {
        /* gone */
      }
    }
    this.live.clear();
  }
}

/** The one registry main's adapters/routes dispatch through. */
export const remoteHosts = new RemoteHosts();

export function remoteBrainModelId(hostId: string, brainId: string): string {
  return `remote-${hostId.replace(/^host-/, '')}-${brainId.replace(/[^A-Za-z0-9._-]/g, '-')}`;
}

/**
 * Keep the brain catalog in step with registered hosts: each offered
 * brain becomes a remote-host brain employees can be assigned; brains
 * of revoked/changed hosts are removed and employees who pointed at
 * them fall back to the demo brain (named in the returned notes, so
 * the change is never silent). Offline hosts keep their brains —
 * dispatch fails honestly until they reconnect.
 */
export function syncRemoteBrains(state: OfficeState, hosts: RemoteHostPublic[]): string[] {
  const notes: string[] = [];
  const desired = new Map<string, ModelConfig>();
  for (const host of hosts) {
    for (const brainId of host.brains) {
      const id = remoteBrainModelId(host.id, brainId);
      const service = SERVICES.find((s) => s.id === brainId);
      const label = service?.name ?? brainId;
      desired.set(id, {
        id,
        name:
          brainId === 'demo' ? `Demo (pretend) · ${host.name} (remote)` : `${label} · ${host.name} (remote)`,
        // The demo brain stays a mock so pretend output is labeled as
        // such everywhere; real host brains are remote-host.
        adapter: brainId === 'demo' ? 'mock' : 'remote-host',
        model: '',
        internal: false,
        remoteHostId: host.id,
        remoteBrainId: brainId,
      });
    }
  }
  const removed = state.models.filter((m) => m.remoteHostId && !desired.has(m.id));
  let changed = false;
  for (const [id, model] of desired) {
    const existing = state.models.find((m) => m.id === id);
    if (!existing) {
      state.models.push(model);
      changed = true;
      notes.push(`Brain "${model.name}" is now available`);
    } else if (
      existing.name !== model.name ||
      existing.adapter !== model.adapter ||
      existing.remoteHostId !== model.remoteHostId ||
      existing.remoteBrainId !== model.remoteBrainId ||
      existing.internal !== false
    ) {
      Object.assign(existing, model);
      changed = true;
    }
  }
  if (removed.length > 0) {
    const removedIds = new Set(removed.map((m) => m.id));
    state.models = state.models.filter((m) => !removedIds.has(m.id));
    changed = true;
    const fallback =
      state.models.find((m) => m.id === 'mock') ?? state.models.find((m) => m.adapter === 'mock');
    for (const employee of state.employees) {
      if (removedIds.has(employee.defaultModelId) && fallback) {
        employee.defaultModelId = fallback.id;
        employee.modelName = undefined;
        notes.push(
          `${employee.name}'s remote brain was removed; they fall back to "${fallback.name}" until reassigned`,
        );
      }
      employee.allowedModelIds = employee.allowedModelIds.filter((id) => !removedIds.has(id));
      employee.fallbackModelIds = employee.fallbackModelIds.filter((id) => !removedIds.has(id));
      if (fallback && !employee.allowedModelIds.includes(employee.defaultModelId)) {
        employee.allowedModelIds.push(employee.defaultModelId);
      }
    }
    if (state.defaultModelId && removedIds.has(state.defaultModelId) && fallback) {
      state.defaultModelId = fallback.id;
    }
    for (const model of removed) notes.push(`Brain "${model.name}" was removed`);
  }
  return changed ? notes : [];
}
