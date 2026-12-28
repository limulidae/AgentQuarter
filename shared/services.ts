import type { AdapterKind } from './types.js';

/**
 * The AI services a user can connect, in plain language. A user may connect
 * as many as they like at once (e.g. Claude Max + Grok Build + Antigravity
 * + Gemini) and give different employees different brains. This catalog is
 * shared by the server (detection, connection storage) and the client
 * (subscription cards, wizard checklist, brain picker).
 */
export type ServiceId =
  | 'claude-code'
  | 'antigravity'
  | 'gemini-cli'
  | 'opencode'
  | 'muse-code'
  | 'codex'
  | 'copilot'
  | 'grok'
  | 'meta-model-api'
  | 'llama-api'
  | 'openai-api'
  | 'anthropic-api'
  | 'gemini-api'
  | 'openrouter'
  | 'custom'
  | 'demo';

export type ServiceKind = 'cli' | 'api' | 'demo';

/** Picker category: how the user connects, in plain language. */
export type ServiceCategory = 'subscription' | 'api' | 'own' | 'demo';

/**
 * Honest service state — never claim more than was proven:
 * - `not-installed`: CLI program not found on this computer.
 * - `installed`: CLI found, but the user has not added it here yet.
 * - `not-joined`: API service not added yet (seed catalog entries and
 *   legacy setup never count as joined/verified by themselves).
 * - `joined-unverified`: user added it (CLI chosen / key saved) but
 *   nothing has proven it works — CLI sign-in unproven, API key untested.
 * - `verified`: proven working — API test request succeeded, or a real
 *   task completed through the CLI. The ONLY "it works" state.
 * - `test-failed`: the latest API test request failed.
 * - `demo`: pretend answers are on.
 */
export type ServiceStatus =
  'verified' | 'joined-unverified' | 'test-failed' | 'installed' | 'not-installed' | 'not-joined' | 'demo';

/** One quota window a CLI itself reported (never guessed). */
export interface QuotaWindow {
  label: string;
  remainingPercent?: number;
  resetsAt?: string;
}

/**
 * Account facts a CLI reported about itself, probed locally without
 * sending a prompt (no quota spent). Absent fields mean the CLI did not
 * report them — the UI says so instead of guessing. Never stored in
 * state/config/export; it is re-probed and shown only on this computer.
 */
export interface CliAccountInfo {
  /** True/false only when the CLI proved it; undefined = unknown. */
  signedIn?: boolean;
  email?: string;
  /** Plan/subscription tier as the CLI names it, e.g. "Max 5x", "Pro". */
  plan?: string;
  loginExpiresAt?: string;
  quota?: QuotaWindow[];
  /** Provider names with stored credentials (OpenCode). */
  providers?: string[];
}

/** One model a service currently offers under the signed-in account. */
export interface AvailableModel {
  id: string;
  label: string;
}

/**
 * Subscription model lineups change constantly, so a model list is only
 * trusted for a few minutes. After that the picker re-probes the CLI /
 * endpoint on open, and Refresh always re-probes immediately.
 */
export const MODEL_LIST_TTL_MS = 5 * 60_000;

/** Services whose current model list can be asked for live. */
export function modelsSupported(def: ServiceDef): boolean {
  if (def.kind === 'api') return true;
  return def.id === 'antigravity' || def.id === 'opencode' || def.id === 'muse-code' || def.id === 'grok';
}

/**
 * Closest alternatives when an employee's chosen model disappears from a
 * refreshed list. Suggestions only — the setting is never swapped silently.
 */
