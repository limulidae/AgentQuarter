/**
 * quarterd wire protocol v1.
 *
 * Division of labour: the main program is the office (UI/server, org
 * chart, tasks, approvals, routines, architect, and all policy —
 * max rounds, task tiering, verification rules, reviewer
 * assignment); quarterd is thin — the background daemon on the host
 * that owns execution, session binding, continuation mechanics
 * (AQ_STATUS parsing, round counting, cancel), budget counting on
 * the host, and deployment-mode gatekeeping. Main sends policy with
 * each dispatch; quarterd enforces/reports mechanics and never
 * decides completion is trusted. Main never spawns a subscription
 * CLI itself: locally it
 * asks quarterd over the IPC protocol at the bottom of this file,
 * remotely the office server asks over this tunnel protocol. Mock/
 * demo and API-key brains stay in main; they need no host sign-in.
 *
 * quarterd runs on the host computer (where the AI subscription CLIs are
 * signed in) and dials OUT to the remote Agent Quarter server, the same
 * shape as cloudflared: no inbound port is opened on the host, and the
 * subscription logins never leave the host. The remote side can only ask
 * quarterd to run a task on a brain the host registered locally.
 *
 * Transport is one WebSocket. The first message from quarterd is `hello`
 * carrying the pairing token; the server must close the socket without
 * dispatching anything if the token is wrong. Use wss:// for anything
 * beyond localhost so the token and task text are encrypted in transit.
 */
export const QUARTERD_PROTOCOL_VERSION = 1;

import {
  parseContinuationPolicy,
  type ContinuationPolicy,
  type ContinuationVerdict,
} from '../shared/continuation.js';

export type { ContinuationPolicy, ContinuationVerdict };

export interface QuarterdHello {
  type: 'hello';
  protocolVersion: number;
  hostId: string;
  /** Pairing token issued by the remote server. Never logged. */
  token: string;
  /**
   * Deployment mode the host owner chose. quarterd only ever dials
   * out in `remote` mode (owner registered this server); local-only
   * hosts never connect at all. See quarterd/deployment.ts.
   */
  mode: 'remote';
  /** Brain ids this host is willing to run. Anything else is refused. */
  brains: string[];
  /** App version of the quarterd build (packaged with main, same version). */
  version?: string;
  /**
   * Optional protocol features this quarterd enforces. `phase` means
   * draft tasks run with the host's restricted draft template (or are
   * refused); a server must not send draft-phase work without it.
   */
  capabilities?: string[];
  /** Host policy: may outward work run here at all (still needs approvalId). */
  allowOutward?: boolean;
}

export interface QuarterdHeartbeat {
  type: 'heartbeat';
  hostId: string;
  at: string;
  running: number;
}

export interface QuarterdTask {
  type: 'task';
  taskId: string;
  /** Must match a brain id from the hello allowlist. */
  brain: string;
  prompt: string;
  model?: string;
  /**
   * True when executing would act on the outside world (send, post, merge…).
   * quarterd refuses these unless the host policy explicitly allows them
   * AND the message carries a boss-side approvalId. Honest limit: the
   * approvalId is asserted by the registered server; quarterd cannot
   * verify the boss really approved, only that a reference is present
   * and not replayed at the same round. allowOutward therefore means
   * trusting that server's approval flow — it defaults off.
   */
  outward?: boolean;
  approvalId?: string;
  /**
   * `draft` = write the outward draft only, with the host's restricted
   * draft template; `execute` (default) = do the work. Only sent to
   * hosts advertising the `phase` capability.
   */
  phase?: 'draft' | 'execute';
  /** Employee display name for the CLI template's {employee} slot. */
  employee?: string;
  /**
   * Continuation policy from main (round + maxRounds). quarterd
   * enforces it mechanically and returns the verdict; it never
   * raises the cap or decides the claim is trusted.
   */
  continuation?: ContinuationPolicy;
}

export interface QuarterdResult {
  type: 'result';
  taskId: string;
  ok: boolean;
  output: string;
  error: string | null;
  /** Continuation mechanics verdict, when the task carried policy. */
  continuation?: ContinuationVerdict;
}

export type QuarterdInbound = QuarterdTask;
export type QuarterdOutbound = QuarterdHello | QuarterdHeartbeat | QuarterdResult;

export const MAX_QUARTERD_PROMPT_CHARS = 200_000;
const MAX_PROMPT_CHARS = MAX_QUARTERD_PROMPT_CHARS;

/** Validate an untrusted inbound message. Returns null when malformed. */
export function parseQuarterdTask(raw: unknown): QuarterdTask | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  if (m.type !== 'task') return null;
  if (typeof m.taskId !== 'string' || m.taskId.length === 0 || m.taskId.length > 200) return null;
  if (typeof m.brain !== 'string' || m.brain.length === 0 || m.brain.length > 200) return null;
  if (typeof m.prompt !== 'string' || m.prompt.length === 0 || m.prompt.length > MAX_PROMPT_CHARS)
    return null;
  if (m.model !== undefined && (typeof m.model !== 'string' || m.model.length > 200)) return null;
  // Round 37: the model lands in a CLI argv slot (`--model {model}`).
  // The main program refuses flag-shaped names on every save path;
  // the tunnel boundary must refuse them too — a compromised remote
  // server must not turn the model field into CLI flags.
  if (typeof m.model === 'string' && modelNameError(m.model)) return null;
  if (m.outward !== undefined && typeof m.outward !== 'boolean') return null;
  if (m.approvalId !== undefined && (typeof m.approvalId !== 'string' || m.approvalId.length > 200))
    return null;
  if (m.phase !== undefined && m.phase !== 'draft' && m.phase !== 'execute') return null;
  if (m.employee !== undefined && (typeof m.employee !== 'string' || m.employee.length > 200)) return null;
  const continuation = m.continuation === undefined ? undefined : parseContinuationPolicy(m.continuation);
  if (m.continuation !== undefined && !continuation) return null;
  return {
    type: 'task',
    taskId: m.taskId,
    brain: m.brain,
    prompt: m.prompt,
    ...(typeof m.model === 'string' ? { model: m.model } : {}),
    ...(m.outward === true ? { outward: true } : {}),
    ...(typeof m.approvalId === 'string' ? { approvalId: m.approvalId } : {}),
    ...(m.phase === 'draft' || m.phase === 'execute' ? { phase: m.phase } : {}),
    ...(typeof m.employee === 'string' ? { employee: m.employee } : {}),
    ...(continuation ? { continuation } : {}),
  };
}

