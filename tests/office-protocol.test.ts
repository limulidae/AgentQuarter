import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { Office } from '../protocol/v1.js';
import { TestOffice } from './office-client.js';
import { startTestServer, type TestServer } from './server-harness.js';

const json = { 'content-type': 'application/json' };
const post = async (server: TestServer, path: string, body: unknown, method = 'POST') => {
  const res = await server.api(path, { method, headers: json, body: JSON.stringify(body) });
  const data = (await res.json()) as Record<string, unknown>;
  assert.ok(res.ok, `${path}: ${res.status} ${JSON.stringify(data)}`);
  return data;
};
const makeKey = async (server: TestServer, abilities: string[], name = 'My castle') => {
  const made = (await post(server, '/api/offices', { name, abilities })) as {
    key: string;
    office: { id: string };
  };
  return { key: made.key, id: made.office.id };
};
const withServer = async (
  config: Record<string, unknown>,
  run: (server: TestServer) => Promise<void>,
): Promise<void> => {
  const server = await startTestServer(config);
  try {
    await run(server);
  } finally {
    server.close();
  }
};
const DEMO = { demoMode: true };
const ownCookie = (server: TestServer) => ({ cookie: `aq_session=${server.token}`, origin: server.base });

test('who comes in: a key from anywhere, the own page by its sign-in, nobody else', async () => {
  await withServer(DEMO, async (server) => {
    const { key } = await makeKey(server, []);
    const refused = async (headers: Record<string, string>, sent?: string) => {
      const office = new TestOffice(server.base, headers);
      await office.opened();
      office.sendRaw(JSON.stringify({ type: 'hello', protocol: 1, ...(sent ? { key: sent } : {}) }));
      await office.until('the close', () => office.closeCode);
      assert.equal(office.closeCode, 4401);
      assert.equal(office.problem?.code, 'unauthorized');
      assert.equal(office.office, null, 'no picture before the key');
    };
    await refused({});
    await refused({}, 'aqo_wrong');
    await refused({ origin: 'https://evil.example' }, 'aqo_wrong');
    // A page on another port of this computer is the same site to a
    // browser, so it sends the owner's cookie along. It must not count.
    for (const origin of ['http://localhost:5500', 'http://127.0.0.1:1', 'null', 'https://evil.example']) {
      await refused({ origin, cookie: `aq_session=${server.token}` });
      await refused({ origin }, server.token);
    }

    for (const headers of [
      {},
      { origin: 'null' },
      { origin: 'http://localhost:5500' },
      { origin: 'https://castle.example' },
    ]) {
      const office = new TestOffice(server.base, headers as Record<string, string>);
      const welcome = await office.hello(key);
      assert.deepEqual(welcome.can, ['see']);
      assert.equal(welcome.manage, '/manage');
      office.close();
    }

    const own = new TestOffice(server.base, ownCookie(server));
    assert.deepEqual((await own.hello()).can, ['see', 'read', 'assign', 'direct', 'look']);
    own.close();
    // A browser that refuses cookies still has the key of the start file.
    const byKey = new TestOffice(server.base, { origin: server.base });
    assert.ok((await byKey.hello(server.token)).can.includes('direct'));
    byKey.close();

    // A rebound name gets nothing, with or without a key.
    const rebound = new TestOffice(server.base, { host: 'evil.example' });
    await rebound.until('the refusal', () => rebound.refusedStatus);
    assert.equal(rebound.refusedStatus, 403);
  });
});

