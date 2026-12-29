import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Plays AnyOwl for tests, as far as its protocol says
 * (https://github.com/limulidae/AnyOwl/blob/main/spec/README.md). The
 * real program with a stand-in AI is tried in tests/anyowl-real.mjs.
 */

export type Said = Record<string, unknown>;

export class StandInOwl {
  readonly home = mkdtempSync(join(tmpdir(), 'aq-owl-'));
  readonly secret = randomBytes(16).toString('hex');
  /** Every question, as it arrived. */
  readonly asked: Said[] = [];
  readonly stopped: string[] = [];
  readonly forgotten: string[] = [];
  readonly connects: { body: Said; token: string | null }[] = [];
  token = 'owl_first';
  rights: Said = { commands: 'ask', folders: [], web: true, daily: 1000 };
  ai: Said[] = [{ id: 'claude', name: 'Claude', ready: true }];
  paused = false;
  /** The person's answer to being asked. */
  answer: 'waiting' | 'yes' | 'no' = 'waiting';
  /** What a question brings; the default says hello. */
  play: (question: Said, say: (event: Said) => void, line: ServerResponse) => void | Promise<void> = (
    _q,
    say,
  ) => {
    say({ type: 'start', ai: 'claude', name: 'Claude', model: 'claude-opus-5-6', modelName: 'Opus 5.6' });
    say({ type: 'done', text: 'Hello', name: 'Claude', modelName: 'Opus 5.6' });
  };
  private events = new Map<string, Said[]>();
  private server = createServer((req, res) => void this.serve(req, res));

  async start(): Promise<this> {
    await new Promise<void>((go) => this.server.listen(0, '127.0.0.1', go));
    this.announce();
    return this;
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  announce(secret = this.secret): void {
    mkdirSync(this.home, { recursive: true });
    writeFileSync(join(this.home, 'daemon.json'), JSON.stringify({ port: this.port, secret }));
  }

  async stop(): Promise<void> {
    rmSync(this.home, { recursive: true, force: true });
    this.server.closeAllConnections();
    await new Promise((go) => this.server.close(go));
  }

  /** Forgets every question, as an AnyOwl that was started anew. */
  forgetQuestions(): void {
    this.events.clear();
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let text = '';
    for await (const part of req.setEncoding('utf8')) text += part as string;
    const body = (text ? JSON.parse(text) : {}) as Said;
    const url = new URL(req.url ?? '/', 'http://x');
    const token = req.headers.authorization?.replace('Bearer ', '') ?? null;
    const give = (status: number, value: Said) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const at = `${req.method} ${url.pathname}`;
    if (at === 'GET /v1') {
      const n = url.searchParams.get('prove') ?? '';
      return give(200, { name: 'anyowl', proof: createHmac('sha256', this.secret).update(n).digest('hex') });
    }
    if (at === 'POST /v1/connect') {
      if (token && token !== this.token) return give(401, { code: 'not_linked' });
      this.connects.push({ body, token });
      return give(202, { status: 'waiting', id: 'l_1', check: 'K7M2', opened: true });
    }
    if (at === 'GET /v1/connect/l_1') {
      for (let i = 0; i < 100 && this.answer === 'waiting'; i++) await new Promise((r) => setTimeout(r, 20));
      const { answer } = this;
      return give(200, answer === 'yes' ? { status: 'yes', token: this.token } : { status: answer });
    }
    if (token !== this.token) {
      return give(401, {
        code: 'not_linked',
        message: 'This app is not connected to AnyOwl.',
        fix: 'Connect it again.',
      });
    }
    if (at === 'GET /v1/status') {
      const { rights, paused, ai } = this;
      return give(200, { ready: ai.some((a) => a.ready) && !paused, paused, left: 900, rights, ai });
    }
    if (at === 'POST /v1/stop') {
      this.stopped.push('all');
      return give(200, { stopped: 0 });
    }
    if (at === 'DELETE /v1/connection') {
      this.token = 'owl_gone';
      return give(200, {});
    }
    const [, , kind, id] = url.pathname.split('/');
    if (req.method === 'DELETE' && kind === 'conversations') {
      this.forgotten.push(id);
      return give(200, {});
    }
    if (req.method === 'DELETE' && kind === 'ask') {
      this.stopped.push(id);
      this.add(id, { type: 'error', code: 'stopped', message: 'The question was stopped.' });
      return give(200, { stopped: true });
    }
    if (at === 'POST /v1/ask') {
      const name = String(body.id);
      this.asked.push(body);
      this.events.set(name, []);
      void Promise.resolve(this.play(body, (event) => this.add(name, event), res));
      return this.follow(name, 0, res);
    }
    if (req.method === 'GET' && kind === 'ask') {
      if (!this.events.has(id))
        return give(404, { code: 'not_found', message: 'This does not exist any more.' });
      return this.follow(id, Number(url.searchParams.get('seen') ?? 0), res);
    }
    give(404, { code: 'not_found' });
  }

  private add(id: string, event: Said): void {
    const list = this.events.get(id);
    if (!list || ['done', 'error'].includes(String(list.at(-1)?.type))) return;
    list.push({ ...event, id, n: list.length + 1 });
  }

  private async follow(id: string, seen: number, res: ServerResponse): Promise<void> {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.flushHeaders();
    for (let n = seen; !res.destroyed;) {
      const event = this.events.get(id)?.[n];
      if (!event) {
        await new Promise((r) => setTimeout(r, 5));
        continue;
      }
      n++;
      res.write(`${JSON.stringify(event)}\n`);
      if (event.type === 'done' || event.type === 'error') {
        res.end();
        return;
      }
    }
  }
}
