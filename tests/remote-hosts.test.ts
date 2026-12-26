import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { mockBrain, QuarterdClient } from '../quarterd/client.js';
import { parsePairingCode } from '../quarterd/deployment.js';
import { startTestServer, type TestServer } from './server-harness.js';

/**
 * Remote-server side e2e: this office issues a pairing code, a host's
 * quarterd dials in over the tunnel, its brains appear in the catalog,
 * and a task dispatched to a remote-host brain round-trips. Wrong
 * tokens are rejected, offline dispatch fails honestly, and revoke
 * drops the tunnel and invalidates the token mid-connection.
 */

async function until<T>(fn: () => Promise<T | null>, what: string, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function json<T>(server: TestServer, path: string, init?: RequestInit): Promise<T> {
  const res = await server.api(path, init);
  assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`);
  return (await res.json()) as T;
}

function post(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

interface HostInfo {
  id: string;
  name: string;
  status: string;
  brains: string[];
}

test('remote host: pairing code, tunnel, brain sync, dispatch round trip, revoke', async () => {
  const server = await startTestServer();
  let client: QuarterdClient | null = null;
  try {
    const created = await json<{
      host: HostInfo;
      pairingCode: string;
      url: string;
      localOnlyUrl: boolean;
    }>(server, '/api/remote-hosts/pairing', post({ name: 'Home desktop' }));
    assert.equal(created.host.name, 'Home desktop');
    assert.equal(created.host.status, 'waiting');
    // No office web address saved: the code is honestly local-only.
    assert.equal(created.localOnlyUrl, true);
    assert.match(created.url, /^ws:\/\/127\.0\.0\.1:\d+\/quarterd$/);
    const parsed = parsePairingCode(created.pairingCode);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.match(parsed.registration.serverName, /office/i);
    // Token is stored hashed only: neither the hosts file nor the list
    // response may contain it.
    const hostsFile = readFileSync(join(server.dataDir, 'remote-hosts.json'), 'utf8');
    assert.ok(!hostsFile.includes(parsed.registration.token));
    assert.ok(!JSON.stringify(created.host).includes(parsed.registration.token));

    let ran = 0;
    client = new QuarterdClient({
      mode: 'remote',
      registration: parsed.registration,
      hostId: 'home-desktop',
      brains: {
        demo: mockBrain,
        'claude-code': async (task) => {
          ran += 1;
          return {
            ok: true,
            output: `remote answer for: ${task.prompt.slice(0, 80)}`,
            error: null,
          };
        },
      },
      heartbeatMs: 50,
      reconnectBaseMs: 50,
      log: () => undefined,
    });
    client.start();

    const online = await until(async () => {
      const { hosts } = await json<{ hosts: HostInfo[] }>(server, '/api/remote-hosts');
      return hosts[0]?.status === 'online' ? hosts[0] : null;
    }, 'host online');
    assert.deepEqual([...online.brains].sort(), ['claude-code', 'demo']);

    // Brains appear in the catalog as remote-host brains (demo = mock).
    const state = await json<{
      models: { id: string; name: string; adapter: string; remoteHostId?: string }[];
      employees: { id: string; defaultModelId: string }[];
    }>(server, '/api/state');
    const remoteBrain = state.models.find((m) => m.adapter === 'remote-host');
    assert.ok(remoteBrain, 'remote-host brain in catalog');
    assert.match(remoteBrain.name, /Home desktop \(remote\)/);
    const demoBrain = state.models.find((m) => m.remoteHostId && m.adapter === 'mock');
    assert.ok(demoBrain, 'remote demo brain labeled mock');

    // Assign an employee and dispatch: the task round-trips the tunnel.
    const employee = state.employees[0];
    const patched = await server.api(`/api/employees/${employee.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ defaultModelId: remoteBrain.id }),
    });
    assert.equal(patched.status, 200, await patched.clone().text());
    const task = await json<{ id: string; status: string }>(
      server,
      '/api/tasks',
      post({ title: 'Summarize', prompt: 'summarize the mail', employeeId: employee.id }),
    );
    const done = await until(async () => {
      const t = await json<{ status: string; result: string | null; error: string | null }>(
        server,
        `/api/tasks/${task.id}`,
      );
      return t.status === 'done' || t.status === 'failed' ? t : null;
    }, 'remote task done');
    assert.equal(done.status, 'done', done.error ?? '');
    assert.match(done.result ?? '', /remote answer for:/);
    assert.equal(ran, 1);

    // Revoke mid-connection: tunnel dropped, token invalid, brains gone,
    // employee falls back instead of pointing at a vanished brain.
    const revoked = await server.api(`/api/remote-hosts/${created.host.id}`, {
      method: 'DELETE',
    });
    assert.equal(revoked.status, 200);
    await until(async () => (client!.state === 'offline' ? true : null), 'client offline');
    const after = await json<{
      models: { adapter: string; remoteHostId?: string }[];
      employees: { id: string; defaultModelId: string }[];
    }>(server, '/api/state');
    assert.ok(!after.models.some((m) => m.remoteHostId), 'remote brains removed');
    assert.notEqual(after.employees.find((e) => e.id === employee.id)?.defaultModelId, remoteBrain.id);
    const { hosts } = await json<{ hosts: HostInfo[] }>(server, '/api/remote-hosts');
    assert.equal(hosts.length, 0);

    // The revoked token cannot reconnect: a fresh client with the same
    // code is rejected and stays offline (no reconnect loop).
    const zombie = new QuarterdClient({
      mode: 'remote',
      registration: parsed.registration,
      hostId: 'home-desktop',
      brains: { demo: mockBrain },
      heartbeatMs: 50,
      reconnectBaseMs: 50,
      log: () => undefined,
    });
    zombie.start();
    try {
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(zombie.state, 'offline');
      const { hosts: still } = await json<{ hosts: HostInfo[] }>(server, '/api/remote-hosts');
      assert.equal(still.length, 0);
    } finally {
      zombie.stop();
    }
  } finally {
    client?.stop();
    server.close();
  }
});

