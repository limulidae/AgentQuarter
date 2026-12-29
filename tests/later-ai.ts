import { ANYOWL_AI } from '../shared/anyowl.js';

/**
 * Import this for tests of rules that hold for every signed-in AI
 * (confidential work, model lists, fallbacks) and use one that AnyOwl
 * has no way for yet. It is also the proof that such an AI comes back
 * with its line in ANYOWL_AI and nothing else. What the office does
 * until then is in not-yet.test.ts.
 */
Object.assign(ANYOWL_AI, {
  opencode: 'opencode',
  antigravity: 'antigravity',
  copilot: 'copilot',
  cursor: 'grok',
  gemini: 'gemini',
  grok: 'grok',
  'muse-code': 'muse',
});
