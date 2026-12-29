import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
// cross-spawn resolves .cmd/.bat shims (npm-installed CLIs like gemini.cmd on
// Windows) and quotes arguments safely; on POSIX it behaves like spawn.
import { spawn } from 'cross-spawn';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * In-main CLI probe runner, salvaged from the retired quarterd runner.
 *
 * Subscription brains themselves run through server/ai. What stays here
 * is the small, bounded machinery main still needs directly:
 * version/account/model probes for service detection (known CLIs only,
 * never a prompt, so no quota is spent), the secret-stripped child
 * environment those probes (and the programs of server/ai) inherit, and the
 * process-tree kill path. runCli/buildCommand remain for the probe
 * tests and template validation; no production path sends a task
 * prompt through them anymore.
 */

/** Default CLI templates per adapter kind (owner config overrides). */
export const DEFAULT_CLI_TEMPLATES: Record<string, CliTemplate> = {
  'claude-code': { command: 'claude', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
  cursor: { command: 'cursor-agent', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
  antigravity: { command: 'agy', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
  gemini: { command: 'gemini', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
  opencode: { command: 'opencode', args: ['run', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
  // Muse Code (Meta): headless `muse exec`. --disable-approval keeps
  // the OS sandbox on but never waits for a prompt nobody can answer;
  // --contributor-mode off means subscription content is not used to
  // train Meta models (the subscription default is on). META_API_KEY
  // is handed to this program only, for pay-as-you-go sign-in.
  'muse-code': {
    command: 'muse',
    args: ['exec', '{prompt}', '--model', '{model}', '--disable-approval', '--contributor-mode', 'off'],
    timeoutMs: 300_000,
    passEnv: ['META_API_KEY'],
  },
  // Codex (OpenAI): headless `codex exec`. workspace-write sandbox
  // confines writes to the employee workspace; --skip-git-repo-check
  // because employee workspaces are not always git repositories.
  // Empty {model} drops the flag, taking Codex's configured default
  // (ChatGPT sign-in and API-key sign-in allow different model names).
  // Flags verified against codex-cli 0.164.0 --help; a real signed-in
  // dispatch is untested here (no ChatGPT subscription on the dev box).
  codex: {
    command: 'codex',
    args: ['exec', '{prompt}', '--model', '{model}', '--sandbox', 'workspace-write', '--skip-git-repo-check'],
    timeoutMs: 300_000,
    passEnv: ['OPENAI_API_KEY'],
  },
  // GitHub Copilot CLI: non-interactive `-p`. --allow-all-tools is
  // required for prompt mode (per copilot --help); the narrower
  // --allow-all (paths/URLs too) is deliberately not used. -s prints
  // only the agent response. Untested with a real subscription here.
  copilot: {
    command: 'copilot',
    args: ['-p', '{prompt}', '--model', '{model}', '--allow-all-tools', '-s'],
    timeoutMs: 300_000,
    passEnv: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
  },
  // Grok Build (formerly Cursor): headless `-p`. The unified CLI
  // is `grok`; legacy `agent` / `cursor-agent` commands still work
  // and are resolved at run time when `grok` is not on PATH. --always-approve auto-approves
  // tool executions (explicit deny rules still apply); without it a
  // headless run can stall on an approval nobody can answer.
  // --no-auto-update keeps automation from phoning home mid-task.
  // Untested with a real subscription here.
  grok: {
    command: 'grok',
    args: ['-p', '{prompt}', '--model', '{model}', '--always-approve', '--no-auto-update'],
    timeoutMs: 300_000,
    passEnv: ['XAI_API_KEY'],
  },
};

/**
 * Unambiguous proof the service itself can no longer run work, as
 * opposed to this one task failing. Only these two kinds may demote a
 * service's "verified working" label (round 31): 'auth' = the key /
 * sign-in was rejected, 'quota' = the account's allowance is used up.
 * Everything else — 403, a general 429 rate limit, timeouts, network
 * errors, model errors — leaves the label alone: the service may be
 * fine and only this moment was not.
 */
export type FailureKind = 'auth' | 'quota';

export interface RunResult {
  ok: boolean;
  output: string;
  error: string | null;
  /** Set only on unambiguous auth/quota evidence; see FailureKind. */
  failureKind?: FailureKind;
  /**
   * False only when it is certain that nothing ran, so an approved
   * outward action was not attempted. True when the CLI process
   * actually started and exited (any code).
   * Session bookkeeping uses it: a Claude conversation handed
   * --session-id exists once the program ran, even if the task then
   * failed, so the next task must --resume it, not re-create it.
   * False/absent when the program never started (not installed…).
   */
  spawned?: boolean;
  /** The person stopped it where the AI runs, so no other AI should go on with it. */
  stopped?: boolean;
  /** What answered, as people call it: "Claude · Opus 5.6". */
  ranAs?: string;
  /** The employee's conversation after the run (server/ai). */
  session?: import('../shared/session.js').SessionOutcome;
}

export interface CliTemplate {
  command: string;
  args: string[];
  timeoutMs: number;
  /** Extra environment variables for this command (never secrets from the repo). */
  env?: Record<string, string>;
  /**
   * Names (never values) of variables to copy from the server process
   * environment into this adapter's CLI child only (#80). For a CLI that
   * signs in through an env var (ANTHROPIC_API_KEY, GH_TOKEN, ...): the
   * ambient environment is stripped of secret-looking variables, and
   * naming one here hands that one variable to that one program without
   * writing the secret itself into config.local.json. AQ_* names are
   * always refused (the approval token must never reach an agent).
   */
  passEnv?: string[];
}

/** Most passEnv names one adapter may list; a sign-in needs a handful. */
export const MAX_PASS_ENV_NAMES = 32;
const PASS_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Validate a hand-written `passEnv` list from config.local.json. Anything
 * malformed (not a list, non-text entries, names that are not plain
 * environment-variable names, AQ_* names, code-loader variables) is
 * dropped, never a startup crash and never passed through. Returns
 * undefined when nothing usable remains.
 */
export function sanitizePassEnv(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const names: string[] = [];
  for (const entry of value) {
    if (names.length >= MAX_PASS_ENV_NAMES) break;
    if (typeof entry !== 'string' || !PASS_ENV_NAME.test(entry)) continue;
    // AQ_* is Agent Quarter's own namespace (AQ_TOKEN approves outward
    // tasks); NODE_OPTIONS/LD_*/DYLD_* load code into the child. Neither
    // may be handed over, whatever the config says. Case-insensitive:
    // Windows environment names are.
    if (/^AQ_/i.test(entry) || /^(NODE_OPTIONS|LD_|DYLD_)/i.test(entry)) continue;
    if (!names.includes(entry)) names.push(entry);
  }
  return names.length ? names : undefined;
}

/** Plain name for a CLI command, for error messages non-technical users read. */
export function friendlyCliName(command: string): string {
  const base =
    command
      .split(/[\\/]/)
      .pop()
      ?.replace(/\.(cmd|bat|exe)$/i, '') ?? command;
  const names: Record<string, string> = {
    claude: 'Claude Code',
    'cursor-agent': 'Grok Build (formerly Cursor)',
    cursor: 'Grok Build (formerly Cursor)',
    agent: 'Grok Build (formerly Cursor)',
    agy: 'Antigravity',
    gemini: 'Gemini CLI',
    opencode: 'OpenCode',
    muse: 'Muse Code',
    codex: 'Codex',
    copilot: 'GitHub Copilot',
    grok: 'Grok Build (formerly Cursor)',
  };
  return names[base] ?? base;
}

/**
 * Expand a command template. Placeholders: {prompt}, {model}, {cwd}, {employee}.
 * An empty {model} drops its argument and a preceding flag (so `--model {model}`
 * disappears cleanly when the CLI should use its own default).
 */
export function buildCommand(
  template: CliTemplate,
  vars: { prompt: string; model: string; cwd: string; employee: string },
): { command: string; args: string[] } {
  const args: string[] = [];
  for (const raw of template.args) {
    if (raw === '{model}' && !vars.model) {
      if (args.length > 0 && args[args.length - 1].startsWith('-')) args.pop();
      continue;
    }
    // Single pass over the template with a function replacer: placeholder
    // values are inserted verbatim. Sequential replaceAll would corrupt an
    // approved draft containing $$, $&, $' (special in replacement strings)
    // or literal {model}/{cwd} text inside the prompt.
    args.push(
      raw.replace(/\{(prompt|model|cwd|employee)\}/g, (_match, key: string) =>
        String(vars[key as keyof typeof vars]),
      ),
    );
  }
  return { command: template.command, args };
}

/**
 * Kill a child and its whole process tree (CLIs often spawn
 * grandchildren). Resolves only once the child has actually exited
 * (SIGTERM, then SIGKILL after 3s, hard cap ~4s): callers freeing the
 * employee slot or exiting the server must not do so while an
 * execute-phase CLI that ignored SIGTERM is still acting.
 */
export function killProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return Promise.resolve();
  const pid = child.pid;
  if (process.platform === 'win32') {
    // Windows has no process groups to signal after the fact: once the
    // main program has ended its tree can no longer be found, so a
    // helper may still be running there (the timeout message says so).
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const exited = new Promise<void>((resolvePromise) => {
      child.once('close', () => resolvePromise());
      child.once('error', () => resolvePromise());
    });
    const killer = nodeSpawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    killer.on('error', () => undefined);
    return Promise.race([exited, new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 4500))]);
  }
  // POSIX: the child was spawned detached, so it leads its own process
  // group. Do NOT early-return when the main program has exited (#88):
  // a helper it started can still be alive (that is often why 'close'
  // has not fired and the timeout hit) and must be stopped too, or an
  // approved outward action can land after "was stopped" was reported.
  const groupAlive = (): boolean => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err) {
      // ESRCH: group gone. EPERM: exists but not ours to signal.
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  };
  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    }
  };
  signalGroup('SIGTERM');
  return new Promise<void>((resolvePromise) => {
    const startedAt = Date.now();
    let killSent = false;
    const poll = (): void => {
      // Done only when the whole group is gone AND the main program
      // has exited (a non-group-leader child probes as ESRCH while
      // still alive; its own exit is then the signal).
      if (!groupAlive() && (child.exitCode !== null || child.signalCode !== null)) {
        resolvePromise();
        return;
      }
      const elapsed = Date.now() - startedAt;
      if (!killSent && elapsed >= 3000) {
        killSent = true;
        signalGroup('SIGKILL');
      }
      if (elapsed >= 4500) {
        // Hard cap (~4.5s as before): SIGKILL was sent; a process in
        // uninterruptible sleep cannot be waited on forever.
        resolvePromise();
        return;
      }
      setTimeout(poll, 50);
    };
    poll();
  });
}

