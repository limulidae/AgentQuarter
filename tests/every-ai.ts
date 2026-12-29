import { ANYOWL_AI } from '../shared/anyowl.js';

/**
 * Import this for tests of rules that hold for every signed-in AI
 * (confidential work, model lists, fallbacks) and use one that the
 * office cannot offer. What it does with those is in
 * unavailable-ai.test.ts.
 */
Object.assign(ANYOWL_AI, { antigravity: 'antigravity', gemini: 'gemini', 'muse-code': 'muse' });
