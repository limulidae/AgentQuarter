import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SERVICES as SERVICE_CATALOG,
  modelsSupported,
  serviceDef as serviceById,
} from '../shared/services.js';
import { DEFAULT_CLI_TEMPLATES, KNOWN_CLI_PROGRAMS, buildCommand } from '../server/cliProbe.js';
import { DRAFT_RESTRICTED_ADAPTERS, resolveDraftPlan } from '../server/paseoExecutor.js';
import { SESSION_SUPPORTED_ADAPTERS } from '../shared/session.js';
import {
  parseCodexLoginStatus,
  parseGrokModelList,
  parseMuseModelList,
  parseMuseUsage,
} from '../server/services.js';
import type { AppConfig } from '../server/config.js';

/**
 * Muse Code / Meta Model API / Codex / GitHub Copilot / Grok Build
 * catalog entries (2026-12-27). None of these subscriptions exist on
 * the dev box, so nothing here claims a real dispatch: templates and
 * parsers are pinned to documented/--help-verified shapes only, and
 * the services stay "joined-unverified" until a real task proves them.
 */

const bareConfig = { adapters: {}, draftRiskAcknowledged: [] } as unknown as AppConfig;

test('catalog carries muse-code, meta-model-api, codex, copilot, grok as subscription/api services', () => {
  for (const id of ['muse-code', 'codex', 'copilot', 'grok'] as const) {
    const def = serviceById(id);
    assert.ok(def, id);
    assert.equal(def.kind, 'cli');
    assert.equal(def.category, 'subscription');
    assert.equal(def.outwardNeedsSetup, true);
    assert.ok(def.descEn.length > 20 && def.descZh.length > 10);
    assert.ok(def.howEn.length > 20 && def.howZh.length > 10);
  }
  const meta = serviceById('meta-model-api');
  assert.ok(meta);
  assert.equal(meta.kind, 'api');
  assert.equal(meta.baseUrl, 'https://api.meta.ai/v1');
  assert.equal(meta.defaultModel, 'muse-spark-1.3');
  assert.deepEqual(meta.modelSuggestions, ['muse-spark-1.3', 'muse-wonder-1.0', 'muse-ember-1.1']);
  const llama = serviceById('llama-api');
  assert.ok(llama);
  assert.equal(llama.kind, 'api');
  assert.equal(llama.baseUrl, 'https://api.llama.com/compat/v1');
  assert.equal(llama.defaultModel, 'Llama-4-Maverick-17B-128E-Instruct-FP8');
  assert.ok(llama.modelSuggestions?.includes('Llama-4-Scout-17B-16E-Instruct-FP8'));
  assert.match(llama.howEn, /LLAMA_API_KEY/);
  // Contributor API model ids were removed 2026-12-16; never suggest them.
  assert.ok(!meta.modelSuggestions?.some((m) => m.includes('contributor')));
  // Ranks are unique so the picker order is deterministic.
  const ranks = SERVICE_CATALOG.map((s) => s.popularRank);
  assert.equal(new Set(ranks).size, ranks.length);
});

test('muse template forces contributor mode off and never uses --yolo', () => {
  const t = DEFAULT_CLI_TEMPLATES['muse-code'];
  assert.equal(t.command, 'muse');
  const { args } = buildCommand(t, { prompt: 'hi', model: 'muse-spark-1.3', cwd: '/tmp', employee: 'e' });
  assert.deepEqual(args, [
    'exec',
    'hi',
    '--model',
    'muse-spark-1.3',
    '--disable-approval',
    '--contributor-mode',
    'off',
  ]);
  assert.ok(!args.includes('--yolo'));
  assert.deepEqual(t.passEnv, ['META_API_KEY']);
  // The warning is in the user-facing copy, both languages.
  const def = serviceById('muse-code')!;
  assert.match(def.howEn, /Contributor mode/);
  assert.match(def.howZh, /Contributor mode/);
});