const SECRET_ENV_NAME =
  /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|SESSION|AUTH|PRIVATE|COOKIE|BEARER|_PAT$|_DSN$|_URI$|DATABASE_URL|REDIS_URL|AMQP_URL)/i;
// Variables that silently re-point a named service at another host
// (prompt + subscription auth go there while the UI still says the
// service's name), or hand the child a live credential agent.
const REDIRECT_ENV_NAME = /^(ANTHROPIC_BASE_URL|OPENAI_BASE_URL|OPENAI_API_BASE|GH_HOST|SSH_AUTH_SOCK)$/i;
// Case-insensitive: Windows env lookup ignores case, so a lowercase
// node_options/aq_token would otherwise slip through.
const LOADER_ENV_NAME = /^(NODE_OPTIONS|LD_|DYLD_)/i;

/**
 * Environment for agent CLI children. Inherits the user's environment (the
 * CLIs need HOME/PATH and may use their own sign-in), but never:
 * - Agent Quarter's own variables: AQ_TOKEN would let a prompt-injected
 *   agent call the local API and approve its own outward task, and
 *   AQ_CONFIG_PATH/AQ_DATA_DIR point straight at the saved keys.
 * - Secret-looking variables from the ambient environment (every
 *   provider key .env loaded, unrelated tokens): a prompt-injected
 *   employee running `env` must not harvest keys its brain never needed.
 *   A CLI that truly needs a key env var gets it explicitly: either
 *   `adapters.<kind>.passEnv` lists the variable NAMES to copy from
 *   this process's environment for that adapter's child only (#80 —
 *   the secret itself is never written to config), or
 *   `adapters.<kind>.env` sets a value outright (templateEnv below).
 *   Either way it is the user naming that one key for that one CLI.
 * - Code-loader variables (NODE_OPTIONS, LD_*, DYLD_*).
 */