export function suggestModelAlternatives(models: AvailableModel[], missing: string): string[] {
  // Drop bare version numbers: "grok-4.5" must not suggest "codex-5".
  const tokens = missing
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 2 && /[a-z]/.test(tok));
  const scored = models
    .map((m) => {
      const hay = `${m.id} ${m.label}`.toLowerCase();
      const score = tokens.reduce((sum, tok) => sum + (hay.includes(tok) ? tok.length : 0), 0);
      return { id: m.id, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return scored.slice(0, 3).map((x) => x.id);
}

export interface ServiceDef {
  id: ServiceId;
  kind: ServiceKind;
  category: ServiceCategory;
  /** Extra search words (brand aliases, zh nicknames). */
  aliases: string[];
  /** Lower = shown earlier in the picker; popular first. */
  popularRank: number;
  /** Display name; brand names stay the same in every language. */
  name: string;
  nameZh?: string;
  /** Letter monogram badge + brand-ish color (src/ServiceBadge.tsx).
   * Self-drawn letters, no trademarked logos; unique per service so
   * the catalog never shows two services with the same generic icon. */
  monogram: string;
  color: string;
  /** Model-catalog entry created when this service is connected. */
  modelId: string;
  adapter: AdapterKind;
  /** CLI executable name probed on PATH (cli kind only). */
  command?: string;
  /** Legacy executable names for the same product, probed after
   * `command` (Grok Build was Cursor: agent / cursor-agent). */
  alternateCommands?: string[];
  /** One-line plain description, both languages. */
  descEn: string;
  descZh: string;
  /** One-line "how to connect", both languages. */
  howEn: string;
  howZh: string;
  /** Where to get an API key (api kind only). */
  keyUrl?: string;
  /** OpenAI-compatible base URL (api kind only; custom asks the user). */
  baseUrl?: string;
  defaultModel?: string;
  modelSuggestions?: string[];
  /** Draft restriction is this program's plan/read-only mode (best-effort);
   *  cards say so, and drafts block if no such mode exists. */
  outwardNeedsSetup?: boolean;
}

export const SERVICES: ServiceDef[] = [
  {
    id: 'claude-code',
    kind: 'cli',
    category: 'subscription',
    aliases: ['claude', 'anthropic', 'max', 'pro', '克勞德'],
    popularRank: 1,
    name: 'Claude Code',
    monogram: 'Cl',
    color: '#C15F3C',
    modelId: 'svc-claude-code',
    adapter: 'claude-code',
    command: 'claude',
    descEn: 'Your Claude subscription (Pro / Max), through the Claude Code app on this computer.',
    descZh: '你的 Claude 訂閱（Pro / Max），透過這台電腦上的 Claude Code。',
    howEn: 'Install Claude Code and sign in once — then press Add. No key to paste.',
    howZh: '裝好 Claude Code 並登入一次，然後按「加入」就好，不用貼金鑰。',
  },
  {
    id: 'antigravity',
    kind: 'cli',
    category: 'subscription',
    aliases: ['antigravity', 'agy', 'google'],
    popularRank: 3,
    name: 'Antigravity',
    monogram: 'Ag',
    color: '#4285F4',
    modelId: 'svc-antigravity',
    adapter: 'antigravity',
    command: 'agy',
    descEn: 'Your Google Antigravity subscription, through the agy app on this computer.',
    descZh: '你的 Google Antigravity 訂閱，透過這台電腦上的 agy。',
    howEn: 'Install Antigravity (agy) and sign in once — then press Add.',
    howZh: '裝好 Antigravity（agy）並登入一次，然後按「加入」就好。',
    outwardNeedsSetup: true,
  },
  {
    id: 'gemini-cli',
    kind: 'cli',
    category: 'subscription',
    aliases: ['gemini', 'google', 'ai pro'],
    popularRank: 4,
    name: 'Gemini CLI',
    monogram: 'Ge',
    color: '#8E75B2',
    modelId: 'svc-gemini-cli',
    adapter: 'gemini',
    command: 'gemini',
    descEn: 'Your Google AI subscription, through the Gemini app on this computer.',
    descZh: '你的 Google AI 訂閱，透過這台電腦上的 Gemini。',
    howEn: 'Install Gemini CLI and sign in once — then press Add.',
    howZh: '裝好 Gemini CLI 並登入一次，然後按「加入」就好。',
    outwardNeedsSetup: true,
  },
  {
    id: 'muse-code',
    kind: 'cli',
    category: 'subscription',
    aliases: ['muse', 'meta', 'muse spark', 'muse wonder', 'muse ember'],
    popularRank: 5,
    name: 'Muse Code',
    monogram: 'Mu',
    color: '#0082FB',
    modelId: 'svc-muse-code',
    adapter: 'muse-code',
    command: 'muse',
    descEn:
      'Your Muse Code subscription from Meta (Muse Spark / Wonder / Ember), through the muse app on this computer. Agent Quarter runs it with Contributor mode off, so your content is not used to train Meta models.',
    descZh:
      '你的 Meta Muse Code 訂閱（Muse Spark / Wonder / Ember），透過這台電腦上的 muse。Agent Quarter 執行時會關閉 Contributor mode，你的內容不會被拿去訓練 Meta 的 model。',
    howEn:
      'Install Muse Code (curl -fsSL https://dev.meta.ai/install.sh | bash; Windows: irm https://dev.meta.ai/install.ps1 | iex) and sign in once — then press Add. Note: Muse Code subscriptions default to Contributor mode (Meta may train on your content in exchange for more usage); Agent Quarter passes --contributor-mode off on every run, and you can also turn it off for good in muse /settings.',
    howZh:
      '裝好 Muse Code（curl -fsSL https://dev.meta.ai/install.sh | bash；Windows：irm https://dev.meta.ai/install.ps1 | iex）並登入一次，然後按「加入」。注意：Muse Code 訂閱預設開啟 Contributor mode（Meta 可用你的內容訓練 model，換取更多用量）；Agent Quarter 每次執行都會加上 --contributor-mode off，你也可以在 muse 的 /settings 裡永久關閉。',
    outwardNeedsSetup: true,
  },
  {
    id: 'codex',
    kind: 'cli',
    category: 'subscription',
    aliases: ['codex', 'openai codex', 'chatgpt'],
    popularRank: 6,
    name: 'Codex',
    monogram: 'Cx',
    color: '#0F766E',
    modelId: 'svc-codex',
    adapter: 'codex',
    command: 'codex',
    descEn:
      "Your ChatGPT subscription through OpenAI's Codex app on this computer. Runs sandboxed to the employee's workspace.",
    descZh: '你的 ChatGPT 訂閱，透過這台電腦上的 OpenAI Codex 執行，沙盒限制在員工的工作目錄內。',
    howEn:
      "Install Codex (npm install -g @openai/codex) and sign in once with codex login — then press Add. Leave the model empty to use Codex's own default; ChatGPT sign-in and API-key sign-in allow different model names.",
    howZh:
      '裝好 Codex（npm install -g @openai/codex），用 codex login 登入一次，然後按「加入」。model 留空就用 Codex 自己的預設；ChatGPT 登入和 API key 登入能用的 model 名稱不一樣。',
    outwardNeedsSetup: true,
  },
  {
    id: 'copilot',
    kind: 'cli',
    category: 'subscription',
    aliases: ['copilot', 'github copilot', 'github'],
    popularRank: 7,
    name: 'GitHub Copilot',
    monogram: 'Co',
    color: '#24292F',
    modelId: 'svc-copilot',
    adapter: 'copilot',
    command: 'copilot',
    descEn:
      "Your GitHub Copilot subscription through the copilot app on this computer, with access to several providers' models.",
    descZh: '你的 GitHub Copilot 訂閱，透過這台電腦上的 copilot 執行，可以用多家公司的 model。',
    howEn:
      "Install Copilot (npm install -g @github/copilot) and sign in once with copilot login — then press Add. Leave the model empty for Copilot's default, or type a model name from /model inside copilot; there is no headless model list to read automatically.",
    howZh:
      '裝好 Copilot（npm install -g @github/copilot），用 copilot login 登入一次，然後按「加入」。model 留空用 Copilot 預設，或填 copilot 裡 /model 看到的名稱；它沒有可以自動讀取的 model 清單。',
    outwardNeedsSetup: true,
  },
  {
    id: 'grok',
    kind: 'cli',
    category: 'subscription',
    aliases: ['grok', 'grok build', 'xai', 'supergrok', 'cursor', 'composer', 'agent', 'cursor-agent'],
    popularRank: 2,
    name: 'Grok Build (formerly Cursor)',
    monogram: 'Gr',
    color: '#111111',
    modelId: 'svc-grok',
    adapter: 'grok',
    command: 'grok',
    alternateCommands: ['agent', 'cursor-agent'],
    descEn:
      'Cursor became Grok Build — one product, one subscription (X Subscription). Through the grok app on this computer; the old agent / cursor-agent commands still work.',
    descZh:
      'Cursor 已改名 Grok Build——同一個產品、同一份訂閱（X Subscription）。透過這台電腦上的 grok 執行；舊的 agent / cursor-agent 指令也還能用。',
    howEn:
      'Install Grok Build (curl -fsSL https://x.ai/cli/unified/install.sh | bash; Windows: irm https://x.ai/cli/unified/install.ps1 | iex) and sign in once — then press Add. Already have the old agent / cursor-agent command? That counts too.',
    howZh:
      '裝好 Grok Build（curl -fsSL https://x.ai/cli/unified/install.sh | bash；Windows：irm https://x.ai/cli/unified/install.ps1 | iex）並登入一次，然後按「加入」。已經有 Cursor 的 agent / cursor-agent 也算。',
    outwardNeedsSetup: true,
  },
  {
    id: 'opencode',
    kind: 'cli',
    category: 'subscription',
    aliases: ['opencode', 'open code', 'internal', '公司'],
    popularRank: 12,
    name: 'OpenCode',
    monogram: 'Oc',
    color: '#E85D26',
    modelId: 'svc-opencode',
    adapter: 'opencode',
    command: 'opencode',
    descEn: "OpenCode on this computer — can point at your company's own AI.",
    descZh: '這台電腦上的 OpenCode，可以接公司自己的 AI。',
    howEn: 'Install OpenCode and set it up once — then press Add.',
    howZh: '裝好 OpenCode 並設定一次，然後按「加入」就好。',
    outwardNeedsSetup: true,
  },
  {
    id: 'openai-api',
    kind: 'api',
    category: 'api',
    aliases: ['openai', 'chatgpt', 'gpt'],
    popularRank: 9,
    name: 'OpenAI API',
    monogram: 'OA',
    color: '#10A37F',
    modelId: 'svc-openai-api',
    adapter: 'openai-compatible',
    descEn: "ChatGPT's company, pay-per-use with an API key (separate from a ChatGPT subscription).",
    descZh: 'ChatGPT 的公司，用 API 金鑰按用量付費（跟 ChatGPT 訂閱是分開的）。',
    howEn: 'Paste your OpenAI API key. It stays on this computer.',
    howZh: '貼上你的 OpenAI API 金鑰，只存在這台電腦。',
    keyUrl: 'https://platform.openai.com/api-keys',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    modelSuggestions: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
  },
  {
    id: 'anthropic-api',
    kind: 'api',
    category: 'api',
    aliases: ['anthropic', 'claude', 'api'],
    popularRank: 10,
    name: 'Anthropic API',
    monogram: 'An',
    color: '#191919',
    modelId: 'svc-anthropic-api',
    adapter: 'openai-compatible',
    descEn: 'Claude by API key, pay-per-use (separate from a Claude subscription).',
    descZh: '用 API 金鑰使用 Claude，按用量付費（跟 Claude 訂閱是分開的）。',
    howEn: 'Paste your Anthropic API key. It stays on this computer.',
    howZh: '貼上你的 Anthropic API 金鑰，只存在這台電腦。',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    modelSuggestions: ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-5'],
  },
  {
    id: 'gemini-api',
    kind: 'api',
    category: 'api',
    aliases: ['gemini', 'google', 'ai studio'],
    popularRank: 11,
    name: 'Google Gemini API',
    monogram: 'G+',
    color: '#4796E3',
    modelId: 'svc-gemini-api',
    adapter: 'openai-compatible',
    descEn: 'Gemini by API key from Google AI Studio.',
    descZh: '用 Google AI Studio 的 API 金鑰使用 Gemini。',
    howEn: 'Paste your Gemini API key. It stays on this computer.',
    howZh: '貼上你的 Gemini API 金鑰，只存在這台電腦。',
    keyUrl: 'https://aistudio.google.com/apikey',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    modelSuggestions: ['gemini-2.5-flash', 'gemini-2.5-pro'],
  },
  {
    id: 'openrouter',
    kind: 'api',
    category: 'api',
    aliases: ['openrouter', 'router', 'many models'],
    popularRank: 13,
    name: 'OpenRouter',
    monogram: 'OR',
    color: '#6467F2',
    modelId: 'svc-openrouter',
    adapter: 'openai-compatible',
    descEn: 'Many AIs through one key — handy for trying different brains.',
    descZh: '一把金鑰用很多種 AI，適合試不同大腦。',
    howEn: 'Paste your OpenRouter key. It stays on this computer.',
    howZh: '貼上你的 OpenRouter 金鑰，只存在這台電腦。',
    keyUrl: 'https://openrouter.ai/keys',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    modelSuggestions: ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4.5', 'google/gemini-2.5-flash'],
  },
  {
    id: 'meta-model-api',
    kind: 'api',
    category: 'api',
    aliases: ['meta', 'muse', 'model api', 'muse spark', 'muse wonder', 'muse ember'],
    popularRank: 14,
    name: 'Meta Model API',
    monogram: 'Me',
    color: '#0064E0',
    modelId: 'svc-meta-model-api',
    adapter: 'openai-compatible',
    descEn:
      'Meta Muse models by API key, pay-per-use: Muse Spark 1.3 ($1.25/$4.25 per 1M tokens), Muse Wonder 1.0 ($4/$20), Muse Ember 1.1 ($0.07/$0.35). Separate from a Muse Code subscription.',
    descZh:
      '用 API 金鑰使用 Meta Muse model，按用量付費：Muse Spark 1.3（每 1M tokens $1.25/$4.25）、Muse Wonder 1.0（$4/$20）、Muse Ember 1.1（$0.07/$0.35）。跟 Muse Code 訂閱是分開的。',
    howEn: 'Paste your Model API key (the MODEL_API_KEY from dev.meta.ai). It stays on this computer.',
    howZh: '貼上你的 Model API 金鑰（dev.meta.ai 的 MODEL_API_KEY），只存在這台電腦。',
    keyUrl: 'https://dev.meta.ai',
    baseUrl: 'https://api.meta.ai/v1',
    defaultModel: 'muse-spark-1.3',
    modelSuggestions: ['muse-spark-1.3', 'muse-wonder-1.0', 'muse-ember-1.1'],
  },
  {
    id: 'llama-api',
    kind: 'api',
    category: 'api',
    aliases: ['llama', 'llama api', 'meta llama', 'maverick', 'scout'],
    popularRank: 15,
    name: 'Llama API',
    monogram: 'Ll',
    color: '#7C3AED',
    modelId: 'svc-llama-api',
    adapter: 'openai-compatible',
    descEn:
      "Meta's open-weight Llama models by API key, pay-per-use: Llama 4 Maverick and Scout, Llama 3.3 70B and 8B. Separate from Muse and from a Muse Code subscription.",
    descZh:
      '用 API 金鑰使用 Meta 開源權重的 Llama model，按用量付費：Llama 4 Maverick、Scout、Llama 3.3 70B 與 8B。跟 Muse、Muse Code 訂閱是分開的。',
    howEn: 'Paste your Llama API key (the LLAMA_API_KEY from llama.com). It stays on this computer.',
    howZh: '貼上你的 Llama API 金鑰（llama.com 的 LLAMA_API_KEY），只存在這台電腦。',
    keyUrl: 'https://www.llama.com',
    baseUrl: 'https://api.llama.com/compat/v1',
    defaultModel: 'Llama-4-Maverick-17B-128E-Instruct-FP8',
    modelSuggestions: [
      'Llama-4-Maverick-17B-128E-Instruct-FP8',
      'Llama-4-Scout-17B-16E-Instruct-FP8',
      'Llama-3.3-70B-Instruct',
      'Llama-3.3-8B-Instruct',
    ],
  },
  {
    id: 'custom',
    kind: 'api',
    category: 'own',
    aliases: ['custom', 'ollama', 'local', 'internal', 'company', '公司', '內部', '自己的'],
    popularRank: 16,
    name: 'My own AI service',
    nameZh: '我自己的 AI 服務',
    monogram: 'My',
    color: '#5B8C3E',
    modelId: 'svc-custom',
    adapter: 'openai-compatible',
    descEn: "Your company's own AI, or a local one like Ollama — anything with a web address.",
    descZh: '公司自己的 AI，或 Ollama 這種本機 AI——只要有網址就能接。',
    howEn: 'Paste the service address and model name. Key only if it asks for one.',
    howZh: '貼上服務網址和 model 名稱，有金鑰才需要填。',
    defaultModel: '',
    modelSuggestions: [],
  },
  {
    id: 'demo',
    kind: 'demo',
    category: 'demo',
    aliases: ['demo', 'pretend', '示範', '假裝'],
    popularRank: 17,
    name: 'Demo',
    nameZh: '示範模式',
    monogram: 'De',
    color: '#B8860B',
    modelId: 'mock',
    adapter: 'mock',
    descEn: 'Pretend answers for looking around. No account, no cost, nothing real happens.',
    descZh: '假裝的回答，先逛逛用。不用帳號、不用錢、不會真的做事。',
    howEn: 'Press Add to explore. Switch to a real AI any time.',
    howZh: '按「加入」就能逛。隨時可以換成真的 AI。',
  },
];

export function serviceDef(id: string): ServiceDef | undefined {
  // Cursor became Grok Build (2026-11-30): old clients/configs that
  // still say "cursor" land on the one merged entry.
  if (id === 'cursor') id = 'grok';
  return SERVICES.find((s) => s.id === id);
}

/** Sentinel stored in a service model's apiKeyEnv; resolved from local config. */
export function serviceKeySentinel(id: ServiceId): string {
  return `AQ_SVC_${id.replace(/-/g, '_').toUpperCase()}`;
}

export function serviceIdFromSentinel(sentinel: string | undefined): ServiceId | null {
  if (!sentinel?.startsWith('AQ_SVC_')) return null;
  const found = SERVICES.find((s) => serviceKeySentinel(s.id) === sentinel);
  return found?.id ?? null;
}

/* ------------------------------------------------------------------ */
/* Catalog search — designed for 100+ connectors, not just today's 11  */
/* ------------------------------------------------------------------ */

/** Minimal shape the picker search needs; dummy catalogs can test scale. */
export interface CatalogEntry {
  id: string;
  name: string;
  nameZh?: string;
  aliases?: string[];
  category: ServiceCategory;
  popularRank?: number;
}

export const CATALOG_PAGE_SIZE = 30;

const normalize = (value: string): string =>
  value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

/**
 * Filter + rank a service catalog. Every search word must match the name,
 * zh name, id, or an alias (substring, case/diacritic-insensitive).
 * Popular first, then alphabetical — stable at any catalog size.
 */
export function filterCatalog<T extends CatalogEntry>(
  entries: readonly T[],
  query: string,
  category: ServiceCategory | 'all',
): T[] {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  const matched = entries.filter((entry) => {
    if (category !== 'all' && entry.category !== category) return false;
    if (words.length === 0) return true;
    const haystack = normalize(
      [entry.name, entry.nameZh ?? '', entry.id, ...(entry.aliases ?? [])].join(' '),
    );
    return words.every((word) => haystack.includes(word));
  });
  return matched.sort((a, b) => {
    const rank = (a.popularRank ?? 999) - (b.popularRank ?? 999);
    return rank !== 0 ? rank : a.name.localeCompare(b.name);
  });
}

/** The three suggestions shown in the empty state — popular, not everything. */
export function popularSuggestions<T extends CatalogEntry>(entries: readonly T[], count = 3): T[] {
  return filterCatalog(entries, '', 'all')
    .filter((entry) => entry.category !== 'demo')
    .slice(0, count);
}

/**
 * Status-first ordering for service lists: connected/installed
 * services first, not-installed last; popular rank breaks ties.
 * Users asked for exactly this ("installed ones in front").
 */
export function serviceStatusRank(status: string | undefined): number {
  switch (status) {
    case 'verified':
      return 0;
    case 'joined-unverified':
    case 'test-failed':
    case 'demo':
      return 1;
    case 'installed':
      return 2;
    case 'not-installed':
      return 4;
    default:
      return 3;
  }
}

export function sortServicesByStatus<T extends CatalogEntry>(
  entries: readonly T[],
  statusOf: (id: string) => string | undefined,
): T[] {
  return [...entries].sort((a, b) => {
    const rank = serviceStatusRank(statusOf(a.id)) - serviceStatusRank(statusOf(b.id));
    if (rank !== 0) return rank;
    const popular = (a.popularRank ?? 999) - (b.popularRank ?? 999);
    return popular !== 0 ? popular : a.name.localeCompare(b.name);
  });
}