test('remote host: wrong token rejected; offline dispatch is an honest error', async () => {
  const server = await startTestServer();
  let client: QuarterdClient | null = null;
  try {
    const created = await json<{ host: HostInfo; pairingCode: string }>(
      server,
      '/api/remote-hosts/pairing',
      post({ name: 'Studio Mac' }),
    );
    const parsed = parsePairingCode(created.pairingCode);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;

    // Wrong token: rejected, host stays waiting, nothing dispatched.
    const impostor = new QuarterdClient({
      mode: 'remote',
      registration: { ...parsed.registration, token: 'wrong-token-wrong-token' },
      hostId: 'impostor',
      brains: { demo: mockBrain },
      heartbeatMs: 50,
      reconnectBaseMs: 50,
      log: () => undefined,
    });
    impostor.start();
    try {
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(impostor.state, 'offline');
      const { hosts } = await json<{ hosts: HostInfo[] }>(server, '/api/remote-hosts');
      assert.equal(hosts[0].status, 'waiting');
      assert.deepEqual(hosts[0].brains, []);
    } finally {
      impostor.stop();
    }

    // Correct host connects, then goes offline; dispatch must fail
    // plainly (not queue silently, not fake a result).
    client = new QuarterdClient({
      mode: 'remote',
      registration: parsed.registration,
      hostId: 'studio-mac',
      brains: {
        'claude-code': async () => ({ ok: true, output: 'hi', error: null }),
      },
      heartbeatMs: 50,
      reconnectBaseMs: 60_000,
      log: () => undefined,
    });
    client.start();
    await until(async () => {
      const { hosts } = await json<{ hosts: HostInfo[] }>(server, '/api/remote-hosts');
      return hosts[0]?.status === 'online' ? hosts[0] : null;
    }, 'host online');
    const state = await json<{
      models: { id: string; adapter: string }[];
      employees: { id: string }[];
    }>(server, '/api/state');
    const remoteBrain = state.models.find((m) => m.adapter === 'remote-host')!;
    const employee = state.employees[0];
    await server.api(`/api/employees/${employee.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ defaultModelId: remoteBrain.id }),
    });

    client.stop();
    client = null;
    await until(async () => {
      const { hosts } = await json<{ hosts: HostInfo[] }>(server, '/api/remote-hosts');
      return hosts[0]?.status === 'offline' ? hosts[0] : null;
    }, 'host offline');

    const task = await json<{ id: string }>(
      server,
      '/api/tasks',
      post({ title: 'Offline work', prompt: 'do it', employeeId: employee.id }),
    );
    const failed = await until(async () => {
      const t = await json<{ status: string; error: string | null }>(server, `/api/tasks/${task.id}`);
      return t.status === 'failed' || t.status === 'done' ? t : null;
    }, 'offline task settled');
    assert.equal(failed.status, 'failed');
    assert.match(failed.error ?? '', /offline/i);
    assert.match(failed.error ?? '', /Nothing was run/);
  } finally {
    client?.stop();
    server.close();
  }
});

test('remote host pairing needs an https office address for another computer', async () => {
  const server = await startTestServer();
  try {
    // Save an http LAN address: pairing must refuse plainly instead of
    // minting a code whose token would travel unencrypted.
    const saved = await server.api('/api/office-address', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: 'http://192.168.1.20:4600' }),
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    const res = await server.api('/api/remote-hosts/pairing', post({ name: 'Home' }));
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /https/);
    const { hosts } = await json<{ hosts: HostInfo[] }>(server, '/api/remote-hosts');
    assert.equal(hosts.length, 0, 'nothing created on refusal');

    // An https address derives the wss tunnel URL.
    await server.api('/api/office-address', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: 'https://office.example.com' }),
    });
    const created = await json<{ url: string; localOnlyUrl: boolean; pairingCode: string }>(
      server,
      '/api/remote-hosts/pairing',
      post({ name: 'Home' }),
    );
    assert.equal(created.url, 'wss://office.example.com/quarterd');
    assert.equal(created.localOnlyUrl, false);
    const parsed = parsePairingCode(created.pairingCode);
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.equal(parsed.registration.url, 'wss://office.example.com/quarterd');
  } finally {
    server.close();
  }
});