export interface EnvSnapshot {
  /** Values main explicitly hands over for passEnv names (never logged). */
  passValues?: Record<string, string>;
  /** Names present in main's environment (for the stripped-sign-in note). */
  presentNames?: string[];
  /** Main's AQ_PROMPT_VIA_STDIN test switch, forwarded per task. */
  promptViaStdin?: boolean;
}

export function childEnv(
  templateEnv?: Record<string, string>,
  passEnv?: string[],
  snapshot?: EnvSnapshot,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      /^AQ_/i.test(key) ||
      SECRET_ENV_NAME.test(key) ||
      LOADER_ENV_NAME.test(key) ||
      REDIRECT_ENV_NAME.test(key)
    )
      continue;
    env[key] = value;
  }
  // #80: variables the user named for THIS adapter are copied from the
  // server environment even when they look secret (that is the point:
  // the CLI signs in with them). sanitizePassEnv re-checks here, not
  // only at config load, so no caller can hand AQ_TOKEN or a loader
  // variable to an agent by constructing a template in code.
  for (const name of sanitizePassEnv(passEnv) ?? []) {
    const value = snapshot?.passValues?.[name] ?? process.env[name];
    if (value !== undefined) env[name] = value;
  }
  for (const [key, value] of Object.entries(templateEnv ?? {})) {
    if (!/^AQ_/i.test(key) && !LOADER_ENV_NAME.test(key)) env[key] = value;
  }
  return { ...env, CI: 'true', NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb' };
}

