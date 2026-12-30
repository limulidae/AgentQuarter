import type { IncomingHttpHeaders } from 'node:http';
import type { FastifyInstance } from 'fastify';
import {
  CLOSE,
  OFFICE_PATH,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  REQUEST_NEEDS,
  SNAPSHOT_PATH,
  SPEC_PATH,
  type Ability,
  type Discovery,
  type ErrorCode,
  type Importance,
  type Office,
  type RequestName,
  type Requests,
  type ServerMessage,
  type Snapshot,
} from '../../protocol/v1.js';
import { MAX_SAVED_PRESETS } from '../../protocol/look.js';
import type { Notifications } from '../notifications.js';
import type { AppConfig } from '../config.js';
import { BudgetCapError } from '../budget.js';
import { cancelTask, createTask } from '../dispatch.js';
import type { Store } from '../store.js';
import { parseBody, type BodySpec } from '../validate.js';
import { isActiveTask, type OfficeState, type Task } from '../../shared/types.js';
import { abilitiesOf, type OfficeKeys } from './keys.js';
import { changeLook, deleteDesign, saveDesign } from './look.js';
import {
  buildEmployeeDetails,
  buildNotices,
  buildOffice,
  buildTaskCard,
  isSecretTask,
  type CompanyFacts,
} from './snapshot.js';

/**
 * The office protocol (protocol/SPEC.md): the one door for everything
 * that shows the company, the 3D office included.
 *
 * Who may come in:
 * - The office that this server serves itself, from its own address,
 *   with the owner's (or a paired device's) sign-in. It may do what
 *   the owner does in an office: give work directly and change the look.
 * - Any other office, from any page or program, with a key that the
 *   owner made for it (keys.ts). It sees who is busy; reading texts and
 *   giving work are extra. Its work is a draft until the owner approves.
 *
 * A page from another address is judged by its key alone. Cookies do
 * not count there: "localhost:5500" is the same site as this server to
 * a browser, so it would send the owner's cookie along.
 *
 * Nobody can approve anything here, change an employee, or see a key.
 */

/** What the connection's own sign-in is, found by index.ts. */
export interface OwnSignIn {
  kind: 'master' | 'device';
  /** Ends the connection when it stops being true (revoked device). */
  stillValid: () => boolean;
}

export interface OfficeProtocolDeps {
  store: Store;
  config: AppConfig;
  keys: OfficeKeys;
  notifications: Notifications;
  version: string;
  facts: () => CompanyFacts;
  /** The state as an office may see it, with the model warnings. */
  state: () => OfficeState;
  /** True for a request from this server's own pages, or without an Origin. */
  isOwnOrigin: (headers: IncomingHttpHeaders) => boolean;
  isHostAllowed: (host: string | undefined) => boolean;
  /** The sign-in this request carries; `token` is a key typed or sent. */
  ownSignIn: (headers: IncomingHttpHeaders, token?: string) => OwnSignIn | null;
  spec: () => string | null;
}

interface Caller {
  can: Ability[];
  /** Set for an office with a key. */
  office: { id: string; name: string } | null;
  device: boolean;
  stillValid: () => boolean;
}

interface Socket {
  send: (data: string) => void;
  readyState: number;
  bufferedAmount: number;
  ping: () => void;
  terminate: () => void;
  close: (code?: number, reason?: string) => void;
  on: (event: string, listener: (data: Buffer) => void) => void;
}

interface Connection {
  socket: Socket;
  caller: Caller | null;
  /** The address it came in through; the owner can take one away. */
  host: string | undefined;
  alive: boolean;
  lastOffice: string;
  /** Requests left; refilled once a second. */
  budget: number;
}

class Refused extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const LIMITS = {
  /** Largest message a client may send. */
  messageBytes: 128 * 1024,
  helloMs: 10_000,
  requestsPerSecond: 20,
  /** Connections that have not said hello. */
  strangers: 16,
  ownConnections: 32,
  connectionsPerKey: 4,
  /** Unfinished tasks one keyed office may have at a time. */
  openTasksPerKey: 10,
  /** Tasks one keyed office may give in an hour. */
  tasksPerHourPerKey: 30,
  bufferedBytes: 4 * 1024 * 1024,
} as const;