test('hello: wrong first message, wrong version, silence of nothing else', async () => {
  await withServer(DEMO, async (server) => {
    const { key } = await makeKey(server, []);
    const cases: [string, string, number][] = [
      ['not json', 'bad_message', 4400],
      ['[1]', 'bad_message', 4400],
      [JSON.stringify({ type: 'request', id: '1', do: 'task.find' }), 'hello_first', 4400],
      [JSON.stringify({ type: 'hello', protocol: 2, key }), 'version_not_supported', 4426],
      [JSON.stringify({ type: 'hello', protocol: '1', key }), 'version_not_supported', 4426],
    ];
    for (const [text, code, close] of cases) {
      const office = new TestOffice(server.base);
      await office.opened();
      office.sendRaw(text);
      await office.until('the close', () => office.closeCode);
      assert.equal(office.problem?.code, code, text);
      assert.equal(office.closeCode, close, text);
    }
    // After hello a strange message is answered, not punished: a newer
    // client may say more than this version knows.
    const office = new TestOffice(server.base);
    await office.hello(key);
    office.sendRaw(JSON.stringify({ type: 'wave' }));
    await office.until('the answer', () => office.problem);
    assert.equal(office.closeCode, null);
    assert.equal((await office.ask('castle.fly')).refused, 'unknown_request');
    assert.equal((await office.ask('__proto__')).refused, 'unknown_request');
    office.close();
  });
});

