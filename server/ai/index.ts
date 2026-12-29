import type { AdapterKind } from '../../shared/types.js';
import type { RunResult } from '../cliProbe.js';
import type { AppConfig } from '../config.js';
import { runsOnAnyOwl } from '../../shared/anyowl.js';
import { AnyOwl } from './anyowl.js';
import {
  DRAFT_SAFE_ADAPTERS,
  PaseoExecutor,
  paseoProviderFor,
  resolveDraftPlan as paseoDraftPlan,
} from './paseo.js';
import type { AiConnection, DraftPlan, RunInput } from './types.js';

/**
 * The one place where the office meets a signed-in AI. Everything
 * else in the server imports from here and does not know what is
 * behind it:
 *
 * - AnyOwl (anyowl.ts), the person's own program, runs every AI that
 *   it has a way for.
 * - Paseo (paseo.ts), bundled since 0.4.0, stays for the AIs that
 *   AnyOwl has no way for yet. It is started only when one of those
 *   is used. When the last one moves, the file and its packages go.
 *
 * Demo and API-key brains never come here (server/adapters.ts).
 */

export type { DraftPlan, RunInput } from './types.js';
export { DEFAULT_DRAFT_READ_ONLY_TOOLS, DRAFT_RESTRICTED_ADAPTERS, DRAFT_SAFE_ADAPTERS } from './paseo.js';

export const anyOwl = new AnyOwl();
export const paseo = new PaseoExecutor();

export { runsOnAnyOwl } from '../../shared/anyowl.js';

/** Conversations of AnyOwl begin with this; those of Paseo do not. */
const OWL_CONVERSATION = /^c_/;

/** What restricts a draft with this AI, or why there can be none. */
export function resolveDraftPlan(
  config: { draftRiskAcknowledged?: AdapterKind[]; draftReadOnlyTools?: string[] },
  model: { adapter: AdapterKind },
): DraftPlan {
  if (DRAFT_SAFE_ADAPTERS.includes(model.adapter)) return { kind: 'no-tools' };
  if (runsOnAnyOwl(model.adapter)) {
    return {
      kind: 'restricted',
      policy: {
        label:
          'AnyOwl lets a draft read the folder and nothing more: no change, no command, no web, no key files',
      },
    };
  }
  return paseoDraftPlan(config, model);
}

class Ai implements AiConnection {
  bind(config: AppConfig): void {
    anyOwl.bind(config);
    paseo.bind(config);
  }

  /** Is any AI in use that only Paseo can run? */
  needsPaseo(adapters: Iterable<AdapterKind>): boolean {
    for (const adapter of adapters) {
      if (!runsOnAnyOwl(adapter) && paseoProviderFor(adapter)) return true;
    }
    return false;
  }

  run(input: RunInput): Promise<RunResult> {
    return (runsOnAnyOwl(input.adapter) ? anyOwl : paseo).run(input);
  }

  async cancel(taskId: string): Promise<number> {
    const [a, b] = await Promise.all([anyOwl.cancel(taskId), paseo.cancel(taskId)]);
    return a + b;
  }

  async cancelAll(): Promise<number> {
    const [a, b] = await Promise.all([anyOwl.cancelAll().catch(() => 0), paseo.cancelAll().catch(() => 0)]);
    return a + b;
  }

  async deleteAgent(id: string): Promise<boolean> {
    if (!id) return false;
    if (OWL_CONVERSATION.test(id)) return anyOwl.deleteAgent(id);
    // Not worth starting a program for: an agent nobody resumes does nothing.
    return paseo.status().state === 'running' ? paseo.deleteAgent(id) : false;
  }

  async shutdown(): Promise<void> {
    await Promise.all([anyOwl.shutdown().catch(() => undefined), paseo.shutdown().catch(() => undefined)]);
  }
}

/** The office's connection to its signed-in AIs (tests patch it). */
export const ai = new Ai();
