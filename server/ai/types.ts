import type { AdapterKind } from '../../shared/types.js';
import type { RunResult } from '../cliProbe.js';
import type { AppConfig } from '../config.js';

/**
 * What the office asks of whatever runs a signed-in AI for it. The
 * office keeps all policy (who may use which AI, approvals, rounds,
 * budget); a connection only runs one piece of work and says plainly
 * how it ended.
 */
export interface RunInput {
  adapter: AdapterKind;
  /** Specific model name; '' = the AI's own default. */
  model: string;
  prompt: string;
  cwd: string;
  /** True when that folder has nothing to read: a planning call, or a draft that is kept away from the files. */
  emptyFolder?: boolean;
  /** 'draft' may read and nothing else; 'execute' may act. */
  phase: 'draft' | 'execute';
  confidential?: boolean;
  employeeName: string;
  taskId: string;
  /** The conversation to go on with (execute phase only). */
  sessionAgentId?: string | null;
  /** True when this run should begin or keep a conversation. */
  sessionEligible?: boolean;
  timeoutMs?: number;
  /** Called when the AI waits for the person's permission, and with null when it goes on. */
  onWaiting?: (what: string | null) => void;
}

export interface AiConnection {
  bind(config: AppConfig): void;
  /** Runs one piece of work to its end. Never throws, never claims a success it did not see. */
  run(input: RunInput): Promise<RunResult>;
  /** Stops the work of one task. Resolves with how many runs it stopped. */
  cancel(taskId: string): Promise<number>;
  cancelAll(): Promise<number>;
  /** Forgets a conversation. */
  deleteAgent(id: string): Promise<boolean>;
  shutdown(): Promise<void>;
}

/** What may a draft do with this AI? */
export type DraftPlan =
  | { kind: 'no-tools' }
  | { kind: 'restricted'; policy: { label: string } }
  | { kind: 'acknowledged'; policy: { label: string } }
  | { kind: 'blocked'; error: string };