test('discovery, spec and snapshot over HTTP', async () => {
  await withServer(DEMO, async (server) => {
    const found = await fetch(`${server.base}/office/v1`, { headers: { origin: 'https://castle.example' } });
    assert.equal(found.headers.get('access-control-allow-origin'), '*');
    const discovery = (await found.json()) as Record<string, unknown>;
    assert.deepEqual(discovery.protocols, [1]);
    const spec = await fetch(server.base + String(discovery.spec));
    assert.match(await spec.text(), /^# The office protocol, version 1/);

    const snapshot = server.base + String(discovery.snapshot);
    assert.equal((await fetch(snapshot)).status, 401);
    const foreign = await fetch(snapshot, {
      headers: { origin: 'http://localhost:5500', cookie: `aq_session=${server.token}` },
    });
    assert.equal(foreign.status, 401, 'a cookie from another page does not count');
    const { key } = await makeKey(server, []);
    const res = await fetch(snapshot, {
      headers: { authorization: `Bearer ${key}`, origin: 'https://castle.example' },
    });
    assert.equal(res.status, 200);
    const { office, can, manage } = (await res.json()) as { office: Office; can: string[]; manage: string };
    assert.deepEqual(can, ['see']);
    assert.equal(manage, '/manage');
    assert.ok(office.employees.length > 0);
    assert.equal(office.choices, undefined);
    const preflight = await fetch(snapshot, {
      method: 'OPTIONS',
      headers: { origin: 'https://castle.example' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'authorization');
  });
});

test('an office key opens nothing but the protocol', async () => {
  await withServer(DEMO, async (server) => {
    const { key } = await makeKey(server, ['read', 'assign']);
    for (const [method, path] of [
      ['GET', '/api/state'],
      ['GET', '/api/offices'],
      ['POST', '/api/offices'],
      ['PATCH', '/api/employees/ceo'],
      ['GET', '/api/config/export'],
      ['POST', '/api/tasks'],
    ]) {
      const headers = { authorization: `Bearer ${key}`, cookie: `aq_session=${key}; aq_device=${key}` };
      const res = await fetch(server.base + path, { method, headers });
      assert.equal(res.status, 401, `${method} ${path}`);
    }
    // Even with the owner's cookie a page from elsewhere stays out of /api.
    const foreign = await fetch(`${server.base}/api/state`, {
      headers: { cookie: `aq_session=${server.token}`, origin: 'http://localhost:5500' },
    });
    assert.equal(foreign.status, 403);
  });
});

test('the picture holds what an office needs and nothing private', async () => {
  await withServer(DEMO, async (server) => {
    const state = (await (await server.api('/api/state')).json()) as {
      employees: { id: string; name: string; departmentId: string }[];
      departments: { id: string }[];
    };
    const [first, second] = state.employees;
    await post(
      server,
      `/api/employees/${first.id}`,
      { instructions: 'SECRET-HABIT', dailyTaskCap: 7 },
      'PATCH',
    );
    await post(server, '/api/models', {
      name: 'Own brain',
      adapter: 'openai-compatible',
      model: 'm',
      endpoint: 'http://127.0.0.1:9/SECRET-ADDRESS',
      apiKeyEnv: 'SECRET_KEY_NAME',
    });
    const { key } = await makeKey(server, ['read']);
    const guest = new TestOffice(server.base);
    await guest.hello(key);
    const text = JSON.stringify(guest.office);
    for (const secret of [
      'SECRET-HABIT',
      'SECRET-ADDRESS',
      'SECRET_KEY_NAME',
      'workspace',
      'cliSessions',
      'audit',
    ]) {
      assert.ok(!text.includes(secret), secret);
    }
    const seen = guest.office!.employees.find((e) => e.id === first.id)!;
    assert.equal(seen.today.limit, 7);
    assert.equal(guest.office!.company.demo, true);
    assert.equal(guest.office!.employees.length, state.employees.length);
    assert.ok(!JSON.stringify(await guest.ask('employee.get', { employeeId: first.id })).includes('SECRET'));

    // Confidential work: that it is there, never what it is.
    await post(server, '/api/tasks', {
      title: 'Buy the rival HUSH',
      prompt: 'HUSH details',
      employeeId: second.id,
      confidential: true,
    });
    const work = await guest.until('the confidential work', () => {
      const who = guest.office!.employees.find((e) => e.id === second.id)!;
      return who.lastWork;
    });
    assert.equal(work.title, null);
    assert.equal(work.confidential, true);
    const card = await guest.ask('task.get', { taskId: work.taskId });
    assert.equal(card.text, null);
    assert.equal(card.result, null);
    assert.equal((await guest.ask('task.find', { text: 'HUSH' })).total, 0, 'a search does not tell either');
    assert.ok(!JSON.stringify(await guest.ask('notices.list')).includes('HUSH'));
    assert.ok(!JSON.stringify(await guest.ask('employee.get', { employeeId: second.id })).includes('HUSH'));
    assert.ok(!JSON.stringify(guest.messages).includes('HUSH'), 'in no message at all');

    const own = new TestOffice(server.base, ownCookie(server));
    await own.hello();
    const mine = own.office!.employees.find((e) => e.id === second.id)!.lastWork!;
    assert.equal(mine.title, 'Buy the rival HUSH', 'the owner sees the title in the own office');
    assert.equal(
      (await own.ask('task.get', { taskId: work.taskId })).result,
      null,
      'the text stays on /manage',
    );
    guest.close();
    own.close();
  });
});

test('abilities: see alone, read, assign; and only own tasks', async () => {
  await withServer(DEMO, async (server) => {
    const see = await makeKey(server, [], 'Lamp');
    const giver = await makeKey(server, ['assign'], 'Castle');
    const other = await makeKey(server, ['assign'], 'Ship');
    const lamp = new TestOffice(server.base);
    const castle = new TestOffice(server.base);
    const ship = new TestOffice(server.base);
    await lamp.hello(see.key);
    assert.deepEqual((await castle.hello(giver.key)).can, ['see', 'assign']);
    await ship.hello(other.key);
    const employeeId = castle.office!.employees[0].id;

    for (const name of [
      'employee.get',
      'task.assign',
      'task.find',
      'task.cancel',
      'notices.list',
      'look.set',
    ]) {
      assert.equal((await lamp.ask(name, {})).refused, 'not_allowed', name);
    }
    assert.equal((await castle.ask('task.find', {})).refused, 'not_allowed');
    assert.equal((await castle.ask('look.set', { lighting: 'night' })).refused, 'not_allowed');
    assert.equal((await castle.ask('notices.read', { all: true })).refused, 'not_allowed');

    // Nothing that only the owner decides, and no unknown field.
    for (const extra of [
      { outward: false },
      { brainId: 'mock' },
      { importance: 'critical' },
      { maxRounds: 20 },
      { overLimitOnce: true },
      { thenEmployeeIds: [] },
    ]) {
      const answer = await castle.ask('task.assign', { employeeId, text: 'Hi', ...extra });
      assert.equal(answer.refused, 'not_allowed', JSON.stringify(extra));
    }
    assert.equal((await castle.ask('task.assign', { employeeId, text: 'Hi', prio: 1 })).refused, 'invalid');
    assert.equal((await castle.ask('task.assign', { employeeId, text: '  ' })).refused, 'invalid');
    assert.equal(
      (await castle.ask('task.assign', { employeeId: 'nobody', text: 'Hi' })).refused,
      'not_found',
    );

    const card = await castle.ask('task.assign', { employeeId, text: 'Say hello\nin two lines' });
    assert.equal(card.title, 'Say hello');
    const taskId = card.taskId as string;
    const done = await castle.until('the work to finish', () => {
      const { lastWork } = castle.office!.employees.find((e) => e.id === employeeId)!;
      return lastWork?.taskId === taskId ? lastWork : null;
    });
    assert.equal(done.state, 'done');
    const answer = await castle.ask('task.get', { taskId });
    assert.ok(String(answer.result).length > 0);
    assert.equal(answer.pretend, true, 'demo answers say so');
    assert.equal((await ship.ask('task.get', { taskId })).refused, 'not_found');
    assert.equal((await ship.ask('task.cancel', { taskId })).refused, 'not_found');
    assert.equal((await lamp.ask('task.get', { taskId })).refused, 'not_found');

    const state = (await (await server.api('/api/state')).json()) as {
      tasks: { id: string; givenByOffice?: { name: string } }[];
      audit: { detail: string }[];
    };
    assert.equal(state.tasks.find((t) => t.id === taskId)?.givenByOffice?.name, 'Castle');
    assert.ok(state.audit.some((entry) => entry.detail.includes('from the office "Castle"')));
    for (const office of [lamp, castle, ship]) office.close();
  });
});

test('an order with a ref is given once, and the office finds its own work again', async () => {
  await withServer(DEMO, async (server) => {
    const castle = await makeKey(server, ['assign'], 'Castle');
    const ship = await makeKey(server, ['assign'], 'Ship');
    const see = await makeKey(server, ['read'], 'Lamp');
    const first = new TestOffice(server.base);
    await first.hello(castle.key);
    assert.deepEqual(first.office!.yourTasks, []);
    const employeeId = first.office!.employees[0].id;
    const order = { employeeId, text: 'Count the boats', ref: 'order-1' };
    const card = await first.ask('task.assign', order);
    first.close();

    const again = new TestOffice(server.base);
    await again.hello(castle.key);
    assert.equal((await again.ask('task.assign', order)).taskId, card.taskId);
    assert.equal((await again.ask('task.assign', { ...order, ref: 'x'.repeat(101) })).refused, 'invalid');
    const done = await again.until('the end of it', () =>
      again.office!.yourTasks!.find((t) => t.state === 'done'),
    );
    assert.equal(done.ref, 'order-1');
    assert.equal(done.employeeId, employeeId);
    assert.equal(again.office!.yourTasks!.length, 1);
    assert.equal((await again.ask('task.assign', order)).taskId, card.taskId, 'also when it is finished');

    // Another office may use the same words; it neither sees nor gets this task.
    const other = new TestOffice(server.base);
    await other.hello(ship.key);
    assert.deepEqual(other.office!.yourTasks, []);
    assert.notEqual((await other.ask('task.assign', order)).taskId, card.taskId);
    const lamp = new TestOffice(server.base);
    await lamp.hello(see.key);
    assert.equal(lamp.office!.yourTasks, undefined);
    for (const office of [again, other, lamp]) office.close();
  });
});

test('taking a key back ends that office at once, and no other', async () => {
  await withServer(DEMO, async (server) => {
    const gone = await makeKey(server, ['read'], 'Gone');
    const stays = await makeKey(server, [], 'Stays');
    const a = new TestOffice(server.base);
    const b = new TestOffice(server.base);
    await a.hello(gone.key);
    await b.hello(stays.key);
    const list = async () =>
      ((await (await server.api('/api/offices')).json()) as { offices: { id: string; connected: boolean }[] })
        .offices;
    assert.ok((await list()).every((office) => office.connected));

    assert.ok((await server.api(`/api/offices/${gone.id}`, { method: 'DELETE' })).ok);
    await a.until('the close', () => a.closeCode);
    assert.equal(a.closeCode, 4401);
    assert.equal(b.closeCode, null);
    const again = new TestOffice(server.base);
    await again.opened();
    again.sendRaw(JSON.stringify({ type: 'hello', protocol: 1, key: gone.key }));
    await again.until('the refusal', () => again.closeCode);
    assert.equal(again.closeCode, 4401);
    assert.deepEqual(
      (await list()).map((office) => office.id),
      [stays.id],
    );
    b.close();
  });
});

test('keys are kept as hashes, stay out of the backup, and are for the owner only', async () => {
  await withServer(DEMO, async (server) => {
    const { key } = await makeKey(server, ['read']);
    const file = join(server.dataDir, 'office-keys.json');
    assert.ok(existsSync(file));
    assert.ok(!readFileSync(file, 'utf8').includes(key));
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    const backup = await (await server.api('/api/config/export')).text();
    assert.ok(!backup.includes('aqo_') && !backup.includes('My castle'));
    const listed = await (await server.api('/api/offices')).text();
    assert.ok(!listed.includes('secretHash') && !listed.includes(key));

    const bad = await server.api('/api/offices', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ name: 'X', abilities: ['direct'] }),
    });
    assert.equal(bad.status, 400, 'nobody can hand out what only the own office has');

    const { code } = (await post(server, '/api/pairing/start', {})) as { code: string };
    const claim = await fetch(`${server.base}/api/pairing/claim`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ code, deviceName: 'Phone' }),
    });
    const cookie = claim.headers.get('set-cookie')!.split(';')[0];
    for (const [method, path] of [
      ['GET', '/api/offices'],
      ['POST', '/api/offices'],
      ['DELETE', '/api/offices/x'],
    ]) {
      const res = await fetch(server.base + path, {
        method,
        headers: { cookie, ...(method === 'POST' ? json : {}) },
        body: method === 'POST' ? JSON.stringify({ name: 'X' }) : undefined,
      });
      assert.equal(res.status, 403, `${method} ${path}`);
    }

    // The paired phone opens the office with its own sign-in.
    const phone = new TestOffice(server.base, { cookie, origin: server.base });
    assert.ok((await phone.hello()).can.includes('direct'));
    const employeeId = phone.office!.employees[0].id;
    const over = await phone.ask('task.assign', { employeeId, text: 'Hi', overLimitOnce: true });
    assert.equal(over.refused, 'not_allowed');
    const { devices } = (await (await server.api('/api/pairing/devices')).json()) as {
      devices: { id: string }[];
    };
    await server.api(`/api/pairing/devices/${devices[0].id}`, { method: 'DELETE' });
    await phone.until('the close', () => phone.closeCode);
    assert.equal(phone.closeCode, 4401);
  });
});

