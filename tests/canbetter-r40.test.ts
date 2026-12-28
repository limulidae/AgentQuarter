import assert from 'node:assert/strict';
import test from 'node:test';
import { DRAFT_SECRET_PATHS, draftPolicyFor } from '../server/paseoExecutor.js';

/**
 * Round 40, carried into the Paseo executor: the Claude draft
 * denylist must cover `.env` variants, private keys, token stores,
 * and Agent Quarter's own credential files, for Read/Grep/Glob
 * alike — a prompt-injected draft must not pull secrets into the
 * text the boss then approves. (Best-effort provider enforcement,
 * labeled as such in the policy.)
 */

test('claude draft policy denies secret paths for Read/Grep/Glob', () => {
  const plan = draftPolicyFor('claude-code');
  assert.equal(plan.kind, 'restricted');
  if (plan.kind !== 'restricted') throw new Error('unreachable');
  const denied = plan.policy.options?.disallowedTools as string[];
  assert.ok(Array.isArray(denied));
  for (const tool of ['Edit', 'Write', 'Bash', 'WebFetch', 'WebSearch']) {
    assert.ok(denied.includes(tool), `${tool} denied`);
  }
  for (const path of DRAFT_SECRET_PATHS) {
    for (const tool of ['Read', 'Grep', 'Glob']) {
      assert.ok(denied.includes(`${tool}(${path})`), `${tool}(${path}) denied`);
    }
  }
  assert.equal(plan.policy.modeId, 'plan');
  assert.equal(plan.policy.toolPolicy.unmatched, 'deny');
  assert.deepEqual(
    plan.policy.toolPolicy.preapproved.map((t) => t.name),
    ['Read', 'Grep', 'Glob'],
  );
});
