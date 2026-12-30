/**
 * A small client for the office protocol, for browsers and Node 22+.
 * It knows nothing but protocol/SPEC.md: connect, keep the newest
 * picture of the company, send requests, come back after a break.
 *
 * You do not need it to make an office. The spec is enough.
 */
import {
  CLOSE,
  OFFICE_PATH,
  PROTOCOL_VERSION,
  SNAPSHOT_PATH,
  type Office,
  type ProtocolProblem,
  type RequestName,
  type Requests,
  type ServerMessage,
  type Welcome,
} from './v1.js';

export class RequestError extends Error {
  constructor(readonly problem: ProtocolProblem) {
    super(problem.message);
    this.name = 'RequestError';
  }
  get code(): ProtocolProblem['code'] {
    return this.problem.code;
  }
}

export interface OfficeClientOptions {
  /** Where Agent Quarter is, like http://127.0.0.1:4600. */
  address: string;
  /** The key the owner made. The built-in office has none; it is signed in. */
  key?: string;
  client?: { name: string; version?: string };
  onWelcome?: (welcome: Welcome) => void;
  onOffice: (office: Office) => void;
  /** True while the live connection stands. */
  onLive?: (live: boolean) => void;
  /** The backend said no for good (key, version). No more tries follow. */
  onRefused: (problem: ProtocolProblem) => void;
  /** It could not be reached; tries go on. */
  onUnreachable?: () => void;
}

const FIRST_RETRY_MS = 1000;
const LONGEST_RETRY_MS = 15_000;
const POLL_MS = 15_000;
const ANSWER_MS = 60_000;

export class OfficeClient {
  private socket: WebSocket | null = null;
  private closed = false;
  private live = false;
  private retryMs = FIRST_RETRY_MS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private nextId = 1;
  private problem: ProtocolProblem | null = null;
  private readonly waiting = new Map<
    string,
    { done: (value: unknown) => void; failed: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(private readonly options: OfficeClientOptions) {
    this.connect();
  }

  /** One request. Fails with RequestError when the backend refuses it. */
  request<N extends RequestName>(name: N, input: Requests[N]['with']): Promise<Requests[N]['result']> {
    const socket = this.socket;
    if (!socket || !this.live) {
      return Promise.reject(new Error('Agent Quarter is not reachable right now. Try again in a moment.'));
    }
    const id = String(this.nextId++);
    return new Promise((done, failed) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        failed(new Error('Agent Quarter took too long to answer.'));
      }, ANSWER_MS);
      this.waiting.set(id, { done: done as (value: unknown) => void, failed, timer });
      socket.send(JSON.stringify({ type: 'request', id, do: name, with: input }));
    });
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.socket?.close();
  }

  private connect(): void {
    if (this.closed) return;
    const socket = new WebSocket(
      this.options.address.replace(/^http/, 'ws').replace(/\/+$/, '') + OFFICE_PATH,
    );
    this.socket = socket;
    this.problem = null;
    socket.onopen = () => {
      const { key, client } = this.options;
      socket.send(
        JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, ...(key ? { key } : {}), client }),
      );
    };
    socket.onmessage = (event) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
      this.take(message);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.setLive(false);
      for (const { failed, timer } of this.waiting.values()) {
        clearTimeout(timer);
        failed(new Error('The connection to Agent Quarter broke. Try again in a moment.'));
      }
      this.waiting.clear();
      if (this.closed) return;
      if (this.problem && (event.code === CLOSE.unauthorized || event.code === CLOSE.version)) {
        this.closed = true;
        if (this.pollTimer) clearInterval(this.pollTimer);
        this.options.onRefused(this.problem);
        return;
      }
      this.options.onUnreachable?.();
      this.pollMeanwhile();
      this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(LONGEST_RETRY_MS, this.retryMs * 2);
    };
    socket.onerror = () => socket.close();
  }

  private take(message: ServerMessage): void {
    switch (message.type) {
      case 'welcome':
        this.retryMs = FIRST_RETRY_MS;
        this.setLive(true);
        if (this.pollTimer) clearInterval(this.pollTimer);
        this.pollTimer = null;
        this.options.onWelcome?.(message);
        break;
      case 'office':
        this.options.onOffice(message.office);
        break;
      case 'reply': {
        const waiting = this.waiting.get(message.id);
        if (!waiting) break;
        this.waiting.delete(message.id);
        clearTimeout(waiting.timer);
        if (message.ok) waiting.done(message.result);
        else waiting.failed(new RequestError(message.error));
        break;
      }
      case 'error':
        this.problem = message.error;
        break;
    }
  }

  private setLive(live: boolean): void {
    if (this.live === live) return;
    this.live = live;
    this.options.onLive?.(live);
  }

  /** While no socket stands (a proxy may refuse it), ask now and then. */
  private pollMeanwhile(): void {
    if (this.pollTimer) return;
    const poll = async (): Promise<void> => {
      try {
        const { address, key } = this.options;
        const res = await fetch(address.replace(/\/+$/, '') + SNAPSHOT_PATH, {
          cache: 'no-store',
          headers: key ? { authorization: `Bearer ${key}` } : {},
        });
        if (res.ok && !this.live && !this.closed) {
          this.options.onOffice(((await res.json()) as { office: Office }).office);
        }
      } catch {
        /* the next round tries again */
      }
    };
    void poll();
    this.pollTimer = setInterval(() => void poll(), POLL_MS);
  }
}
