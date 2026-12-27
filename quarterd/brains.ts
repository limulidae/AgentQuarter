import { SERVICES } from '../shared/services.js';
import type { AdapterKind } from '../shared/types.js';
import { resolveDraftPlan, type DraftConfig } from './draftPlan.js';
import type { QuarterdBrainConfig } from './protocol.js';
import { DEFAULT_CLI_TEMPLATES, type CliTemplate } from './runner.js';

/**
 * The brain registry quarterd executes from. Main builds it from the
 * office config and sends it over local IPC (`configure`); a standalone
 * quarterd builds the same registry from config.local.json itself.
 * Either way quarterd — not main — resolves templates and draft
 * restrictions at run time.
 *
 * Two kinds of entries:
 * - adapter brains (`claude-code`, `cursor`, ...): the local office
 *   dispatches to these. Never offered to a remote server directly.
 * - service brains (`claude-code`, `gemini-cli`, ... service ids):
 *   only for CLI subscriptions the owner joined on this computer, and
 *   the only brains (plus the labeled demo) a registered remote
 *   server may use. API-key services are not offered: they need no host.
 */

export const CLI_ADAPTER_KINDS: AdapterKind[] = [
  'claude-code',
  'cursor',
  'antigravity',
  'gemini',
  'opencode',
  'muse-code',
  'codex',
  'copilot',
  'grok',
];

export interface BrainRegistryInput extends DraftConfig {
  /** Service ids the owner joined on this computer (connectedAt set). */
  joinedServiceIds: string[];
  /** Working directory remote tasks run in on this host. */
  remoteCwd: string;
}

function brainFor(
  input: BrainRegistryInput,
  id: string,
  adapter: AdapterKind,
  remote: boolean,
): QuarterdBrainConfig {
  const executeTemplate: CliTemplate | null =
    input.adapters[adapter] ?? DEFAULT_CLI_TEMPLATES[adapter] ?? null;
  const plan = resolveDraftPlan(input, { adapter });
  return {
    id,
    adapter,
    remote,
    executeTemplate,
    draftTemplate: plan.kind === 'template' ? plan.template : null,
    draftError: plan.kind === 'blocked' ? plan.error : null,
    cwd: input.remoteCwd,
  };
}

export function buildBrainRegistry(input: BrainRegistryInput): QuarterdBrainConfig[] {
  const brains: QuarterdBrainConfig[] = [
    {
      id: 'demo',
      adapter: 'mock',
      remote: true,
      demo: true,
      executeTemplate: null,
      draftTemplate: null,
      draftError: null,
      cwd: input.remoteCwd,
    },
  ];
  for (const kind of CLI_ADAPTER_KINDS) {
    brains.push(brainFor(input, kind, kind, false));
  }
  for (const def of SERVICES) {
    if (def.kind !== 'cli') continue;
    if (!input.joinedServiceIds.includes(def.id)) continue;
    // Service id may equal the adapter kind (claude-code, cursor...):
    // that entry then doubles as the remote-offered brain.
    const existing = brains.find((b) => b.id === def.id);
    if (existing) {
      existing.remote = true;
      continue;
    }
    brains.push(brainFor(input, def.id, def.adapter, true));
  }
  return brains;
}
