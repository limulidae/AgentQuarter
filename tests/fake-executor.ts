import { paseoExecutor, type ExecutorRunInput } from '../server/paseoExecutor.js';
import type { RunResult } from '../server/cliProbe.js';

/**
 * Install a fake Paseo executor for dispatch/adapter tests: the
 * singleton's run/cancel/deleteAgent are patched in-process (the
 * same object adapters/dispatch import), so no daemon spawns and no
 * real CLI is touched. Returns a restore function.
 */
export function installFakeExecutor(
  handler: (input: ExecutorRunInput) => Promise<RunResult | string> | RunResult | string,
): { calls: ExecutorRunInput[]; cancelled: string[]; deleted: string[]; restore: () => void } {
  const calls: ExecutorRunInput[] = [];
  const cancelled: string[] = [];
  const deleted: string[] = [];
  const original = {
    run: paseoExecutor.run.bind(paseoExecutor),
    cancel: paseoExecutor.cancel.bind(paseoExecutor),
    deleteAgent: paseoExecutor.deleteAgent.bind(paseoExecutor),
  };
  paseoExecutor.run = async (input: ExecutorRunInput): Promise<RunResult> => {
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
  paseoExecutor.cancel = async (taskId: string): Promise<number> => {
    cancelled.push(taskId);
    return 1;
  };
  paseoExecutor.deleteAgent = async (agentId: string): Promise<boolean> => {
    deleted.push(agentId);
    return true;
  };
  return {
    calls,
    cancelled,
    deleted,
    restore: () => {
      paseoExecutor.run = original.run;
      paseoExecutor.cancel = original.cancel;
      paseoExecutor.deleteAgent = original.deleteAgent;
    },
  };
}