test('the own office does what the office did before: forms, look, designs, bell', async () => {
  await withServer(DEMO, async (server) => {
    const own = new TestOffice(server.base, ownCookie(server));
    await own.hello();
    const [one, two] = own.office!.employees;
    assert.ok(own.office!.choices!.brains.length > 0);
    assert.deepEqual(
      own.office!.choices!.importance.map((i) => i.id),
      ['routine', 'important', 'critical'],
    );

    const sent = await own.ask('task.assign', {
      employeeId: one.id,
      text: 'Write to the client',
      outward: true,
      brainId: null,
      thenEmployeeIds: [two.id],
      importance: 'routine',
      maxRounds: 3,
    });
    assert.equal(sent.outward, true);
    await own.until('the draft', () => own.office!.counts.waitingForOwner === 1);
    const waiting = own.office!.employees.find((e) => e.id === one.id)!;
    assert.equal(waiting.waitingForOwner, 1);
    assert.equal(waiting.work?.state, 'waiting_approval');
    assert.equal((await own.ask('task.cancel', { taskId: sent.taskId })).state, 'closed');

    assert.equal((await own.ask('look.set', { lighting: 'night' })).lighting, 'night');
    await own.until('the new look', () => own.office!.look.lighting === 'night');
    assert.equal((await own.ask('look.set', { lighting: 'noon' })).refused, 'invalid');
    assert.equal((await own.ask('look.set', {})).refused, 'invalid');
    const saved = (await own.ask('look.saveDesign', { name: 'Night' })) as { designs: { id: string }[] };
    assert.equal(saved.designs.length, 1);
    assert.equal((await own.ask('look.saveDesign', { name: 'night' })).refused, 'exists');
    await own.ask('look.saveDesign', { name: 'night', replace: true });
    const left = (await own.ask('look.deleteDesign', { id: saved.designs[0].id })) as { designs: unknown[] };
    assert.equal(left.designs.length, 0);

    await own.ask('task.assign', { employeeId: two.id, text: 'Quick one' });
    await own.until('the end of it', () => own.office!.employees.find((e) => e.id === two.id)!.lastWork);
    const bell = (await own.ask('notices.list')) as { unread: number };
    assert.ok(bell.unread > 0);
    assert.equal((await own.ask('notices.read', { all: true })).unread, 0);
    own.close();
  });
});