/**
 * Sign-in variables each known CLI commonly relies on (#80). childEnv
 * strips them from the ambient environment on purpose, but then a CLI
 * that worked in the user's terminal fails here with its own "not
 * signed in" and no hint why. Names only — values are never read into
 * a message. GH_TOKEN/GITHUB_TOKEN/SSH_AUTH_SOCK are NOT on the
 * general list (#101): macOS/Linux desktops always set SSH_AUTH_SOCK
 * and no AI program signs in with it, so naming it on every failure
 * hid the real reason. They are named only when the program's own
 * error mentions git/SSH/GitHub (see strippedEnvNote).
 */
const KNOWN_SIGNIN_ENV: Record<string, string[]> = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
  'cursor-agent': ['CURSOR_API_KEY'],
  cursor: ['CURSOR_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'],
  agy: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  opencode: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL'],
  codex: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
};
const CONTEXTUAL_SIGNIN_ENV = ['GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK'];

/** Known sign-in vars present in this process but stripped for the child. */
export function strippedSigninEnvVars(
  command: string,
  templateEnv?: Record<string, string>,
  passEnv?: string[],
  errorText?: string,
  snapshot?: EnvSnapshot,
): string[] {
  const base =
    command
      .split(/[\\/]/)
      .pop()
      ?.replace(/\.(cmd|bat|exe)$/i, '') ?? command;
  // #101: git/SSH/GitHub variables only when the failure itself
  // speaks of git, SSH or GitHub — never as a blanket blame.
  const contextual = errorText && /\b(git|ssh|github|gh)\b/i.test(errorText) ? CONTEXTUAL_SIGNIN_ENV : [];
  const known = [...(KNOWN_SIGNIN_ENV[base] ?? []), ...contextual];
  const present = (name: string): boolean =>
    snapshot?.presentNames
      ? snapshot.presentNames.includes(name)
      : process.env[name] !== undefined && process.env[name] !== '';
  return [...new Set(known)].filter(
    (name) =>
      present(name) &&
      !(name in (templateEnv ?? {})) &&
      !(sanitizePassEnv(passEnv) ?? []).includes(name) &&
      (SECRET_ENV_NAME.test(name) || REDIRECT_ENV_NAME.test(name)),
  );
}

