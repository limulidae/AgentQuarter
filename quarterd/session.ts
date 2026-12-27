import {
  sessionSupported,
  validSessionId,
  type SessionDescriptor,
  type SessionOutcome,
} from '../shared/session.js';
import type { AdapterKind } from '../shared/types.js';
import { cliProgramName, friendlyCliName, runCli, type CliTemplate, type EnvSnapshot } from './runner.js';

/**
 * quarterd's half of per-employee CLI sessions: given the descriptor
 * main stored for this employee, apply the CLI's own resume flags to
 * the template quarterd was about to run. Flags verified from each
 * CLI's --help (see shared/session.ts for the evidence table):
 * - claude: `--session-id <uuid>` first, `--resume <id>` after.
 * - cursor-agent: `create-chat` mints an id, `--resume <chatId>`
 *   continues it (also for the first task, into the empty chat).
 *
 * Honest one-shot fallback: a custom command that is not the real CLI
 * (wrapper script, renamed binary), a template that already carries
 * its own session flags, or a Cursor that refuses create-chat all run
 * the task without a session and report `unsupported`, so the office
 * labels it instead of pretending continuity. The task itself is
 * never failed just because continuity was unavailable, and a failed
 * resume is never auto-retried one-shot (an outward action must not
 * run twice) — the boss resets the session from the employee card.
 */

/** Command basenames that really are the CLI whose flags we know. */
const EXPECTED_COMMANDS: Partial<Record<AdapterKind, string[]>> = {
  'claude-code': ['claude'],
  cursor: ['cursor-agent', 'cursor'],
};

const SESSION_FLAGS = ['--resume', '--session-id', '--continue', '-c', '-r', '--conversation'];

export interface SessionPlan {
  /** Extra argv appended to the template, or null for one-shot. */
  extraArgs: string[] | null;
  /** Session id the run will use (after any create step). */
  sessionId: string | null;
  outcome: SessionOutcome;
}

/**
 * Decide how this run uses the session, creating a Cursor chat when
 * the employee has none yet. `createChat` is injectable for tests;
 * production runs the template's own command through runCli, so the
 * chat is created by quarterd with the same stripped environment as
 * every other CLI invocation.
 */
export async function planSessionRun(
  adapter: AdapterKind,
  template: CliTemplate,
  descriptor: SessionDescriptor,
  cwd: string,
  snapshot?: EnvSnapshot,
  createChat: (
    template: CliTemplate,
    cwd: string,
    snapshot?: EnvSnapshot,
  ) => Promise<string | null> = defaultCreateChat,
): Promise<SessionPlan> {
  const unsupported = (reason: string): SessionPlan => ({
    extraArgs: null,
    sessionId: null,
    outcome: { status: 'unsupported', reason },
  });
  if (!sessionSupported(adapter)) {
    return unsupported(
      `${friendlyCliName(template.command)} tasks run one at a time (no resumable session).`,
    );
  }
  const expected = EXPECTED_COMMANDS[adapter] ?? [];
  if (!expected.includes(cliProgramName(template.command))) {
    return unsupported(
      `The configured command for this brain is not the standard ${friendlyCliName(template.command)} program, so Agent Quarter cannot safely add its session flags. Tasks run one at a time.`,
    );
  }
  if (template.args.some((a) => SESSION_FLAGS.includes(a) || a.startsWith('--resume='))) {
    return unsupported(
      'This brain\u2019s configured command already sets its own session flags, so Agent Quarter leaves sessions to that command. Tasks run one at a time here.',
    );
  }
  if (descriptor.sessionId !== null && !validSessionId(adapter, descriptor.sessionId)) {
    return unsupported(
      'The stored session id is not in a form this program accepts, so the task ran one-shot.',
    );
  }

  if (adapter === 'claude-code') {
    // Main mints the UUID; --session-id creates, --resume continues.
    if (!descriptor.sessionId) {
      return unsupported('No session id was prepared for this employee, so the task ran one-shot.');
    }
    return {
      extraArgs: descriptor.established
        ? ['--resume', descriptor.sessionId]
        : ['--session-id', descriptor.sessionId],
      sessionId: descriptor.sessionId,
      outcome: { status: 'active', sessionId: descriptor.sessionId, established: descriptor.established },
    };
  }

  // Cursor: mint an empty chat first when the employee has none.
  let chatId = descriptor.sessionId;
  if (!chatId) {
    chatId = await createChat(template, cwd, snapshot);
    if (!chatId || !validSessionId(adapter, chatId)) {
      return unsupported(
        'Cursor would not create a continuing chat on this computer (create-chat failed or returned no id), so tasks run one at a time. Reset the session on the employee card to try again.',
      );
    }
  }
  return {
    extraArgs: ['--resume', chatId],
    sessionId: chatId,
    // The chat exists the moment create-chat returns its id, and an
    // id main stored was established by an earlier run.
    outcome: { status: 'active', sessionId: chatId, established: true },
  };
}

async function defaultCreateChat(
  template: CliTemplate,
  cwd: string,
  snapshot?: EnvSnapshot,
): Promise<string | null> {
  const result = await runCli(
    { ...template, args: ['create-chat'], timeoutMs: 30_000 },
    { prompt: '', model: '', cwd, employee: '' },
    snapshot,
  );
  if (!result.ok) return null;
  // Help says create-chat returns the new chat's ID. Accept a lone id
  // (last non-empty line if the program prints anything around it);
  // anything else is not an id we may resume.
  const lines = result.output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const candidate = lines[lines.length - 1] ?? '';
  return validSessionId('cursor', candidate) ? candidate : null;
}
