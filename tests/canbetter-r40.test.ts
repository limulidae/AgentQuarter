import assert from 'node:assert/strict';
import test from 'node:test';
import { DRAFT_SECRET_PATHS, resolveDraftPlan } from '../quarterd/draftPlan.js';

/**
 * Round 40: the Claude Code draft denylist named only `.env` itself,
 * so `.env.local`, private keys, `~/.netrc`, the GitHub CLI token
 * store, and Agent Quarter's own `data/quarterd.json` token file
 * could be read (or Grep-searched) into a draft the boss approves.
 */

function claudeDraftArgs(): string[] {
  const plan = resolveDraftPlan({ adapters: {} }, { adapter: 'claude-code' });
  assert.equal(plan.kind, 'template');
  if (plan.kind !== 'template') throw new Error('unreachable');
  return plan.template.args;
}

test('draft denylist covers env variants, keys, token stores for Read/Grep/Glob', () => {
  const args = claudeDraftArgs();
  const denied = args.slice(args.indexOf('--disallowedTools') + 1);
  for (const path of [
    '**/.env',
    '**/.env.*',
    '**/config.local.json',
    '**/.session-token',
    '**/quarterd.json',
    '**/*.pem',
    '**/*.key',
    '**/id_rsa*',
    '**/.netrc',
    '**/.git-credentials',
    '~/.ssh/**',
    '~/.config/gh/**',
  ]) {
    for (const tool of ['Read', 'Grep', 'Glob']) {
      assert.ok(denied.includes(`${tool}(${path})`), `${tool}(${path}) denied`);
    }
  }
  // Every listed path is denied for all three tools — no drift.
  for (const path of DRAFT_SECRET_PATHS) {
    for (const tool of ['Read', 'Grep', 'Glob']) {
      assert.ok(denied.includes(`${tool}(${path})`), `${tool}(${path}) denied`);
    }
  }
});