const OWN_CAN: Ability[] = ['see', 'read', 'assign', 'direct', 'look'];
const MANAGE_PATH = '/manage';

const SPECS: Record<Exclude<RequestName, 'look.set'>, { spec: BodySpec; required?: string[] }> = {
  'employee.get': {
    spec: { employeeId: { kind: 'string', max: 100, nonEmpty: true } },
    required: ['employeeId'],
  },
  'task.assign': {
    spec: {
      employeeId: { kind: 'string', max: 100, nonEmpty: true },
      text: { kind: 'string', max: 20_000, nonEmpty: true },
      title: { kind: 'string', max: 500, nonEmpty: true },
      confidential: { kind: 'boolean' },
      ref: { kind: 'string', max: 100, nonEmpty: true },
      outward: { kind: 'boolean' },
      brainId: { kind: 'nullableString', max: 100 },
      thenEmployeeIds: { kind: 'idList' },
      importance: { kind: 'enum', values: ['routine', 'important', 'critical'] },
      maxRounds: { kind: 'maxRounds' },
      overLimitOnce: { kind: 'boolean' },
    },
    required: ['employeeId', 'text'],
  },
  'task.get': { spec: { taskId: { kind: 'string', max: 100, nonEmpty: true } }, required: ['taskId'] },
  'task.find': {
    spec: {
      text: { kind: 'string', max: 200 },
      employeeId: { kind: 'string', max: 100 },
    },
  },
  'task.cancel': { spec: { taskId: { kind: 'string', max: 100, nonEmpty: true } }, required: ['taskId'] },
  'notices.list': { spec: {} },
  'notices.read': { spec: { id: { kind: 'string', max: 100, nonEmpty: true }, all: { kind: 'boolean' } } },
  'look.designs': { spec: {} },
  'look.saveDesign': {
    spec: { name: { kind: 'string', max: 60, nonEmpty: true }, replace: { kind: 'boolean' } },
    required: ['name'],
  },
  'look.deleteDesign': { spec: { id: { kind: 'string', max: 100, nonEmpty: true } }, required: ['id'] },
};

/** Fields of task.assign that only the owner's own office may use. */
const DIRECT_FIELDS = ['outward', 'brainId', 'thenEmployeeIds', 'importance', 'maxRounds', 'overLimitOnce'];

