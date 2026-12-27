import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SERVICES } from '../shared/services.js';

// Users could not tell services apart when Antigravity and Muse
// Code shared one generic orbit icon. Every service now has a
// unique letter-monogram + color badge.
test('every service badge is unique and recognizable', () => {
  const monograms = SERVICES.map((s: (typeof SERVICES)[number]) => s.monogram);
  assert.equal(new Set(monograms).size, monograms.length, 'monograms must be unique');
  const pairs = SERVICES.map((s: (typeof SERVICES)[number]) => `${s.monogram}|${s.color}`);
  assert.equal(new Set(pairs).size, pairs.length, 'badge pairs must be unique');
  for (const s of SERVICES) {
    assert.match(s.monogram, /^[A-Za-z][A-Za-z+]$/, `${s.id} monogram`);
    assert.match(s.color, /^#[0-9A-Fa-f]{6}$/, `${s.id} color`);
  }
  const byId = Object.fromEntries(SERVICES.map((s: (typeof SERVICES)[number]) => [s.id, s.monogram]));
  assert.equal(byId['antigravity'], 'Ag');
  assert.equal(byId['muse-code'], 'Mu');
  assert.equal(byId['gemini-cli'], 'Ge');
});

test('official logos cover the branded services; fallbacks are explicit', async () => {
  const { SERVICE_LOGOS, SERVICE_LOGO_KEY } = await import('../src/serviceLogos.js');
  for (const id of [
    'claude-code',
    'antigravity',
    'gemini-cli',
    'muse-code',
    'codex',
    'copilot',
    'grok',
    'openai-api',
    'anthropic-api',
    'gemini-api',
    'meta-model-api',
  ]) {
    assert.ok(SERVICE_LOGOS[SERVICE_LOGO_KEY[id]], `${id} has an official logo`);
  }
  for (const id of ['opencode', 'openrouter', 'llama-api', 'custom', 'demo']) {
    assert.equal(SERVICE_LOGO_KEY[id], undefined, `${id} uses the letter badge`);
  }
});