/** Honest suffix for a CLI failure when sign-in vars were stripped (#80). */
export function strippedEnvNote(
  command: string,
  templateEnv?: Record<string, string>,
  passEnv?: string[],
  errorText?: string,
  snapshot?: EnvSnapshot,
): string {
  const stripped = strippedSigninEnvVars(command, templateEnv, passEnv, errorText, snapshot);
  if (stripped.length === 0) return '';
  return (
    ` Note: ${stripped.join(', ')} ${stripped.length === 1 ? 'is' : 'are'} set on this computer, ` +
    `but Agent Quarter does not pass secret-looking variables to AI programs, so ` +
    `${friendlyCliName(command)} did not receive ${stripped.length === 1 ? 'it' : 'them'}. ` +
    `If it signs in that way, list the variable name under adapters.<runtime>.passEnv in ` +
    `config.local.json (names only, e.g. "passEnv": ["${stripped[0]}"] — that hands that ` +
    `one variable to that one program; adapters.<runtime>.env can also set a value ` +
    `outright), or sign the program in with its own login.`
  );
}

/** Every CLI child currently running, so shutdown can stop them all. */
const liveChildren = new Set<ChildProcess>();
/** Running children by office task key, for continuation cancel. */
const liveChildrenByKey = new Map<string, Set<ChildProcess>>();

/**
 * Stop the CLI run(s) for one office task key (continuation cancel:
 * the boss stopped this task's loop). Other tasks keep running.
 * Returns how many process trees were killed.
 */
export async function killCliTask(taskKey: string): Promise<number> {
  const children = [...(liveChildrenByKey.get(taskKey) ?? [])];
  await Promise.all(children.map((child) => killProcessTree(child)));
  return children.length;
}

export function liveCliChildren(): ChildProcess[] {
  return [...liveChildren];
}

export function runningCliCount(): number {
  return liveChildren.size;
}

/**
 * Stop every running agent CLI (whole process trees). Without this,
 * Ctrl+C orphaned detached children: an execute-phase CLI kept sending
 * mail/merging after the server exited, and a restart marked the task
 * needs_verification while the orphan was still acting.
 */
export async function killAllCliChildren(): Promise<number> {
  const children = [...liveChildren];
  await Promise.all(children.map((child) => killProcessTree(child)));
  return children.length;
}

/** Cap accumulated CLI output so a runaway agent cannot OOM the server. */
export const MAX_CLI_OUTPUT_CHARS = 2_000_000;
export function appendCapped(current: string, chunk: string): string {
  if (current.length >= MAX_CLI_OUTPUT_CHARS) return current;
  const next = current + chunk;
  return next.length > MAX_CLI_OUTPUT_CHARS
    ? `${next.slice(0, MAX_CLI_OUTPUT_CHARS)}\n[output truncated by Agent Quarter]`
    : next;
}

/**
 * Classify a failed CLI run from its own error text. Deliberately
 * narrow: only phrases the known subscription CLIs use for "you are
 * signed out / your key is bad" or "your allowance is used up".
 * Rate limits ("429", "overloaded", "try again later"), permission
 * errors, and model errors never classify — a task whose work product
 * merely mentions login or limits must not demote the service, so the
 * caller only feeds stderr plus a short stdout (an error line, not a
 * work product).
 */
export function classifyCliFailure(text: string): FailureKind | undefined {
  if (
    /invalid api key|authentication_error|authentication required|please run \/login|not logged in|oauth token (?:has )?expired|token has expired/i.test(
      text,
    )
  ) {
    return 'auth';
  }
  if (
    /usage limit reached|hit your (?:usage|session|weekly|monthly) limit|insufficient_quota|insufficient balance/i.test(
      text,
    )
  ) {
    return 'quota';
  }
  return undefined;
}

/**
 * Grok Build was Cursor: the unified CLI is `grok`, but installs
 * from before the rename only have `agent` / `cursor-agent`. When
 * the template command is the default `grok` and it is not on
 * PATH, fall back to a legacy name that is. A configured custom
 * command is never rewritten.
 */
