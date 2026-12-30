import { createRequire } from 'node:module';
import type { Office, ProtocolProblem, ServerMessage, Welcome } from '../protocol/v1.js';

/**
 * An office for tests. It speaks the protocol by hand, straight from
 * the spec, so that it tests the backend and not our own client.
 */

interface RawSocket {
  on: (event: string, listener: (...args: never[]) => void) => void;
  send: (data: string) => void;
  close: () => void;
  readyState: number;
}
type RawSocketClass = new (url: string, options?: { headers?: Record<string, string> }) => RawSocket;
const RawWebSocket = createRequire(import.meta.url)('ws') as RawSocketClass;

export class TestOffice {
  readonly messages: ServerMessage[] = [];
  closeCode: number | null = null;
  /** The HTTP answer, when the server refused the upgrade itself. */
  refusedStatus: number | null = null;
  private readonly socket: RawSocket;
  private nextId = 1;
  private wake: (() => void)[] = [];

  constructor(base: string, headers: Record<string, string> = {}) {
    this.socket = new RawWebSocket(`${base.replace(/^http/, 'ws')}/office/v1`, { headers });
    this.socket.on('message', ((data: Buffer) => {
      this.messages.push(JSON.parse(data.toString()) as ServerMessage);
      this.changed();
    }) as never);
    this.socket.on('close', ((code: number) => {
      this.closeCode = code;
      this.changed();
    }) as never);
    this.socket.on('unexpected-response', ((_req: unknown, res: { statusCode: number }) => {
      this.refusedStatus = res.statusCode;
      this.changed();
    }) as never);
    this.socket.on('error', (() => this.changed()) as never);
  }

  private changed(): void {
    for (const wake of this.wake.splice(0)) wake();
  }

  /** Waits until `look` finds something. */
  async until<T>(what: string, look: () => T | null | undefined | false, ms = 8000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const found = look();
      if (found !== null && found !== undefined && found !== false) return found;
      if (Date.now() > end)
        throw new Error(`waited too long for: ${what}. Got ${JSON.stringify(this.messages).slice(0, 600)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        this.wake.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async opened(): Promise<void> {
    await this.until('the socket to open', () => this.socket.readyState === 1);
  }

  sendRaw(text: string): void {
    this.socket.send(text);
  }

  async hello(key?: string, extra: Record<string, unknown> = {}): Promise<Welcome> {
    await this.opened();
    this.sendRaw(JSON.stringify({ type: 'hello', protocol: 1, ...(key ? { key } : {}), ...extra }));
    const welcome = await this.until('welcome', () => this.messages.find((m) => m.type === 'welcome'));
    await this.until('the first picture', () => this.office);
    return welcome as Welcome;
  }

  get office(): Office | null {
    const pictures = this.messages.filter((m) => m.type === 'office');
    return pictures.at(-1)?.office ?? null;
  }

  get problem(): ProtocolProblem | null {
    const last = this.messages.filter((m) => m.type === 'error').at(-1);
    return last ? last.error : null;
  }

  /** The result, or the problem as { refused: code, message }. */
  async ask(name: string, input: unknown = {}): Promise<Record<string, unknown>> {
    const id = `t${this.nextId++}`;
    this.sendRaw(JSON.stringify({ type: 'request', id, do: name, with: input }));
    const reply = await this.until(`the reply to ${name}`, () =>
      this.messages.find((m) => m.type === 'reply' && m.id === id),
    );
    if (reply.type !== 'reply') throw new Error('unreachable');
    return reply.ok
      ? (reply.result as Record<string, unknown>)
      : { refused: reply.error.code, message: reply.error.message };
  }

  close(): void {
    this.socket.close();
  }
}