/** The first line, as the board shows it. */
export function titleFromText(text: string): string {
  const firstLine =
    text
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? '';
  const chars = [...firstLine];
  return chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : firstLine;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export class OfficeProtocol {
  private readonly connections = new Set<Connection>();
  private revision = 1;
  private lastBuilt = '';

  constructor(private readonly deps: OfficeProtocolDeps) {
    const beat = setInterval(() => this.heartbeat(), 30_000);
    beat.unref?.();
    const refill = setInterval(() => {
      for (const c of this.connections) c.budget = LIMITS.requestsPerSecond;
    }, 1000);
    refill.unref?.();
  }

  /** The address is outside /api: it does its own checks (see above). */
  register(app: FastifyInstance): void {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization',
      'access-control-allow-private-network': 'true',
      'cache-control': 'no-store',
    };
    const discovery = (): Discovery => ({
      name: PROTOCOL_NAME,
      protocols: [PROTOCOL_VERSION],
      socket: OFFICE_PATH,
      snapshot: SNAPSHOT_PATH,
      spec: SPEC_PATH,
      manage: MANAGE_PATH,
    });
    app.route({
      method: 'GET',
      url: OFFICE_PATH,
      handler: async (_req, reply) => reply.headers(cors).send(discovery()),
      wsHandler: (socket, req) => this.connect(socket as unknown as Socket, req.headers),
    });
    app.get(SPEC_PATH, async (_req, reply) => {
      const spec = this.deps.spec();
      if (spec === null)
        return reply.code(404).headers(cors).send({ error: 'The spec is not in this package.' });
      return reply.headers(cors).type('text/markdown; charset=utf-8').send(spec);
    });
    app.options(SNAPSHOT_PATH, async (_req, reply) => reply.code(204).headers(cors).send());
    app.get(SNAPSHOT_PATH, async (req, reply) => {
      const header = req.headers.authorization ?? '';
      const key = header.startsWith('Bearer ') ? header.slice(7) : undefined;
      const caller = this.identify(req.headers, key);
      if (!caller) {
        const error = { code: 'unauthorized', message: NO_KEY };
        return reply.code(401).headers(cors).send({ error });
      }
      this.bumpRevision();
      return reply.headers(cors).send({
        office: this.office(caller),
        can: caller.can,
        manage: MANAGE_PATH,
      } satisfies Snapshot);
    });
  }

  /** Something changed: tell everyone whose picture is not the same any more. */
  broadcast(): void {
    if (this.connections.size === 0) return;
    const pictures = new Map<string, string>();
    this.bumpRevision();
    for (const c of this.connections) {
      if (!c.caller) continue;
      // An office that may give work sees its own list, so its picture is its own.
      const { can, office } = c.caller;
      const kind = !office ? 'own' : can.includes('assign') ? office.id : 'guest';
      let picture = pictures.get(kind);
      if (picture === undefined) pictures.set(kind, (picture = JSON.stringify(this.office(c.caller))));
      if (sameButRevision(picture, c.lastOffice)) continue;
      if (c.socket.bufferedAmount > LIMITS.bufferedBytes) {
        this.drop(c);
        continue;
      }
      c.lastOffice = picture;
      this.write(c, `{"type":"office","office":${picture}}`);
    }
  }

  /** Ends connections whose key, device or web address was taken back. */
  recheck(): void {
    for (const c of this.connections) {
      if (!this.deps.isHostAllowed(c.host) || (c.caller && !c.caller.stillValid())) {
        this.fail(c, 'unauthorized', 'The owner took this access back.', CLOSE.unauthorized);
      }
    }
  }

  /** Which keyed offices are open right now. */
  connected(): Set<string> {
    return new Set([...this.connections].flatMap((c) => (c.caller?.office ? [c.caller.office.id] : [])));
  }

  private bumpRevision(): void {
    const built = JSON.stringify(buildOffice(this.deps.state(), this.deps.facts(), OWN_CAN));
    if (built === this.lastBuilt) return;
    if (this.lastBuilt) this.revision += 1;
    this.lastBuilt = built;
  }

  private office(caller: Caller): Office {
    return {
      revision: this.revision,
      ...buildOffice(this.deps.state(), this.deps.facts(), caller.can, caller.office?.id ?? null),
    };
  }

  private identify(headers: IncomingHttpHeaders, key: string | undefined): Caller | null {
    if (key) {
      const record = this.deps.keys.find(key);
      if (record) {
        // A page opened as a file says "null"; that tells the owner nothing.
        const from = headers.origin && headers.origin !== 'null' ? headers.origin : 'app';
        this.deps.keys.touch(record.id, from);
        return {
          can: abilitiesOf(record),
          office: { id: record.id, name: record.name },
          device: false,
          stillValid: () => this.deps.keys.find(key) !== null,
        };
      }
    }
    if (!this.deps.isOwnOrigin(headers)) return null;
    const own = this.deps.ownSignIn(headers, key);
    if (!own) return null;
    return { can: [...OWN_CAN], office: null, device: own.kind === 'device', stillValid: own.stillValid };
  }

  private connect(socket: Socket, headers: IncomingHttpHeaders): void {
    const c: Connection = {
      socket,
      caller: null,
      host: headers.host,
      alive: true,
      lastOffice: '',
      budget: LIMITS.requestsPerSecond,
    };
    const strangers = [...this.connections].filter((other) => !other.caller).length;
    if (strangers >= LIMITS.strangers) {
      this.fail(c, 'too_many', 'Too many connections are waiting to say hello.', CLOSE.tooMany);
      return;
    }
    this.connections.add(c);
    const timer = setTimeout(() => {
      if (!c.caller) this.fail(c, 'hello_first', 'No hello came within 10 seconds.', CLOSE.badMessage);
    }, LIMITS.helloMs);
    socket.on('pong', () => {
      c.alive = true;
    });
    const gone = (): void => {
      clearTimeout(timer);
      this.connections.delete(c);
    };
    socket.on('close', gone);
    socket.on('error', gone);
    socket.on('message', (data) => {
      c.alive = true;
      if (data.length > LIMITS.messageBytes) {
        this.fail(c, 'bad_message', 'That message is too large.', CLOSE.badMessage);
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        message = null;
      }
      if (!isRecord(message)) {
        this.fail(c, 'bad_message', 'Every message must be one JSON object.', CLOSE.badMessage);
      } else if (!c.caller) {
        this.hello(c, headers, message);
      } else {
        this.answer(c, c.caller, message);
      }
    });
  }

  private hello(c: Connection, headers: IncomingHttpHeaders, message: Record<string, unknown>): void {
    if (message.type !== 'hello') {
      this.fail(c, 'hello_first', 'The first message must be hello.', CLOSE.badMessage);
      return;
    }
    if (message.protocol !== PROTOCOL_VERSION) {
      this.fail(
        c,
        'version_not_supported',
        `This Agent Quarter speaks version ${PROTOCOL_VERSION} of the office protocol.`,
        CLOSE.version,
      );
      return;
    }
    const caller = this.identify(headers, typeof message.key === 'string' ? message.key : undefined);
    if (!caller) {
      this.fail(c, 'unauthorized', NO_KEY, CLOSE.unauthorized);
      return;
    }
    const same = [...this.connections].filter(
      (other) => other.caller && (other.caller.office?.id ?? null) === (caller.office?.id ?? null),
    ).length;
    if (same >= (caller.office ? LIMITS.connectionsPerKey : LIMITS.ownConnections)) {
      this.fail(c, 'too_many', 'This office is already open too many times.', CLOSE.tooMany);
      return;
    }
    c.caller = caller;
    this.say(c, {
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      server: { name: 'Agent Quarter', version: this.deps.version },
      can: caller.can,
      manage: MANAGE_PATH,
    });
    this.bumpRevision();
    c.lastOffice = JSON.stringify(this.office(caller));
    this.write(c, `{"type":"office","office":${c.lastOffice}}`);
  }

  private answer(c: Connection, caller: Caller, message: Record<string, unknown>): void {
    if (message.type !== 'request' || typeof message.id !== 'string' || message.id.length > 100) {
      // Not fatal: a newer client may say more than this version knows.
      this.say(c, {
        type: 'error',
        error: { code: 'bad_message', message: 'Expected a request with an id of at most 100 characters.' },
      });
      return;
    }
    const id = message.id;
    try {
      if (!caller.stillValid()) {
        this.fail(c, 'unauthorized', 'The owner took this access back.', CLOSE.unauthorized);
        return;
      }
      if (c.budget <= 0) throw new Refused('too_many', 'Too many requests in one second. Slow down.');
      c.budget -= 1;
      const result = this.perform(caller, message.do, message.with ?? {});
      this.say(c, { type: 'reply', id, ok: true, result });
    } catch (err) {
      const refused =
        err instanceof Refused
          ? err
          : new Refused(
              err instanceof BudgetCapError ? 'limit_reached' : 'invalid',
              err instanceof Error ? err.message : String(err),
            );
      this.say(c, { type: 'reply', id, ok: false, error: { code: refused.code, message: refused.message } });
    }
  }

  private perform(caller: Caller, rawName: unknown, input: unknown): unknown {
    if (typeof rawName !== 'string' || !Object.hasOwn(REQUEST_NEEDS, rawName)) {
      throw new Refused('unknown_request', 'This version does not know that request.');
    }
    const name = rawName as RequestName;
    const need = REQUEST_NEEDS[name];
    // Its own tasks an office may always look up.
    if (!caller.can.includes(need) && name !== 'task.get') {
      throw new Refused('not_allowed', `This office may not do that. It needs the ability "${need}".`);
    }
    const { store } = this.deps;
    if (name === 'look.set') {
      this.refuseWhileStopping();
      return okOrRefuse(changeLook(store, input)).theme;
    }
    const { spec, required } = SPECS[name];
    let body = isRecord(input) ? { ...input } : input;
    let page: { offset?: number; limit?: number } = {};
    if (name === 'task.find' && isRecord(body)) {
      const { offset, limit, ...rest } = body;
      page = { offset: wholeNumber('offset', offset, 0, 1e6), limit: wholeNumber('limit', limit, 1, 100) };
      body = rest;
    }
    const parsed = parseBody(body, spec, { required, what: name });
    if ('error' in parsed) throw new Refused('invalid', parsed.error);
    const value = parsed.value;
    const owner = caller.can.includes('direct');
    const state = this.deps.state();
    switch (name) {
      case 'employee.get': {
        const details = buildEmployeeDetails(state, value.employeeId as string, owner);
        if (!details) throw new Refused('not_found', 'That employee does not exist any more.');
        return details;
      }
      case 'task.get': {
        const task = this.task(value.taskId as string);
        const allowed = caller.can.includes('read') || (task && this.isOwnTask(caller, task));
        if (!task || !allowed) throw new Refused('not_found', 'That task does not exist, or is not yours.');
        return buildTaskCard(state, task, owner);
      }
      case 'task.find': {
        const found = store.queryTaskHistory(store.state, {
          q: value.text as string | undefined,
          employeeId: value.employeeId as string | undefined,
          ...page,
          hide: owner ? undefined : (task) => isSecretTask(state, task),
        });
        return {
          tasks: found.tasks.map((task) => buildTaskCard(state, task, owner)),
          total: found.total,
        } satisfies Requests['task.find']['result'];
      }
      case 'task.assign':
        return this.assign(caller, value, owner);
      case 'task.cancel': {
        this.refuseWhileStopping();
        const task = store.state.tasks.find((t) => t.id === value.taskId);
        if (!task || !(owner || this.isOwnTask(caller, task))) {
          throw new Refused('not_found', 'That task does not exist, or is not yours.');
        }
        return buildTaskCard(this.deps.state(), cancelTask(store, task.id), owner);
      }
      case 'notices.list':
        return buildNotices(state, this.deps.notifications.list(), owner);
      case 'notices.read':
        if (value.all === true) this.deps.notifications.markAllRead();
        else if (typeof value.id !== 'string') throw new Refused('invalid', 'Send an id, or all: true.');
        else if (!this.deps.notifications.markRead(value.id)) {
          throw new Refused('not_found', 'That notice is no longer in the list.');
        }
        return buildNotices(state, this.deps.notifications.list(), owner);
      case 'look.designs':
        return this.designs();
      case 'look.saveDesign':
        this.refuseWhileStopping();
        okOrRefuse(saveDesign(store, value.name as string, value.replace === true));
        return this.designs();
      case 'look.deleteDesign':
        this.refuseWhileStopping();
        okOrRefuse(deleteDesign(store, value.id as string));
        return this.designs();
    }
  }

  private assign(caller: Caller, value: Record<string, unknown>, owner: boolean): unknown {
    this.refuseWhileStopping();
    const { store, config } = this.deps;
    if (!owner) {
      const extra = DIRECT_FIELDS.find((field) => value[field] !== undefined);
      if (extra) throw new Refused('not_allowed', `Only the owner's own office may set ${extra}.`);
    }
    if (caller.device && value.overLimitOnce === true) {
      throw new Refused(
        'not_allowed',
        'Going over the daily limit needs the computer where Agent Quarter runs, not a paired device.',
      );
    }
    const ref = value.ref as string | undefined;
    if (caller.office) {
      // Said twice (the connection broke before the answer): one task.
      const again =
        ref && store.state.tasks.find((t) => this.isOwnTask(caller, t) && t.givenByOffice?.ref === ref);
      if (again) return buildTaskCard(this.deps.state(), again, owner);
      this.checkPace(caller.office.id);
    }
    if (!store.state.employees.some((e) => e.id === value.employeeId)) {
      throw new Refused('not_found', 'That employee does not exist any more.');
    }
    const text = value.text as string;
    const task = createTask(store, config, {
      title: (value.title as string | undefined)?.trim() || titleFromText(text),
      prompt: text,
      employeeId: value.employeeId as string,
      confidential: value.confidential as boolean | undefined,
      outward: value.outward as boolean | undefined,
      modelOverrideId: (value.brainId as string | null | undefined) ?? null,
      flowEmployeeIds: value.thenEmployeeIds as string[] | undefined,
      tier: value.importance as Importance | undefined,
      maxRounds: value.maxRounds as number | undefined,
      budgetOverrideOnce: value.overLimitOnce as boolean | undefined,
      ...(caller.office ? { givenByOffice: { ...caller.office, ...(ref ? { ref } : {}) } } : {}),
    });
    return buildTaskCard(this.deps.state(), task, owner);
  }

  /** An office that runs wild must not fill the company or use up a plan. */
  private checkPace(officeId: string): void {
    const own = this.deps.store.state.tasks.filter((t) => t.givenByOffice?.id === officeId);
    if (own.filter(isActiveTask).length >= LIMITS.openTasksPerKey) {
      throw new Refused(
        'too_many',
        `This office already has ${LIMITS.openTasksPerKey} unfinished tasks. Some must finish or be approved first.`,
      );
    }
    const since = new Date(Date.now() - 60 * 60_000).toISOString();
    if (own.filter((t) => t.createdAt > since).length >= LIMITS.tasksPerHourPerKey) {
      throw new Refused(
        'too_many',
        `This office gave ${LIMITS.tasksPerHourPerKey} tasks within an hour. Wait a little.`,
      );
    }
  }

  private designs(): Requests['look.designs']['result'] {
    return { designs: (this.deps.store.state.themePresets ?? []).slice(0, MAX_SAVED_PRESETS) };
  }

  private task(id: string): Task | null {
    const { store } = this.deps;
    return store.state.tasks.find((t) => t.id === id) ?? store.archivedTaskById(id);
  }

  private isOwnTask(caller: Caller, task: Task): boolean {
    return caller.office !== null && task.givenByOffice?.id === caller.office.id;
  }

  private refuseWhileStopping(): void {
    if (this.deps.config.stopping) {
      throw new Refused('stopping', 'Agent Quarter is stopping, so nothing new was started.');
    }
  }

  private heartbeat(): void {
    this.recheck();
    for (const c of this.connections) {
      if (!c.alive) {
        this.drop(c);
        continue;
      }
      c.alive = false;
      try {
        c.socket.ping();
      } catch {
        this.drop(c);
      }
    }
  }

  private say(c: Connection, message: ServerMessage): void {
    this.write(c, JSON.stringify(message));
  }

  private write(c: Connection, data: string): void {
    if (c.socket.readyState !== 1) return;
    try {
      c.socket.send(data);
    } catch {
      /* the client is gone; its close event tidies up */
    }
  }

  private fail(c: Connection, code: ErrorCode, message: string, close: number): void {
    this.say(c, { type: 'error', error: { code, message } });
    this.connections.delete(c);
    c.socket.close(close, code);
  }

  private drop(c: Connection): void {
    this.connections.delete(c);
    c.socket.terminate();
  }
}

const NO_KEY =
  'No valid key. The owner makes one for this office on the management page of Agent Quarter, under Organization, Offices of your own.';

const REVISION = /^\{"revision":\d+,/;
const sameButRevision = (a: string, b: string): boolean =>
  a.replace(REVISION, '') === b.replace(REVISION, '');

function okOrRefuse<T extends object>(result: T | { error: string; status: 400 | 404 | 409 }): T {
  if (!('error' in result)) return result;
  const code = result.status === 404 ? 'not_found' : result.status === 409 ? 'exists' : 'invalid';
  throw new Refused(code, result.error);
}

function wholeNumber(name: string, value: unknown, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Refused('invalid', `${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}