export function resolveGrokCommand(
  command: string,
  pathEnv: string = process.env.PATH ?? '',
  platform: string = process.platform,
): string {
  if (command !== 'grok') return command;
  const onPath = (name: string): boolean => {
    const exts = platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
    return pathEnv
      .split(delimiter)
      .filter(Boolean)
      .some((dir) =>
        exts.some((ext) => {
          try {
            accessSync(join(dir, name + ext), constants.X_OK);
            return true;
          } catch {
            return false;
          }
        }),
      );
  };
  if (onPath('grok')) return 'grok';
  for (const legacy of ['agent', 'cursor-agent']) {
    if (onPath(legacy)) return legacy;
  }
  return 'grok';
}

export function runCli(
  template: CliTemplate,
  vars: { prompt: string; model: string; cwd: string; employee: string; taskKey?: string },
  snapshot?: EnvSnapshot,
): Promise<RunResult> {
  // Windows: npm-installed CLIs are .cmd shims and cross-spawn rejects
  // arguments containing line breaks, but prompts always contain them.
  // Deliver the prompt on stdin instead (claude/cursor/gemini print modes
  // read piped stdin; verified from --help where available) and leave a
  // single-line pointer in argv. AQ_PROMPT_VIA_STDIN=1 forces this path
  // for tests on other platforms. Windows itself is unverified.
  const promptViaStdin =
    (process.platform === 'win32' || snapshot?.promptViaStdin || process.env.AQ_PROMPT_VIA_STDIN === '1') &&
    template.args.some((a) => a.includes('{prompt}'));
  const effectiveVars = promptViaStdin
    ? { ...vars, prompt: 'Read the full task instructions from stdin and follow them exactly.' }
    : vars;
  const built = buildCommand(template, effectiveVars);
  const command = resolveGrokCommand(built.command);
  const args = built.args;
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r: RunResult) => {
      if (!settled) {
        settled = true;
        resolvePromise(r);
      }
    };
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: vars.cwd,
        shell: false,
        // stdin: piped only to deliver the prompt on Windows, then closed
        // immediately; otherwise ignored so an interactive CLI gets EOF and
        // fails fast instead of hanging until the timeout waiting for input.
        stdio: [promptViaStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: childEnv(template.env, template.passEnv, snapshot),
      });
    } catch (err) {
      finish({
        ok: false,
        output: '',
        error: `Couldn't start ${friendlyCliName(command)}: ${String(err)}`,
      });
      return;
    }
    liveChildren.add(child);
    if (vars.taskKey) {
      const set = liveChildrenByKey.get(vars.taskKey) ?? new Set<ChildProcess>();
      set.add(child);
      liveChildrenByKey.set(vars.taskKey, set);
    }
    const forget = () => {
      liveChildren.delete(child);
      if (vars.taskKey) {
        const set = liveChildrenByKey.get(vars.taskKey);
        set?.delete(child);
        if (set && set.size === 0) liveChildrenByKey.delete(vars.taskKey);
      }
    };
    child.on('close', forget);
    child.on('error', forget);
    if (promptViaStdin && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(vars.prompt);
    }
    const timeoutMs = template.timeoutMs > 0 ? template.timeoutMs : 300_000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // Wait until the process is really dead before reporting: freeing
      // the employee while a SIGTERM-ignoring execute CLI still acts
      // would let the next task (or a re-approval) overlap it.
      void killProcessTree(child).then(() => {
        finish({
          ok: false,
          spawned: true,
          output: stdout.trim(),
          error:
            `${friendlyCliName(command)} took too long (over ${Math.max(1, Math.round(timeoutMs / 60_000))} min) and was stopped` +
            // #88: on Windows a helper of an already-exited main program
            // cannot be found and killed; do not claim otherwise.
            `${process.platform === 'win32' ? ' (on Windows, helper programs it started may still be running)' : ''}. ` +
            `Try again, or give this employee a different brain in Organization.`,
          // #101: no sign-in note after a time limit — it is not a
          // sign-in failure and the note only hides the real reason.
        });
      });
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => {
      stdout = appendCapped(stdout, d.toString());
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr = appendCapped(stderr, d.toString());
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      const name = friendlyCliName(command);
      finish({
        ok: false,
        output: stdout.trim(),
        error:
          (err as NodeJS.ErrnoException).code === 'ENOENT'
            ? `${name} isn't installed on this computer yet, so this task couldn't run. Add it in the AI service tab, give this employee a different brain in Organization, or turn on Demo mode to try things out.`
            : `Couldn't start ${name}: ${err.message}`,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled || timedOut) return;
      if (code === 0 && stdout.trim()) {
        finish({ ok: true, spawned: true, output: stdout.trim(), error: null });
      } else if (code === 0) {
        // Exit 0 with no answer (or only stderr chatter) proved
        // nothing; calling it done would fake completion.
        finish({
          ok: false,
          spawned: true,
          output: '',
          error:
            `${friendlyCliName(command)} finished without giving an answer, so this task was not marked done. Try again, or give this employee a different brain.` +
            strippedEnvNote(command, template.env, template.passEnv, undefined, snapshot),
        });
      } else {
        // Auth/quota evidence only from stderr, plus stdout when it is
        // short enough to be an error line rather than work product.
        const shortStdout = stdout.trim().length <= 600 ? stdout : '';
        const failureKind = classifyCliFailure(`${stderr}\n${shortStdout}`);
        finish({
          ok: false,
          spawned: true,
          output: stdout.trim(),
          ...(failureKind ? { failureKind } : {}),
          error:
            `${friendlyCliName(command)} stopped with an error (code ${code})${stderr.trim() ? `: ${stderr.trim().slice(0, 500)}` : ''}` +
            strippedEnvNote(command, template.env, template.passEnv, stderr, snapshot),
        });
      }
    });
  });
}