/**
 * Local IPC protocol: main <-> quarterd on the same computer.
 *
 * Transport is newline-delimited JSON over a TCP socket bound to
 * 127.0.0.1 on an ephemeral port. quarterd writes a discovery file
 * (data/quarterd.json, 0600) with the port and a per-start token;
 * main reads it, connects, and must present the token in `hello`
 * before anything else is accepted. A browser cannot open a raw TCP
 * socket, and other local users cannot read the 0600 token file; a
 * same-user program could, which is the same trust boundary as the
 * office session-token file (defense in depth, not a sandbox).
 *
 * Same execution path as the tunnel: a local task and a remote task
 * differ only in who asked. Local tasks may use adapter brains
 * (claude-code, cursor, ...); remote tasks only the brains the host
 * owner offered in the tunnel hello.
 */
export const QUARTERD_LOCAL_PROTOCOL_VERSION = 1;

import type { CliTemplate, EnvSnapshot } from './runner.js';
import type { SessionDescriptor, SessionOutcome } from '../shared/session.js';
import { modelNameError } from '../shared/modelName.js';

/** One brain quarterd can run, as configured by main or standalone config. */
export interface QuarterdBrainConfig {
  id: string;
  /** Adapter kind this brain runs (for draft policy and labels). */
  adapter: string;
  /** Offered to a registered remote server in the tunnel hello. */
  remote: boolean;
  /** Demo brain: labeled pretend output, spends no quota. */
  demo?: boolean;
  executeTemplate: CliTemplate | null;
  draftTemplate: CliTemplate | null;
  /** Plain reason drafts are refused for this brain, when they are. */
  draftError?: string | null;
  /** Working directory for remote tasks (local tasks carry their own). */
  cwd?: string;
}

export interface QuarterdDaemonStatus {
  running: true;
  pid: number;
  version: string;
  protocolVersion: number;
  localProtocolVersion: number;
  startedAt: string;
  /** Deployment mode: who may use this computer's AI. */
  mode: 'local-only' | 'remote';
  server: { name: string; url: string } | null;
  /** Tunnel state: local-only / connecting / online / offline. */
  tunnelState: string;
  allowOutward: boolean;
  /** Brain ids offered to a remote server. */
  remoteBrains: string[];
  /** Brain ids the local office may dispatch to. */
  localBrains: string[];
  runningTasks: number;
}

export type LocalToDaemon =
  | { type: 'hello'; protocolVersion: number; token: string; version?: string }
  | {
      type: 'configure';
      id: string;
      brains: QuarterdBrainConfig[];
      allowOutward: boolean;
      envSnapshot?: EnvSnapshot;
    }
  | {
      type: 'task';
      taskId: string;
      brain: string;
      prompt: string;
      model?: string;
      phase: 'draft' | 'execute';
      outward?: boolean;
      approvalId?: string;
      cwd: string;
      employee: string;
      envSnapshot?: EnvSnapshot;
      /**
       * This employee's continuing CLI session (local tasks only —
       * the remote tunnel never carries one, so remote-host brains
       * run one-shot). Main stores the record per employee; quarterd
       * applies the CLI's resume flags and reports the outcome.
       */
      session?: SessionDescriptor;
      /** Continuation policy from main; quarterd enforces/reports it. */
      continuation?: ContinuationPolicy;
    }
  | { type: 'cancel-task'; id: string; taskKey: string; kill?: boolean }
  | { type: 'probe'; probeId: string; command: string; args: string[]; timeoutMs: number }
  | { type: 'status'; id: string }
  | { type: 'register'; id: string; serverName: string; url: string; token: string }
  | { type: 'local-only'; id: string }
  | { type: 'cancel-all'; id: string }
  | { type: 'shutdown'; id: string };

export type DaemonToLocal =
  | { type: 'welcome'; status: QuarterdDaemonStatus }
  | { type: 'configured'; id: string; status: QuarterdDaemonStatus }
  | {
      type: 'result';
      taskId: string;
      ok: boolean;
      output: string;
      error: string | null;
      /** Unambiguous auth/quota evidence, when the run proved it. */
      failureKind?: 'auth' | 'quota';
      /** Session outcome when the task carried a session descriptor. */
      session?: SessionOutcome;
      /** Continuation verdict when the task carried policy. */
      continuation?: ContinuationVerdict;
    }
  | { type: 'probe-result'; probeId: string; ok: boolean; code: number | null; out: string }
  | { type: 'status'; id: string; status: QuarterdDaemonStatus }
  | { type: 'ack'; id: string; ok: boolean; error: string | null; status?: QuarterdDaemonStatus }
  | { type: 'audit'; action: string; detail: string }
  | { type: 'heartbeat'; status: QuarterdDaemonStatus };
