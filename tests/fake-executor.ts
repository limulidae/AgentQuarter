import { ai, type RunInput } from '../server/ai/index.js';
import type { RunResult } from '../server/cliProbe.js';

/**
 * Install a fake connection to the AI for dispatch/adapter tests: the
 * singleton's run/cancel/deleteAgent are patched in-process (the
 * same object adapters/dispatch import), so no program starts and no
 * real CLI is touched. Returns a restore function.
 */
export function installFakeExecutor(
  handler: (input: RunInput) => Promise<RunResult | string> | RunResult | string,
): { calls: RunInput[]; cancelled: string[]; deleted: string[]; restore: () => void } {
  const calls: RunInput[] = [];
  const cancelled: string[] = [];
  const deleted: string[] = [];
  const original = {
    run: ai.run.bind(ai),
    cancel: ai.cancel.bind(ai),
    deleteAgent: ai.deleteAgent.bind(ai),
  };
  ai.run = async (input: RunInput): Promise<RunResult> => {
    calls.push(input);
    const result = await handler(input);
    if (typeof result === 'string') {
      return {
        ok: true,
        output: result,
        error: null,
        spawned: true,
        ...(input.sessionEligible
          ? {
              session: {
                status: 'active' as const,
                sessionId: input.sessionAgentId ?? `fake-agent-${input.taskId}`,
                established: true,
              },
            }
          : {}),
      };
    }
    return result;
  };
  ai.cancel = async (taskId: string): Promise<number> => {
    cancelled.push(taskId);
    return 1;
  };
  ai.deleteAgent = async (agentId: string): Promise<boolean> => {
    deleted.push(agentId);
    return true;
  };
  return {
    calls,
    cancelled,
    deleted,
    restore: () => {
      ai.run = original.run;
      ai.cancel = original.cancel;
      ai.deleteAgent = original.deleteAgent;
    },
  };
}
