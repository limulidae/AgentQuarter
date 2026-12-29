import type { AdapterKind } from './types.js';

/** What the office shows about AnyOwl, the program that runs the person's signed-in AI. */

/** The runtimes that work through AnyOwl, by the name AnyOwl has for the AI. */
export const ANYOWL_AI: Partial<Record<AdapterKind, string>> = {
  'claude-code': 'claude',
  codex: 'codex',
};

export const runsOnAnyOwl = (adapter: AdapterKind): boolean => ANYOWL_AI[adapter] !== undefined;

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
