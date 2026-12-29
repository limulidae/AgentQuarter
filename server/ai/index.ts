import type { AdapterKind } from '../../shared/types.js';
import { aiAvailable, ANYOWL_AI, NEEDS_EVERY_COMMAND, notAvailable } from '../../shared/anyowl.js';
import { AnyOwl } from './anyowl.js';
import type { AiConnection, DraftPlan } from './types.js';

/**
 * The one place where the office meets a signed-in AI. Everything
 * else in the server imports from here and does not know what is
 * behind it: AnyOwl (anyowl.ts), the person's own program. Which AIs
 * it can run stands in shared/anyowl.ts; the office refuses the others
 * plainly and keeps everything that belongs to them.
 *
 * Demo and API-key brains never come here (server/adapters.ts).
 */

export type { DraftPlan, RunInput } from './types.js';
export { runsOnAnyOwl } from '../../shared/anyowl.js';

export const anyOwl = new AnyOwl();

/** The office's connection to its signed-in AIs (tests patch it). */
export const ai: AiConnection = anyOwl;

/** What restricts a draft with this AI, or why there can be none. */
export function resolveDraftPlan(model: { adapter: AdapterKind; name?: string }): DraftPlan {
  if (model.adapter === 'mock' || model.adapter === 'openai-compatible') return { kind: 'no-tools' };
  if (!aiAvailable(model.adapter)) {
    return { kind: 'blocked', error: notAvailable(model.adapter, model.name ?? 'This AI') };
  }
  return {
    kind: 'restricted',
    policy: {
      label: NEEDS_EVERY_COMMAND.includes(ANYOWL_AI[model.adapter] ?? '')
        ? 'AnyOwl gives a draft with this AI words alone: no folder, no command, no web'
        : 'AnyOwl lets a draft read the folder and nothing more: no change, no command, no web, no key files',
    },
  };
}
