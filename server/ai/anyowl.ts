import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, join, relative, sep } from 'node:path';
import type { AdapterKind } from '../../shared/types.js';
import {
  ANYOWL_AI,
  NEEDS_EVERY_COMMAND,
  isAnyOwlConversation,
  notAvailable,
  type AnyOwlRights,
  type AnyOwlState,
  type AnyOwlStatus,
  type CommandsWay,
} from '../../shared/anyowl.js';
import type { SessionOutcome } from '../../shared/session.js';
import { childEnv, type FailureKind, type RunResult } from '../cliProbe.js';
import type { AppConfig } from '../config.js';
import type { AiConnection, RunInput } from './types.js';

/**
 * AnyOwl: the program on this computer that lets an app use the AI
 * its person already has (https://github.com/limulidae/AnyOwl).
 *
 * It is the person's own program, not a part of Agent Quarter. They
 * allow the office once, on AnyOwl's page: which folders, whether
 * commands may run, how much a day. AnyOwl holds every question to
 * that, whatever the office asks. The office talks to it as any
 * program can: plain HTTP on 127.0.0.1 and one token.
 *
 * Three promises are kept here:
 * - A draft may read the employee's folder and nothing more: it never
 *   asks for the right to write, to run a command or to use the web,
 *   and it never goes into the employee's own conversation.
 * - Confidential work goes to the AI it is meant for, or to none.
 * - No question is ever asked twice. When the line breaks, the same
 *   question is looked up again; if AnyOwl does not know it any more,
 *   the run has failed, and dispatch decides what that means.
 */

export const ANYOWL_URL = 'https://github.com/limulidae/AnyOwl';
const INSTALL_URL = `${ANYOWL_URL}/blob/main/INSTALL.md`;
const APP = 'Agent Quarter';
const ABOUT = 'Your AI employees do their tasks on this computer.';
/** Questions a day the office asks for; the person may allow fewer. */
const DAILY = 1000;
const MINUTES_MOST = 240;

/** Said to an AI that writes a draft without seeing the folder. */
const BLIND =
  '\n\n[No files] You see no files for this draft. If it needs something from one, say what is missing instead of guessing.';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What AnyOwl says when something is refused or fails. */
class Refused extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly fix = '',
    readonly said = '',
  ) {
    super(message);
  }
}

interface OwlEvent {
  type: string;
  id?: string;
  n?: number;
  ai?: string;
  name?: string;
  model?: string;
  modelName?: string;
  text?: string;
  what?: string;
  code?: string;
  message?: string;
  fix?: string;
  said?: string;
  conversation?: string;
}

interface OwlSays {
  ready: boolean;
  paused: boolean;
  left: number;
  rights: AnyOwlRights;
  ai: {
    id: string;
    name: string;
    ready: boolean;
    can?: { commands?: CommandsWay[] | null; connected?: boolean; web?: boolean };
  }[];
}

interface Going {
  id: string;
  /** The question is on its way to AnyOwl. */
  asked: boolean;
  cancelled: boolean;
  waiting: string | null;
}

export interface AnyOwlDeps {
  /** AnyOwl's own folder. */
  home?: () => string;
  /** The program, where it is installed. */
  find?: () => string | null;
  /** Starts the program and resolves when it said that it runs. */
  start?: (exe: string) => Promise<void>;
  /** Shows the program's page in the browser of this computer. */
  show?: (exe: string) => Promise<void>;
}

const defaultHome = () => process.env.ANYOWL_HOME || join(homedir(), '.anyowl');

