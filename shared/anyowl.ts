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
  copilot: 'copilot',
  cursor: 'grok-build',
  grok: 'grok-build',
  opencode: 'opencode',
};

/**
 * AIs that nothing can keep inside a folder. AnyOwl lets them work in
 * one only where the person allowed them every command, so the office
 * asks for that by name, for them alone and only if it uses them.
 */
export const NEEDS_EVERY_COMMAND: readonly string[] = ['grok-build', 'opencode'];

/** Why AnyOwl has no way for the others. Their companies decide this, so nothing is promised. */
const WHY_NOT: Partial<Record<AdapterKind, { en: string; zh: string }>> = {
  antigravity: {
    en: 'Google\u2019s rules leave open whether another program may use Antigravity for you. Gemini works with an API key.',
    zh: 'Google 的規定沒有說清楚，別的程式能不能替你使用 Antigravity。Gemini 可以改用 API 金鑰。',
  },
  gemini: {
    en: 'Google has closed Gemini CLI to personal plans. Gemini works with an API key.',
    zh: 'Google 已經不讓個人方案使用 Gemini CLI。Gemini 可以改用 API 金鑰。',
  },
  'muse-code': {
    en: 'Meta does not allow another program to use Muse Code for you. The Meta Model API works with a key.',
    zh: 'Meta 不允許別的程式替你使用 Muse Code。Meta Model API 可以用金鑰。',
  },
};

export const runsOnAnyOwl = (adapter: AdapterKind): boolean => ANYOWL_AI[adapter] !== undefined;

/** Demo and API-key brains need no program; every other AI needs AnyOwl to have a way for it. */
export const aiAvailable = (adapter: AdapterKind): boolean =>
  adapter === 'mock' || adapter === 'openai-compatible' || runsOnAnyOwl(adapter);

/** Why this AI cannot be used, in a sentence or two for the person. */
export const whyUnavailable = (adapter: AdapterKind, zh = false): string => {
  const why = WHY_NOT[adapter];
  if (why) return zh ? why.zh : why.en;
  return zh ? 'AnyOwl 不支援這個 AI。' : 'AnyOwl, the program that runs your signed-in AIs, cannot run it.';
};

/** What a person reads when an AI is known here but cannot be used. */
export const notAvailable = (adapter: AdapterKind, name: string): string =>
  `${name} is not available in Agent Quarter. ${whyUnavailable(adapter)}`;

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

/** How commands may run, each way more than the one before. */
export type CommandsWay = 'no' | 'ask' | 'ask_or_box' | 'box' | 'yes';

export interface AnyOwlRights {
  commands: CommandsWay;
  /** Something else for single AIs, by AnyOwl's name for them. */
  commandsFor?: Record<string, CommandsWay>;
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
  /** AIs the office uses that may not run every command there, and so cannot work in a folder. */
  missingCommands: string[];
  commands: CommandsWay | null;
  /** Questions left today. */
  left: number | null;
  /** Why it could not be started. */
  trouble: string | null;
}