test('codex/copilot/grok templates match documented headless flags', () => {
  const codex = buildCommand(DEFAULT_CLI_TEMPLATES.codex, {
    prompt: 'hi',
    model: '',
    cwd: '/tmp',
    employee: 'e',
  });
  // Empty model drops the flag: Codex takes its configured default.
  assert.deepEqual(codex.args, ['exec', 'hi', '--sandbox', 'workspace-write', '--skip-git-repo-check']);
  assert.ok(!codex.args.includes('--dangerously-bypass-approvals-and-sandbox'));

  const copilot = buildCommand(DEFAULT_CLI_TEMPLATES.copilot, {
    prompt: 'hi',
    model: '',
    cwd: '/tmp',
    employee: 'e',
  });
  assert.deepEqual(copilot.args, ['-p', 'hi', '--allow-all-tools', '-s']);
  assert.ok(!copilot.args.includes('--allow-all'));
  assert.ok(!copilot.args.includes('--yolo'));

  const grok = buildCommand(DEFAULT_CLI_TEMPLATES.grok, {
    prompt: 'hi',
    model: 'grok-4.7',
    cwd: '/tmp',
    employee: 'e',
  });
  assert.deepEqual(grok.args, ['-p', 'hi', '--model', 'grok-4.7', '--always-approve', '--no-auto-update']);

  for (const prog of ['muse', 'codex', 'copilot', 'grok']) assert.ok(KNOWN_CLI_PROGRAMS.has(prog), prog);
});

test('draft posture: codex read-only sandbox; muse/copilot/grok need a listed plan mode', () => {
  assert.ok(DRAFT_RESTRICTED_ADAPTERS.includes('codex'));
  const codexPlan = resolveDraftPlan(bareConfig, { adapter: 'codex' });
  assert.equal(codexPlan.kind, 'restricted');
  if (codexPlan.kind === 'restricted') {
    assert.equal(codexPlan.policy.options?.sandbox_mode, 'read-only');
    assert.equal(codexPlan.policy.options?.approval_policy, 'never');
    assert.equal(codexPlan.policy.toolPolicy.unmatched, 'deny');
  }
  // Mode-required adapters: restricted at planning time, enforced
  // against the provider's actual modes at run time (paseoExecutor).
  for (const adapter of ['muse-code', 'copilot', 'grok'] as const) {
    assert.equal(resolveDraftPlan(bareConfig, { adapter }).kind, 'restricted', adapter);
  }
});

test('sessions: every CLI adapter gets a Paseo agent session', () => {
  for (const adapter of ['muse-code', 'codex', 'copilot', 'grok'] as const) {
    assert.ok(SESSION_SUPPORTED_ADAPTERS.includes(adapter), adapter);
  }
});

test('model-list support matches what each CLI can actually report', () => {
  assert.equal(modelsSupported(serviceById('muse-code')!), true);
  assert.equal(modelsSupported(serviceById('grok')!), true);
  // Codex has no list command; Copilot lists models only interactively.
  assert.equal(modelsSupported(serviceById('codex')!), false);
  assert.equal(modelsSupported(serviceById('copilot')!), false);
});

test('parseCodexLoginStatus reads only what codex login status prints', () => {
  assert.deepEqual(parseCodexLoginStatus('Not logged in', 1), { signedIn: false });
  assert.deepEqual(parseCodexLoginStatus('Logged in using ChatGPT', 0), {
    signedIn: true,
    plan: 'ChatGPT',
  });
  const api = parseCodexLoginStatus('Logged in using an API key - sk-***', 0);
  assert.deepEqual(api, { signedIn: true, plan: 'API key' });
  assert.equal(parseCodexLoginStatus('something else entirely', 0), undefined);
});

test('parseMuseUsage is defensive: evidence only, no invented quota', () => {
  assert.deepEqual(parseMuseUsage('Not logged in', 1), { signedIn: false });
  assert.equal(parseMuseUsage('garbage', 0), undefined);
  const info = parseMuseUsage(
    JSON.stringify({
      plan: 'Muse Code Power Usage',
      email: 'a@example.com',
      windows: [{ name: '5-hour', remainingPercent: 80, resetsAt: '2026-12-28T00:00:00Z' }],
    }),
    0,
  );
  assert.equal(info?.signedIn, true);
  assert.equal(info?.plan, 'Muse Code Power Usage');
  assert.equal(info?.quota?.[0]?.remainingPercent, 80);
});

test('model list parsers accept documented shapes and reject noise', () => {
  assert.deepEqual(parseMuseModelList('muse-spark-1.3 - Muse Spark\nmuse-wonder-1.0\nnot a model line'), [
    { id: 'muse-spark-1.3', label: 'Muse Spark' },
    { id: 'muse-wonder-1.0', label: 'muse-wonder-1.0' },
  ]);
  assert.deepEqual(parseGrokModelList('grok-4.7 - Grok 4.7\ngrok-4.6\nAvailable models:'), [
    { id: 'grok-4.7', label: 'Grok 4.7' },
    { id: 'grok-4.6', label: 'grok-4.6' },
  ]);
});

test('no MCP server is shipped for the Muse family', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    bin?: Record<string, string>;
  };
  assert.ok(!Object.keys(pkg.bin ?? {}).some((k) => /mcp/i.test(k)));
});
