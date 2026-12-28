import { createServer, type Server } from 'node:http';

/**
 * OpenAI-compatible stub brain for route tests: architect planning
 * runs API brains in main, so a local stub exercises the real route
 * path without a CLI, the Paseo executor, or any quota.
 */
export interface StubBrain {
  endpoint: string;
  close: () => Promise<void>;
}

export async function stubBrain(reply: string, delayMs = 0): Promise<StubBrain> {
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      void raw;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Model-create body for a stub brain. */
export function stubBrainModel(endpoint: string): Record<string, unknown> {
  return {
    name: 'Stub brain',
    adapter: 'openai-compatible',
    model: 'stub',
    endpoint,
  };
}
