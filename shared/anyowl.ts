import type { AdapterKind } from './types.js';

/** What the office shows about AnyOwl, the program that runs the person's signed-in AI. */

/**
 * The runtimes that work through AnyOwl, by the name AnyOwl has for the
 * AI. This list alone decides which signed-in AIs the office can use:
 * when AnyOwl can run another one, its line here brings it back, with
 * the employees, settings and files that were waiting for it.
 */
export const ANYOWL_AI: Partial<Record<AdapterKind, string>> = {
  'claude-code': 'claude',
  codex: 'codex',
};

export const runsOnAnyOwl = (adapter: AdapterKind): boolean => ANYOWL_AI[adapter] !== undefined;

/** Demo and API-key brains need no program; every other AI needs AnyOwl to have a way for it. */
export const aiAvailable = (adapter: AdapterKind): boolean =>
  adapter === 'mock' || adapter === 'openai-compatible' || runsOnAnyOwl(adapter);

/** What a person reads when an AI is known here but cannot be used yet. */
export const notAvailableYet = (name: string): string =>
  `${name} is not available in Agent Quarter yet, because AnyOwl, the program that runs your signed-in AIs, cannot run it.`;

/** How AnyOwl names a conversation. One that an older office began has another name and cannot go on. */
export const isAnyOwlConversation = (id: string): boolean => /^c_/.test(id);

export type AnyOwlState =
  /** Not on this computer. */
  | 'missing'
  /** Installed, but not running. */
  | 'stopped'
  /** Runs, but the person has not allowed this office. */
  | 'unlinked'
  /** The person is being asked on AnyOwl's page. */
  | 'asking'
  /** Allowed, but paused there. */
  | 'paused'
  /** Allowed, but no AI there is ready. */
  | 'no-ai'
  | 'ready';

export interface AnyOwlRights {
  commands: 'no' | 'ask' | 'ask_or_box' | 'box' | 'yes';
  folders: { path: string; write: boolean }[] | null;
  web: boolean;
}

export interface AnyOwlStatus {
  state: AnyOwlState;
  url: string;
  installUrl: string;
  /** The four characters to compare, while the person is asked. */
  asked: { check: string; opened: boolean } | null;
  /** The person said no the last time. */
  refused: boolean;
  /** Work of this office that runs there now. */
  running: number;
  /** How many of those wait for the person's permission. */
  waiting: number;
  ai: { id: string; name: string; ready: boolean }[];
  /** Folders the office works in that are not allowed there. */
  missingFolders: string[];
  commands: AnyOwlRights['commands'] | null;
  /** Questions left today. */
  left: number | null;
  /** Why it could not be started. */
  trouble: string | null;
}
