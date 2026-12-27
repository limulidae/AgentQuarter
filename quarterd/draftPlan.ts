import type { AdapterKind } from '../shared/types.js';
import type { CliTemplate } from './runner.js';

/**
 * Draft-phase policy lives with quarterd, the executor: main asks
 * whether a brain may write an outward draft, quarterd enforces the
 * restriction when it runs the CLI (locally or on a remote host).
 */

/**
 * Draft-phase tool restriction. The draft phase must not be able to perform
 * the outward action, so it is enforced by the runtime, not just the prompt:
 * - mock / openai-compatible: no tools exist in our call at all — safe.
 * - claude-code: `--tools Read,Grep,Glob,Bash` makes only read tools plus
 *   Bash available, `--allowedTools` auto-allows the read tools and a small
 *   set of read-only `gh` commands (pr/issue view/list/diff/checks) so a
 *   code-review draft can actually see the PR, and `--disallowedTools`
 *   denies Edit/Write/WebFetch/WebSearch. Two more flags close the ways a
 *   draft could still act before approval (#25): `--setting-sources ''`
 *   loads no user/project/local settings, so allow rules (e.g.
 *   `Bash(gh pr comment *)`), hooks, and plugins from `~/.claude/` or the
 *   workspace's `.claude/` cannot widen the draft; and
 *   `--permission-mode dontAsk` denies everything `--allowedTools` and
 *   Claude Code's built-in read-only set do not cover. Plan mode is NOT
 *   read-only for Bash: on auto-mode models it sends shell commands
 *   outside the allowlist to Claude Code's classifier, which can approve
 *   them. The allowlist is overridable via `draftReadOnlyTools` in
 *   config.local.json. Side effects: drafts no longer auto-load
 *   `CLAUDE.md`, and an API key that exists only in Claude's
 *   `settings.json` is not seen by drafts (put it in
 *   `adapters.claude-code.env` instead; a normal `claude` login is still
 *   read).
 * - cursor: `--mode ask` is read-only Q&A, plus `--sandbox enabled`.
 *   (Verified against `cursor-agent --help`.)
 * - codex: `codex exec -s read-only` sandbox (verified against
 *   codex-cli 0.164.0 --help on the dev box; a signed-in draft run is
 *   untested there).
 * - antigravity / gemini / opencode / muse-code / copilot / grok:
 *   restriction cannot be guaranteed. Copilot prompt mode requires
 *   --allow-all-tools, so no read-only draft posture exists. Grok
 *   documents `--sandbox read-only`, unverified against its --help
 *   here, so drafts stay blocked by default.
 *   Muse Code's read-only posture (--disable-write) is not verified
 *   against its --help here, so drafts stay blocked by default.
 *   Antigravity's explicit allow rules take precedence in every execution
 *   mode, plan included, and there is no verified way to make a draft
 *   ignore the user's settings; Gemini plan mode is preview and can exit
 *   into implementation; OpenCode permission precedence via env is not
 *   documented as overriding user config, and MCP tools are not covered.
 *   Secure default: draft phase is BLOCKED unless the user configures
 *   `draftAdapters.<kind>` in config.local.json or explicitly lists the
 *   kind in `acknowledgeDraftRisk`.
 */
export const DRAFT_SAFE_ADAPTERS: AdapterKind[] = ['mock', 'openai-compatible'];
export const DRAFT_RESTRICTED_ADAPTERS: AdapterKind[] = ['claude-code', 'cursor', 'codex'];

export const DEFAULT_DRAFT_READ_ONLY_TOOLS = [
  'Read',
  'Grep',
  'Glob',
  'Bash(gh pr view *)',
  'Bash(gh pr diff *)',
  'Bash(gh pr list *)',
  'Bash(gh pr checks *)',
  'Bash(gh issue view *)',
  'Bash(gh issue list *)',
];

/**
 * Credential files a draft must never read, wherever they sit. The
 * earlier list named only `.env` itself, so `.env.local`, a `*.pem`
 * private key, `~/.netrc`, the GitHub CLI's token store, or our own
 * `data/quarterd.json` (per-start token) were all readable into a
 * draft the boss then approves. One list drives Read/Grep/Glob so
 * the three cannot drift apart.
 */