/** CLI programs main will probe (version/status/models). */
export const KNOWN_CLI_PROGRAMS = new Set([
  'claude',
  'cursor-agent',
  'cursor',
  'agent',
  'agy',
  'gemini',
  'opencode',
  'muse',
  'codex',
  'copilot',
  'grok',
]);

export function cliProgramName(command: string): string {
  return (
    command
      .split(/[\\/]/)
      .pop()
      ?.replace(/\.(cmd|bat|exe)$/i, '')
      .toLowerCase() ?? ''
  );
}

/**
 * Run a CLI subcommand for service detection (version, account
 * status, model list). Never sends a prompt, so it spends no quota.
 * Bounded by a timeout and a hard kill; output capped. Callers must
 * validate the program against the known-CLI / configured-template
 * allowlist first (see probeKnownCli below).
 */
export function runCliProbe(
  commandPath: string,
  args: string[],
  timeoutMs = 8000,
  snapshot?: EnvSnapshot,
): Promise<{ ok: boolean; code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (r: { ok: boolean; code: number | null; out: string }) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    let child: ChildProcess;
    try {
      child = spawn(commandPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv(undefined, undefined, snapshot),
      });
    } catch {
      return done({ ok: false, code: null, out: '' });
    }
    liveChildren.add(child);
    child.on('close', () => liveChildren.delete(child));
    child.on('error', () => liveChildren.delete(child));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done({ ok: false, code: null, out });
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      out += chunk.toString();
      if (out.length > 65536) child.kill('SIGKILL');
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', () => {
      clearTimeout(timer);
      done({ ok: false, code: null, out });
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      done({ ok: code === 0, code, out });
    });
  });
}

/**
 * Probe a known subscription CLI (or a command the owner configured in
 * an adapter template) for version/account/models. This is not a
 * general command runner: unknown programs, oversized argument lists,
 * and NUL bytes are refused plainly, and the timeout is bounded.
 */
export function probeKnownCli(
  command: string,
  args: string[],
  timeoutMs = 8000,
  configuredCommands: Iterable<string> = [],
): Promise<{ ok: boolean; code: number | null; out: string }> {
  const known = KNOWN_CLI_PROGRAMS.has(cliProgramName(command ?? ''));
  const configured = [...configuredCommands].includes(command);
  if (
    typeof command !== 'string' ||
    !command ||
    command.includes('\0') ||
    (!known && !configured) ||
    !Array.isArray(args) ||
    args.length > 16 ||
    args.some((a) => typeof a !== 'string' || a.length > 500 || a.includes('\0'))
  ) {
    return Promise.resolve({ ok: false, code: null, out: '' });
  }
  const bounded = Math.min(Math.max(timeoutMs || 8000, 100), 30_000);
  return runCliProbe(resolveGrokCommand(command), args, bounded);
}
