import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCommand, resolveDraftPlan } from '../server/adapters.js';
import type { AppConfig } from '../server/config.js';
import type { ModelConfig } from '../shared/types.js';
import { isInsideAllowlist } from '../server/config.js';

test('buildCommand expands placeholders', () => {
  const r = buildCommand(
    { command: 'claude', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 1000 },
    { prompt: 'do it', model: 'opus', cwd: '/tmp/x', employee: 'Finn' },
  );
  assert.equal(r.command, 'claude');
  assert.deepEqual(r.args, ['-p', 'do it', '--model', 'opus']);
});

test('empty model drops flag and argument', () => {
  const r = buildCommand(
    { command: 'opencode', args: ['run', '{prompt}', '--model', '{model}'], timeoutMs: 1000 },
    { prompt: 'do it', model: '', cwd: '/tmp/x', employee: 'Finn' },
  );
  assert.deepEqual(r.args, ['run', 'do it']);
});

test('workspace allowlist', () => {
  assert.ok(isInsideAllowlist('/home/u/work/repo', ['/home/u/work']));
  assert.ok(isInsideAllowlist('/home/u/work', ['/home/u/work']));
  assert.ok(!isInsideAllowlist('/home/u/other', ['/home/u/work']));
  assert.ok(!isInsideAllowlist('/home/u/work-evil', ['/home/u/work']));
});

const baseConfig = {
  port: 4600,
  token: '',
  dataDir: '/tmp',
  workspaces: [],
  adapters: {},
  draftRiskAcknowledged: [],
  draftUseEmployeeWorkspace: false,
  allowedHosts: [],
  allowedOrigins: [],
  devMode: false,
} as AppConfig;
const modelOf = (adapter: ModelConfig['adapter']): ModelConfig => ({
  id: adapter,
  name: adapter,
  adapter,
  model: 'm',
  internal: false,
});

test('draft plan: mock/openai-compatible have no tools', () => {
  assert.equal(resolveDraftPlan(baseConfig, modelOf('mock')).kind, 'no-tools');
  assert.equal(resolveDraftPlan(baseConfig, modelOf('openai-compatible')).kind, 'no-tools');
});

test('draft plan: claude/codex/opencode restricted; mode-required adapters checked at run time', () => {
  // What a draft may really do is tested where it is held: for AnyOwl
  // in anyowl.test.ts, for Paseo in paseo-executor.test.ts.
  for (const kind of ['claude-code', 'codex', 'opencode'] as const) {
    assert.equal(resolveDraftPlan(baseConfig, modelOf(kind)).kind, 'restricted', kind);
  }
  // Antigravity/gemini/cursor(grok): restricted only when the
  // provider lists a plan/strict mode — enforced in the executor.
  for (const kind of ['antigravity', 'gemini', 'cursor'] as const) {
    assert.equal(resolveDraftPlan(baseConfig, modelOf(kind)).kind, 'restricted', kind);
  }
  const acked: AppConfig = {
    ...baseConfig,
    draftRiskAcknowledged: ['gemini'],
  };
  assert.equal(resolveDraftPlan(acked, modelOf('gemini')).kind, 'acknowledged');
});

test('buildCommand preserves $ patterns and literal placeholders in the prompt verbatim', () => {
  const draft = "cost $$5, run printf $'a' and {model} and $& and $1 and {prompt} and {cwd}";
  const r = buildCommand(
    { command: 'claude', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 1000 },
    { prompt: draft, model: 'gpt-x', cwd: '/tmp/x', employee: 'Finn' },
  );
  assert.deepEqual(r.args, ['-p', draft, '--model', 'gpt-x']);
});

test('execute report: only an explicit performed:true counts', async () => {
  const { parseExecuteReport } = await import('../server/adapters.js');
  assert.deepEqual(parseExecuteReport('done\nAQ_RESULT: {"performed": true, "evidence": "https://x/1"}'), {
    performed: true,
    evidence: 'https://x/1',
  });
  assert.equal(parseExecuteReport('AQ_RESULT: {"performed": false, "evidence": "denied"}').performed, false);
  assert.equal(parseExecuteReport('I could not post the comment: permission denied').performed, null);
  assert.equal(parseExecuteReport('AQ_RESULT: not json').performed, null);
});
