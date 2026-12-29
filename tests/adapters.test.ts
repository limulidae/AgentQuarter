import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCommand, resolveDraftPlan } from '../server/adapters.js';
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

const modelOf = (adapter: ModelConfig['adapter']): ModelConfig => ({
  id: adapter,
  name: adapter,
  adapter,
  model: 'm',
  internal: false,
});

test('draft plan: demo and API brains have no tools, AnyOwl holds the rest, others are not available yet', () => {
  assert.equal(resolveDraftPlan(modelOf('mock')).kind, 'no-tools');
  assert.equal(resolveDraftPlan(modelOf('openai-compatible')).kind, 'no-tools');
  // What a draft may really do is tested in anyowl.test.ts.
  for (const kind of ['claude-code', 'codex'] as const) {
    assert.equal(resolveDraftPlan(modelOf(kind)).kind, 'restricted', kind);
  }
  for (const kind of [
    'antigravity',
    'gemini',
    'cursor',
    'grok',
    'copilot',
    'opencode',
    'muse-code',
  ] as const) {
    const plan = resolveDraftPlan(modelOf(kind));
    assert.equal(plan.kind, 'blocked', kind);
    assert.match(plan.kind === 'blocked' ? plan.error : '', /not available in Agent Quarter yet/);
  }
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