/** Where AnyOwl's installers put it, after the PATH. */
function defaultFind(): string | null {
  const windows = process.platform === 'win32';
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const folders = [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
    ...(windows
      ? [join(local, 'Programs', 'anyowl'), join(local, 'Microsoft', 'WindowsApps')]
      : [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']),
  ];
  for (const folder of folders) {
    const exe = join(folder, windows ? 'anyowl.exe' : 'anyowl');
    if (existsSync(exe)) return exe;
  }
  return null;
}

function order(exe: string, what: 'start' | 'open'): Promise<void> {
  return new Promise((done, failed) => {
    // It gets none of the office's own secrets (childEnv).
    const child = spawn(exe, [what], { env: childEnv(), stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => failed(new Error('it did not answer')), 30_000);
    child.once('error', (err) => {
      clearTimeout(timer);
      failed(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) done();
      else failed(new Error(`it ended with code ${code}`));
    });
  });
}

/** Is `path` this folder or inside it? Both real paths. */
function inside(path: string, folder: string): boolean {
  const way = relative(folder, path);
  return way === '' || (way !== '..' && !way.startsWith(`..${sep}`) && !/^([A-Za-z]:|[\\/])/.test(way));
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Where most programs of Windows and Mac keep their sign-ins; AnyOwl opens none of it. */
function closed(path: string): boolean {
  const place =
    process.platform === 'win32'
      ? (process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'))
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support')
        : null;
  return place !== null && inside(real(path), real(place));
}

/** How commands may run with one AI: its own right counts before the one for all. */
const wayFor = (rights: AnyOwlRights, ai: string): CommandsWay => rights.commandsFor?.[ai] ?? rights.commands;

export class AnyOwl implements AiConnection {
  private config: AppConfig | null = null;
  private uses: () => AdapterKind[] = () => [];
  private readonly home: () => string;
  private readonly find: () => string | null;
  private readonly startProgram: (exe: string) => Promise<void>;
  private readonly showPage: (exe: string) => Promise<void>;
  private port: number | null = null;
  private starting: Promise<boolean> | null = null;
  private startTrouble: string | null = null;
  private asked: { check: string; opened: boolean; id: string } | null = null;
  private refused = false;
  private going = new Map<string, Going>();
  private closed = false;

  constructor(deps: AnyOwlDeps = {}) {
    this.home = deps.home ?? defaultHome;
    this.find = deps.find ?? defaultFind;
    this.startProgram = deps.start ?? ((exe) => order(exe, 'start'));
    this.showPage = deps.show ?? ((exe) => order(exe, 'open'));
  }

  bind(config: AppConfig): void {
    this.config = config;
  }

  /** Tells which AIs the office works with, so that it asks for no more than they need. */
  bindUses(uses: () => AdapterKind[]): void {
    this.uses = uses;
  }

  /** Those the office uses that can work in a folder only with every command allowed. */
  private needEveryCommand(): string[] {
    const used = this.uses().map((adapter) => ANYOWL_AI[adapter]);
    return NEEDS_EVERY_COMMAND.filter((id) => used.includes(id));
  }

  // ---- The token --------------------------------------------------

  private tokenFile(): string {
    return join(this.config?.dataDir ?? join(process.cwd(), 'data'), 'anyowl-token');
  }

  private token(): string | null {
    try {
      return readFileSync(this.tokenFile(), 'utf8').trim() || null;
    } catch {
      return null;
    }
  }

  private keepToken(token: string | null): void {
    const file = this.tokenFile();
    if (!token) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    try {
      chmodSync(file, 0o600);
    } catch {
      /* Windows: POSIX modes unsupported */
    }
  }

  // ---- The line ---------------------------------------------------

  /** node:http and not fetch: no proxy can take the token, and an answer may take hours. */
  private open(
    port: number,
    method: string,
    path: string,
    opts: { body?: unknown; token?: string | null; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<IncomingMessage> {
    return new Promise((done, failed) => {
      const body = opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body));
      const req = request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          agent: false,
          signal: opts.signal,
          headers: {
            ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
            ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
          },
        },
        done,
      );
      if (opts.timeoutMs) {
        req.setTimeout(opts.timeoutMs, () => req.destroy(new Error('no answer in time')));
      }
      req.once('error', failed);
      req.end(body);
    });
  }

  private async json(
    port: number,
    method: string,
    path: string,
    opts: { body?: unknown; token?: string | null; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const res = await this.open(port, method, path, { timeoutMs: 10_000, ...opts });
    let text = '';
    for await (const part of res.setEncoding('utf8')) text += part as string;
    let value: Record<string, unknown> = {};
    try {
      value = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      /* The status below says enough. */
    }
    if ((res.statusCode ?? 500) >= 400) throw refusal(value);
    return value;
  }

  /** The person's own AnyOwl, which proves that it is before it gets a token. */
  private async locate(): Promise<number | null> {
    try {
      const { port, secret } = JSON.parse(readFileSync(join(this.home(), 'daemon.json'), 'utf8')) as {
        port?: unknown;
        secret?: unknown;
      };
      if (typeof port !== 'number' || typeof secret !== 'string' || !secret) return null;
      const prove = randomUUID();
      const said = await this.json(port, 'GET', `/v1?prove=${prove}`, { timeoutMs: 2000 });
      if (said.proof !== createHmac('sha256', secret).update(prove).digest('hex')) return null;
      return port;
    } catch {
      return null;
    }
  }

  /** The port of a running AnyOwl; one that is installed but not running is started. */
  private async reach(): Promise<number | null> {
    this.port = await this.locate();
    if (this.port !== null || this.closed) return this.port;
    this.starting ??= this.wake().finally(() => {
      this.starting = null;
    });
    await this.starting;
    return this.port;
  }

  private async wake(): Promise<boolean> {
    const exe = this.find();
    this.startTrouble = null;
    if (!exe) return false;
    try {
      await this.startProgram(exe);
    } catch (err) {
      this.startTrouble = err instanceof Error ? err.message : String(err);
      return false;
    }
    for (let i = 0; i < 50; i++) {
      this.port = await this.locate();
      if (this.port !== null) return true;
      await wait(100);
    }
    this.startTrouble = 'it did not answer';
    return false;
  }

  // ---- Being allowed ----------------------------------------------

  /** The folders the office works in: the built-in one and those the owner listed. */
  private folders(): string[] {
    const out: string[] = [];
    for (const folder of this.config?.workspaces ?? []) {
      try {
        mkdirSync(folder, { recursive: true });
      } catch {
        /* A listed folder on a disk that is not there. */
      }
      if (!existsSync(folder)) continue;
      const at = real(folder);
      // One folder that AnyOwl never opens would spoil the whole yes.
      if (closed(at)) continue;
      // One inside another needs no right of its own.
      if (!out.some((o) => inside(at, o))) out.push(at);
    }
    return out.filter((f, i) => !out.some((o, j) => j !== i && inside(f, o)));
  }

  private missing(rights: AnyOwlRights): string[] {
    return this.folders().filter(
      (folder) => !(rights.folders ?? []).some((f) => f.write && inside(folder, real(f.path))),
    );
  }

  /**
   * Asks the person on AnyOwl's page. Comes back at once with the code
   * to show; the answer is waited for behind it.
   */
  async connect(): Promise<AnyOwlStatus> {
    const ran = (await this.locate()) !== null;
    const port = await this.reach();
    if (port === null) return this.status();
    if (this.asked) return this.status();
    if (!ran && this.token()) {
      // It only had to be started: what was allowed before still holds.
      const now = await this.status();
      if (now.state !== 'unlinked') return now;
    }
    this.refused = false;
    const token = this.token();
    const every = this.needEveryCommand();
    const body = {
      app: APP,
      about: ABOUT,
      needs: {
        folders: this.folders().map((path) => ({ path, write: true })),
        // Each command waits for the person, and an AI that cannot ask
        // stays inside the folder. They can choose more, or less, on
        // the page where they allow it.
        commands: 'ask_or_box',
        // Some can do neither. Only they, and only if somebody here uses
        // them, are asked for in the open, so that the others go on asking.
        ...(every.length ? { commandsFor: Object.fromEntries(every.map((id) => [id, 'yes'])) } : {}),
        web: true,
        daily: DAILY,
      },
    };
    let said: Record<string, unknown>;
    try {
      said = await this.json(port, 'POST', '/v1/connect', { body, token });
    } catch (err) {
      if (!(err instanceof Refused) || err.code !== 'not_linked') throw err;
      this.keepToken(null);
      said = await this.json(port, 'POST', '/v1/connect', { body });
    }
    this.asked = { id: String(said.id), check: String(said.check), opened: said.opened === true };
    void this.follow(port, this.asked.id);
    return this.status();
  }

  private async follow(port: number, id: string): Promise<void> {
    try {
      while (!this.closed && this.asked?.id === id) {
        const said = await this.json(port, 'GET', `/v1/connect/${id}?wait=25`, { timeoutMs: 40_000 });
        if (said.status === 'waiting') continue;
        // Asked for more with a token, the token stays the same.
        if (said.status === 'yes' && typeof said.token === 'string') this.keepToken(said.token);
        this.refused = said.status === 'no';
        break;
      }
    } catch {
      /* Gone: AnyOwl was stopped, or nobody answered in time. The button is there again. */
    } finally {
      if (this.asked?.id === id) this.asked = null;
    }
  }

  /** Opens AnyOwl's own page, where the person allows, resumes and signs in. */
  async openPage(): Promise<void> {
    const exe = this.find();
    if (!exe) throw new Error(this.absent());
    await this.showPage(exe);
  }

  /** Gives the connection up on both sides. */
  async disconnect(): Promise<AnyOwlStatus> {
    const token = this.token();
    const port = await this.locate();
    if (token && port !== null) {
      await this.json(port, 'DELETE', '/v1/connection', { token }).catch(() => undefined);
    }
    this.keepToken(null);
    this.asked = null;
    return this.status();
  }

  /** How things stand, asked afresh. Starts nothing. */
  async status(): Promise<AnyOwlStatus> {
    // Taken at the very end: the person may answer while this looks.
    const base = () => ({
      url: ANYOWL_URL,
      installUrl: INSTALL_URL,
      asked: this.asked ? { check: this.asked.check, opened: this.asked.opened } : null,
      refused: this.refused,
      running: this.going.size,
      waiting: [...this.going.values()].filter((g) => g.waiting !== null).length,
      ai: [] as AnyOwlStatus['ai'],
      missingFolders: [] as string[],
      missingCommands: [] as string[],
      commands: null as AnyOwlStatus['commands'],
      left: null as number | null,
      trouble: null as string | null,
    });
    const at = (state: AnyOwlState, more: Partial<AnyOwlStatus> = {}): AnyOwlStatus => ({
      ...base(),
      ...more,
      state,
    });
    const port = await this.locate();
    this.port = port;
    if (port === null) {
      return this.find() ? at('stopped', { trouble: this.startTrouble }) : at('missing');
    }
    const token = this.token();
    if (!token) return at(this.asked ? 'asking' : 'unlinked');
    try {
      const said = (await this.json(port, 'GET', '/v1/status', { token })) as unknown as OwlSays;
      const about = {
        ai: said.ai.map(({ id, name, ready }) => ({ id, name, ready })),
        missingFolders: this.missing(said.rights),
        // One that is not on this computer is not in its list, and it
        // could not be allowed anything yet.
        missingCommands: said.ai
          .filter(({ id }) => this.needEveryCommand().includes(id) && wayFor(said.rights, id) !== 'yes')
          .map(({ name }) => name),
        commands: said.rights.commands,
        left: said.left,
      };
      if (this.asked) return at('asking', about);
      if (said.paused) return at('paused', about);
      return at(said.ready ? 'ready' : 'no-ai', about);
    } catch (err) {
      if (err instanceof Refused && err.code === 'not_linked') {
        this.keepToken(null);
        return at(this.asked ? 'asking' : 'unlinked');
      }
      return at('stopped', { trouble: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * At the start of the office: wakes AnyOwl if this office is already
   * connected, and ends what an office that crashed left running.
   */
  async start(): Promise<void> {
    if (!this.token()) return;
    const port = await this.reach();
    if (port === null) return;
    await this.json(port, 'POST', '/v1/stop', { token: this.token(), timeoutMs: 30_000 }).catch(
      () => undefined,
    );
  }

  // ---- Work -------------------------------------------------------

  async run(input: RunInput): Promise<RunResult> {
    const no = (error: string, more: Partial<RunResult> = {}): RunResult => ({
      ok: false,
      output: '',
      error,
      spawned: false,
      ...more,
    });
    const ai = ANYOWL_AI[input.adapter];
    if (!ai) return no(notAvailable(input.adapter, 'This AI'));
    // From here on it can be stopped, also while AnyOwl is only starting.
    const going: Going = { id: `aq-${randomUUID()}`, asked: false, cancelled: false, waiting: null };
    this.going.set(input.taskId, going);
    try {
      return await this.work(input, ai, going, no);
    } finally {
      if (going.waiting !== null) input.onWaiting?.(null);
      if (this.going.get(input.taskId) === going) this.going.delete(input.taskId);
    }
  }

  private async work(
    input: RunInput,
    ai: string,
    going: Going,
    no: (error: string, more?: Partial<RunResult>) => RunResult,
  ): Promise<RunResult> {
    const port = await this.reach();
    if (port === null) return no(this.absent());
    const token = this.token();
    if (!token) {
      return no(
        'Agent Quarter is not connected to AnyOwl yet, so this task could not run. ' +
          'Open the AI service tab, press Connect to AnyOwl, and allow it there.',
      );
    }
    if (closed(input.cwd)) {
      return no(
        `This employee's files are in ${input.cwd}, a place that AnyOwl never opens to an app. ` +
          'Close the programs that use the folder and start Agent Quarter again, so that it can move it, ' +
          'or give the employee another folder in the Organization settings.',
      );
    }
    const draft = input.phase === 'draft';
    const keeps = !draft && input.sessionEligible === true;
    const timeoutMs =
      input.timeoutMs && input.timeoutMs > 0
        ? input.timeoutMs
        : (this.config?.adapters[input.adapter]?.timeoutMs ?? 300_000);
    let now: OwlSays;
    try {
      now = (await this.json(port, 'GET', '/v1/status', { token })) as unknown as OwlSays;
    } catch (err) {
      return no(this.words(err));
    }
    const { rights } = now;
    const here = now.ai.find((a) => a.id === ai);
    const way = wayFor(rights, ai);
    const can = here?.can?.commands ?? [];
    // Nothing keeps this one inside a folder, so it gets one only where
    // the person allowed it every command. A draft it writes blind.
    const loose = NEEDS_EVERY_COMMAND.includes(ai);
    if (loose && !draft && here && way !== 'yes') {
      return no(
        `${here.name} can work in a folder only if it may run every command without asking you, and you have not allowed that. ` +
          'Open the AI service tab and press Ask in AnyOwl, or choose another AI for this employee.',
        // Every task would go to another AI than the one chosen: the person decides.
        { stopped: true },
      );
    }
    // One that can neither ask nor stay in a sandbox (GitHub Copilot)
    // still works on the files, with no commands at all.
    const commands =
      way === 'no' || (way !== 'yes' && can.includes('no') && !can.includes('ask') && !can.includes('box'))
        ? false
        : true;
    // The person's own mail and other tools that they connected to this
    // AI. AnyOwl asks them before each use.
    const connected = !draft && commands && way !== 'box' && here?.can?.connected === true;
    const wants = draft && !input.emptyFolder;
    // The office's own keys are not for any draft.
    const reads = wants && !loose && !this.holdsOffice(input.cwd);
    const question: Record<string, unknown> = {
      text: wants && !reads ? input.prompt + BLIND : input.prompt,
      ai,
      ...(input.model.trim() ? { model: input.model.trim() } : {}),
      title: `${input.employeeName}: ${draft ? 'draft' : input.confidential ? 'confidential task' : 'task'}`,
      private: input.confidential === true,
      minutes: Math.min(MINUTES_MOST, Math.max(1, Math.ceil(timeoutMs / 60_000))),
      ...(input.confidential ? { only: true } : {}),
      ...(draft
        ? reads
          ? { folder: input.cwd }
          : {}
        : {
            folder: input.cwd,
            write: true,
            commands,
            ...(connected ? { connected: true } : {}),
            // Not every AI can search the web, and none is asked for what it cannot do.
            web: rights.web === true && (!here?.can || here.can.web === true),
          }),
    };
    const note = (what: string | null) => {
      if (going.waiting === what) return;
      going.waiting = what;
      input.onWaiting?.(what);
    };
    let started = false;
    const attempt = async (after: string | null): Promise<OwlEvent> => {
      const body = {
        ...question,
        ...(keeps ? (after ? { after } : { remember: true }) : {}),
        id: going.id,
      };
      if (going.cancelled) throw new Refused('stopped', 'It was stopped before it began.');
      // From here on something may run, and only AnyOwl's own word says otherwise.
      going.asked = true;
      for await (const event of this.events(port, token, body)) {
        if (event.type !== 'error') started = true;
        if (event.type === 'waiting') {
          note(input.confidential ? '' : (event.what ?? ''));
        } else note(null);
        if (event.type === 'done') return event;
        if (event.type === 'error') throw refusal(event as unknown as Record<string, unknown>);
      }
      throw new Refused('broken_off', 'The answer broke off.');
    };
    try {
      let end: OwlEvent;
      try {
        const before = input.sessionAgentId ?? '';
        end = await attempt(isAnyOwlConversation(before) ? before : null);
      } catch (err) {
        if (question.connected && err instanceof Refused && err.code === 'cannot' && !going.cancelled) {
          // The person chose another AI for this office, and that one has
          // no such tools. It can still do the rest. Nothing ran yet.
          delete question.connected;
          going.asked = false;
          going.id = `aq-${randomUUID()}`;
          end = await attempt(null);
        } else if (reads && err instanceof Refused && err.code === 'cannot' && !going.cancelled) {
          // This AI cannot be held to reading here (Codex on Windows), so
          // it writes the draft from the words alone. Nothing ran yet.
          delete question.folder;
          question.text = input.prompt + BLIND;
          going.asked = false;
          going.id = `aq-${randomUUID()}`;
          end = await attempt(null);
        } else {
          // The conversation is gone (60 days, forgotten by the person,
          // or cleaned up by the AI's own program): the employee begins
          // a new one. Nothing ran yet.
          if (!keeps || !input.sessionAgentId || !(err instanceof Refused) || err.code !== 'not_found')
            throw err;
          if (going.cancelled) throw err;
          going.asked = false;
          going.id = `aq-${randomUUID()}`;
          started = false;
          end = await attempt(null);
        }
      }
      const output = (end.text ?? '').trim();
      const session: SessionOutcome | undefined = keeps
        ? end.conversation
          ? { status: 'active', sessionId: end.conversation, established: true }
          : { status: 'none' }
        : undefined;
      if (going.cancelled) return no('Stopped by the boss before it finished.', { output, spawned: true });
      if (!output) {
        return no(
          `${end.name ?? 'The AI'} finished without giving an answer, so this task was not marked done. ` +
            'Try again, or give this employee a different brain.',
          { spawned: true, ...(session ? { session } : {}) },
        );
      }
      return {
        ok: true,
        output,
        error: null,
        spawned: true,
        ...(session ? { session } : {}),
        ranAs: [end.name, end.modelName ?? end.model].filter(Boolean).join(' · '),
      };
    } catch (err) {
      const code = err instanceof Refused ? err.code : '';
      const spawned = started || (going.asked && !NOTHING_RAN.has(code));
      if (going.cancelled) return no('Stopped by the boss before it finished.', { spawned });
      const kind = FAILURES[code];
      return no(this.words(err), {
        spawned,
        ...(kind ? { failureKind: kind } : {}),
        // The person stopped it on AnyOwl's page: no other AI goes on with it.
        ...(code === 'stopped' ? { stopped: true } : {}),
      });
    }
  }

  /** Are the office's own settings, key or data in this folder? */
  private holdsOffice(folder: string): boolean {
    const at = real(folder);
    return [this.config?.configPath, this.config?.dataDir]
      .filter((path): path is string => Boolean(path))
      .some((path) => inside(real(path), at));
  }

  /** Everything that happens to one question, across a broken line. */
  private async *events(
    port: number,
    token: string,
    body: Record<string, unknown>,
  ): AsyncGenerator<OwlEvent> {
    const id = String(body.id);
    let seen = 0;
    for (let tries = 0; ;) {
      try {
        const res =
          tries === 0
            ? await this.open(port, 'POST', '/v1/ask', { body: { ...body, stream: true }, token })
            : // Looked up, never asked again: what it was told to do may be done already.
              await this.open(port, 'GET', `/v1/ask/${id}?stream=1&seen=${seen}`, { token });
        if ((res.statusCode ?? 500) >= 400) {
          let text = '';
          for await (const part of res.setEncoding('utf8')) text += part as string;
          let value: Record<string, unknown> = {};
          try {
            value = JSON.parse(text) as Record<string, unknown>;
          } catch {
            /* refusal() has words for this too. */
          }
          throw refusal(value);
        }
        let rest = '';
        for await (const part of res.setEncoding('utf8')) {
          const lines = (rest + (part as string)).split('\n');
          rest = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const event = JSON.parse(line) as OwlEvent;
            if (typeof event.n === 'number') seen = event.n;
            yield event;
            if (event.type === 'done' || event.type === 'error') return;
          }
        }
      } catch (err) {
        if (err instanceof Refused) {
          // It does not know the question any more: it was started anew.
          if (tries > 0 && err.code === 'not_found') {
            throw new Refused('broken_off', 'AnyOwl stopped while it worked on this.', 'Try again.');
          }
          throw err;
        }
      }
      if (++tries > 5) {
        throw new Refused('not_running', 'AnyOwl does not answer any more.', 'Start AnyOwl, then try again.');
      }
      await wait(200 * 2 ** tries);
      port = (await this.locate()) ?? port;
    }
  }

  /** What the person reads: AnyOwl's own words, which say what to do next. */
  private words(err: unknown): string {
    if (!(err instanceof Refused)) {
      return `AnyOwl did not answer: ${err instanceof Error ? err.message : String(err)}.`;
    }
    if (err.code === 'not_linked') {
      this.keepToken(null);
      return (
        'Agent Quarter is no longer connected to AnyOwl. ' +
        'Open the AI service tab, press Connect to AnyOwl, and allow it there.'
      );
    }
    return [err.message, err.fix, err.said ? `(${err.said})` : ''].filter(Boolean).join(' ');
  }

  /** The Test button: asks AnyOwl whether this AI could work now. Asks the AI nothing. */
  async test(adapter: AdapterKind, name: string): Promise<{ ok: boolean; message: string }> {
    const now = await this.status();
    const no = (message: string) => ({ ok: false, message });
    switch (now.state) {
      case 'missing':
      case 'stopped':
        return no(this.absent());
      case 'paused':
        return no('AnyOwl is paused, so your employees start no new work. Press Resume on the AnyOwl page.');
      case 'unlinked':
      case 'asking':
        return no(
          'Agent Quarter is not connected to AnyOwl yet, so your employees cannot work. Press Connect to AnyOwl on this page.',
        );
    }
    if (now.missingCommands.length && NEEDS_EVERY_COMMAND.includes(ANYOWL_AI[adapter] ?? '')) {
      const at = now.ai.find((a) => a.id === ANYOWL_AI[adapter]);
      if (at && now.missingCommands.includes(at.name)) {
        return no(
          `${name} may not run commands without asking yet, and it can work in a folder only with that. Press Ask in AnyOwl on this page.`,
        );
      }
    }
    return now.ai.some((a) => a.id === ANYOWL_AI[adapter] && a.ready)
      ? { ok: true, message: `${name} is ready in AnyOwl. This test used none of your plan.` }
      : no(
          adapter === 'copilot' && process.platform === 'darwin' && process.arch === 'x64'
            ? 'GitHub Copilot is not ready in AnyOwl. GitHub\u2019s own program does not start on Macs with an Intel processor; if this is one, use another AI.'
            : `${name} is not ready in AnyOwl. Open AnyOwl to see what is missing.`,
        );
  }

  private absent(): string {
    if (this.find()) {
      return (
        (this.startTrouble
          ? `AnyOwl is installed but could not be started: ${this.startTrouble}. `
          : 'AnyOwl is installed but does not run. ') + 'Open AnyOwl on this computer, then try again.'
      );
    }
    return (
      'AnyOwl is not on this computer, and it is what runs your signed-in AI. ' +
      `Install it from ${ANYOWL_URL}, connect it in the AI service tab, then try again.`
    );
  }

  /** Resolves when nothing of the run is left: AnyOwl answers a stop only then. */
  async cancel(taskId: string): Promise<number> {
    const going = this.going.get(taskId);
    const token = this.token();
    if (!going || !token) return 0;
    going.cancelled = true;
    // Not asked yet: run() sees the mark before it asks.
    if (!going.asked) return 1;
    for (let tries = 0; ; tries++) {
      try {
        const port = await this.locate();
        if (port === null) throw new Error('AnyOwl does not answer.');
        // It also remembers a stop that comes before its question.
        await this.json(port, 'DELETE', `/v1/ask/${going.id}`, { token, timeoutMs: 30_000 });
        return 1;
      } catch (err) {
        // Over by itself, or AnyOwl is gone and its work with it.
        if (this.going.get(taskId) !== going) return 0;
        if (tries >= 5) throw err;
        await wait(200 * 2 ** tries);
      }
    }
  }

  async cancelAll(): Promise<number> {
    const tasks = [...this.going.keys()];
    const stopped = await Promise.all(tasks.map((id) => this.cancel(id).catch(() => 0)));
    return stopped.reduce((a, b) => a + b, 0);
  }

  async deleteAgent(id: string): Promise<boolean> {
    const token = this.token();
    const port = token ? await this.locate() : null;
    if (!token || port === null) return false;
    try {
      await this.json(port, 'DELETE', `/v1/conversations/${encodeURIComponent(id)}`, { token });
      return true;
    } catch {
      return false;
    }
  }

  /** AnyOwl is the person's program and goes on running; only the office's work ends. */
  async shutdown(): Promise<void> {
    this.closed = true;
    await this.cancelAll();
  }
}

/** Only these prove that the AI itself can do no more work for now. */
const FAILURES: Record<string, FailureKind> = { not_signed_in: 'auth', limit_used_up: 'quota' };

/** With these, AnyOwl refused before it asked the AI anything. */
const NOTHING_RAN = new Set([
  'ai_too_new',
  'ai_too_old',
  'bad_request',
  'busy',
  'cannot',
  'daily_limit',
  'no_ai',
  'not_allowed',
  'not_found',
  'not_linked',
  'paused',
  'share_unknown',
  'share_used_up',
  'too_long',
]);

function refusal(value: Record<string, unknown>): Refused {
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  return new Refused(
    text(value.code) || 'ai_failed',
    text(value.message) || 'AnyOwl could not answer.',
    text(value.fix),
    text(value.said),
  );
}