export const DRAFT_SECRET_PATHS = [
  '**/.env',
  '**/.env.*',
  '**/.envrc',
  '**/config.local.json',
  '**/.session-token',
  '**/quarterd.json',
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

function claudeDraftArgs(readOnlyTools: string[]): string[] {
  const builtinTools = [...new Set(readOnlyTools.map((t) => t.replace(/\(.*$/, '')))];
  return [
    '-p',
    '{prompt}',
    '--model',
    '{model}',
    '--tools',
    builtinTools.join(','),
    '--allowedTools',
    ...readOnlyTools,
    '--disallowedTools',
    'Edit',
    'Write',
    'NotebookEdit',
    'WebFetch',
    'WebSearch',
    // Read is allowlisted for repo context, but a prompt-injected draft
    // must not pull secrets into the draft text the boss then approves:
    // deny the credential files by name wherever they sit. (Claude Code
    // permission-rule path syntax; deny rules win over the allowlist.)
    // Permission rules are tool-scoped: denying Read alone would leave
    // Grep free to search the same files and copy secrets into the
    // draft, and Glob free to enumerate where credentials live, so
    // every path is denied for all three. (Not live-verified against
    // a real CLI here.)
    ...['Read', 'Grep', 'Glob'].flatMap((tool) => DRAFT_SECRET_PATHS.map((path) => `${tool}(${path})`)),
    // The gh allowlist pins the subcommand, not the flags: --repo/-R
    // would read another repository into the draft, --web opens a
    // browser (an outward local action) during the draft phase.
    'Bash(gh * --repo *)',
    'Bash(gh * --repo=*)',
    'Bash(gh * -R *)',
    'Bash(gh * --web*)',
    'Bash(gh * --hostname *)',
    '--strict-mcp-config',
    // Empty value is deliberate: load no settings sources at all, so user /
    // project / local allow rules, hooks, and plugins cannot widen the
    // draft allowlist (#25).
    '--setting-sources',
    '',
    '--permission-mode',
    'dontAsk',
  ];
}

const BUILTIN_DRAFT_ARGS: Partial<Record<AdapterKind, string[]>> = {
  cursor: ['-p', '{prompt}', '--model', '{model}', '--mode', 'ask', '--sandbox', 'enabled'],
  codex: ['exec', '{prompt}', '--model', '{model}', '-s', 'read-only', '--skip-git-repo-check'],
  // No antigravity template: its allow rules override plan mode and there
  // is no verified settings-ignore flag, so drafts are blocked by default
  // (see the draft-restriction comment above).
};

const DEFAULT_COMMANDS: Partial<Record<AdapterKind, string>> = {
  'claude-code': 'claude',
  cursor: 'cursor-agent',
  antigravity: 'agy',
  gemini: 'gemini',
  opencode: 'opencode',
  'muse-code': 'muse',
  codex: 'codex',
  copilot: 'copilot',
  grok: 'grok',
};

export type DraftPlan =
  | { kind: 'no-tools' }
  | { kind: 'template'; template: CliTemplate; source: 'builtin' | 'configured' | 'acknowledged' }
  /** Draft runs on a remote host's quarterd, which applies its own
   *  draft restriction there; main cannot verify it beyond the host's
   *  advertised phase capability, and the host refuses when it has no
   *  restricted draft template for that brain. */
  | { kind: 'remote' }
  | { kind: 'blocked'; error: string };

/** The slice of office config draft planning needs (structural). */
export interface DraftConfig {
  adapters: Partial<Record<AdapterKind, CliTemplate>>;
  draftAdapters?: Partial<Record<AdapterKind, CliTemplate>>;
  draftRiskAcknowledged?: AdapterKind[];
  draftReadOnlyTools?: string[];
}

export function resolveDraftPlan(config: DraftConfig, model: { adapter: AdapterKind }): DraftPlan {
  if (model.adapter === 'remote-host') return { kind: 'remote' };
  if (DRAFT_SAFE_ADAPTERS.includes(model.adapter)) return { kind: 'no-tools' };
  const configured = config.draftAdapters?.[model.adapter];
  if (configured && configured.command) {
    return { kind: 'template', template: configured, source: 'configured' };
  }
  const builtinArgs =
    model.adapter === 'claude-code'
      ? claudeDraftArgs(
          config.draftReadOnlyTools && config.draftReadOnlyTools.length > 0
            ? config.draftReadOnlyTools
            : DEFAULT_DRAFT_READ_ONLY_TOOLS,
        )
      : BUILTIN_DRAFT_ARGS[model.adapter];
  if (builtinArgs) {
    const base = config.adapters[model.adapter];
    return {
      kind: 'template',
      source: 'builtin',
      template: {
        command: base?.command || DEFAULT_COMMANDS[model.adapter] || '',
        args: builtinArgs,
        timeoutMs: base?.timeoutMs ?? 300_000,
        env: base?.env,
        passEnv: base?.passEnv,
      },
    };
  }
  if ((config.draftRiskAcknowledged ?? []).includes(model.adapter)) {
    const base = config.adapters[model.adapter];
    const command = base?.command || DEFAULT_COMMANDS[model.adapter] || '';
    if (command) {
      return {
        kind: 'template',
        source: 'acknowledged',
        template: {
          command,
          args: base?.args ?? ['-p', '{prompt}', '--model', '{model}'],
          timeoutMs: base?.timeoutMs ?? 300_000,
          env: base?.env,
          passEnv: base?.passEnv,
        },
      };
    }
  }
  return {
    kind: 'blocked',
    error:
      `Draft phase blocked for ${model.adapter}: tool restriction cannot be guaranteed for this runtime, ` +
      `so an outward-action draft could act before approval. Configure draftAdapters.${model.adapter} ` +
      `in config.local.json with a read-only command, or explicitly add "${model.adapter}" to ` +
      `acknowledgeDraftRisk there if you accept the risk.`,
  };
}