test('a picture comes only when there is something new to see', async () => {
  await withServer(DEMO, async (server) => {
    const { key } = await makeKey(server, []);
    const office = new TestOffice(server.base);
    await office.hello(key);
    const pictures = () => office.messages.filter((m) => m.type === 'office').length;
    const before = pictures();
    const employee = office.office!.employees[0];
    // Instructions are not in the picture, so nobody is told.
    await post(server, `/api/employees/${employee.id}`, { instructions: 'Be brief' }, 'PATCH');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(pictures(), before);
    const { revision } = office.office!;
    await post(server, `/api/employees/${employee.id}`, { title: 'Wizard' }, 'PATCH');
    await office.until('the new title', () => office.office!.employees.some((e) => e.title === 'Wizard'));
    assert.ok(office.office!.revision > revision);
    office.close();
  });
});

test('an office that runs wild is slowed down, not the company', async () => {
  await withServer(DEMO, async (server) => {
    const { key } = await makeKey(server, ['assign']);
    const office = new TestOffice(server.base);
    await office.hello(key);
    const answers = await Promise.all(
      Array.from({ length: 40 }, () => office.ask('task.cancel', { taskId: 'x' })),
    );
    const codes = answers.map((a) => a.refused);
    assert.ok(codes.includes('too_many') && codes.includes('not_found'));
    assert.equal(office.closeCode, null);

    const more = [];
    for (let i = 0; i < 3; i++) {
      const next = new TestOffice(server.base);
      await next.hello(key);
      more.push(next);
    }
    const fifth = new TestOffice(server.base);
    await fifth.opened();
    fifth.sendRaw(JSON.stringify({ type: 'hello', protocol: 1, key }));
    await fifth.until('the refusal', () => fifth.closeCode);
    assert.equal(fifth.closeCode, 4429);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    office.sendRaw(
      JSON.stringify({ type: 'request', id: 'big', do: 'task.assign', with: { text: 'x'.repeat(200_000) } }),
    );
    await office.until('the close', () => office.closeCode);
    assert.equal(office.closeCode, 4400);
    for (const next of more) next.close();
  });
});

test(
  'both pages are served: the office at /, management at /manage',
  { skip: !existsSync('dist/manage.html') },
  async () => {
    await withServer(DEMO, async (server) => {
      const page = async (path: string) => (await fetch(server.base + path)).text();
      const office = await page('/');
      const manage = await page('/manage');
      assert.notEqual(office, manage);
      assert.match(manage, /manage your AI company/);
      assert.equal(await page('/manage/'), manage);
      assert.equal(await page('/anything'), office);
    });
  },
);
