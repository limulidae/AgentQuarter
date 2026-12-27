import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sanitizeImport } from '../server/import.js';
import { DEPARTMENT_SPEC, EMPLOYEE_SPEC, parseBody } from '../server/validate.js';

/**
 * Round 37 (can-it-be-better): hand-made departments/employees all
 * landed on the same slate colour and isLead had no UI (seed and the
 * AI architect only); the command palette's service items only
 * switched tabs instead of opening the picker preselected; and the
 * live org routes + backup import accepted any string as a colour
 * (url(...), gradients) while the architect already required
 * #rrggbb.
 */

test('org routes refuse non-hex colours and normalise case', () => {
  for (const spec of [DEPARTMENT_SPEC, EMPLOYEE_SPEC]) {
    const ok = parseBody({ color: '#A26769' }, spec, { partial: true, what: 'x' });
    assert.ok(!('error' in ok));
    assert.equal(ok.value.color, '#a26769');
    for (const bad of ['red', '#fff', 'url(https://evil.example/x)', 'linear-gradient(red,blue)', 42]) {
      const refused = parseBody({ color: bad }, spec, { partial: true, what: 'x' });
      assert.ok('error' in refused, `color ${String(bad)} must be refused`);
    }
  }
});

test('backup import resets non-hex colours and names the adjustment', () => {
  const clean = sanitizeImport(
    {
      departments: [{ id: 'd1', name: 'Ops', floor: 1, color: 'url(https://evil.example/x)' }],
      employees: [
        {
          id: 'e1',
          name: 'Ada',
          title: 'Lead',
          departmentId: 'd1',
          color: 'expression(alert(1))',
          defaultModelId: 'mock',
          allowedModelIds: ['mock'],
        },
      ],
      models: [{ id: 'mock', name: 'Demo', adapter: 'mock', model: 'mock' }],
    },
    new Map(),
  );
  assert.ok(!('error' in clean), JSON.stringify(clean));
  assert.equal(clean.departments[0].color, '#577590');
  assert.equal(clean.employees[0].color, '#577590');
  assert.equal(clean.adjustments.filter((a) => a.includes('color was not #rrggbb')).length, 2);
});

test('palette service items open the picker preselected; forms expose colour + lead', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  const services = readFileSync('src/Services.tsx', 'utf8');
  // Palette carries the service id through the one-shot panel action.
  assert.match(app, /onAction\('add-service', undefined, def\.id\)/);
  assert.match(app, /panelAction=\{paired \? null : panelAction\}/);
  assert.match(services, /openPicker\(panelAction\.serviceId as ServiceId \| undefined\)/);
  // Both forms render swatches; the employee form also toggles lead,
  // and both payloads carry the fields the server already accepted.
  assert.equal(app.match(/<ColorSwatches/g)?.length, 2);
  assert.match(app, /t\.leadToggle/);
  assert.match(app, /color,\n\s+isLead,/);
  // New entries start on an unused palette colour, not all slate.
  assert.match(app, /nextSwatch\(state\.departments\.map/);
  assert.match(app, /nextSwatch\(state\.employees\.map/);
  // EN + zh parity for the new strings.
  assert.match(readFileSync('src/i18n.ts', 'utf8'), /colorLabel: 'Colour'/);
  assert.match(readFileSync('src/i18n-zh.ts', 'utf8'), /colorLabel: '顏色'/);
});

import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { createTask } from '../server/dispatch.js';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import { parseQuarterdTask } from '../quarterd/protocol.js';
import { startTestServer } from './server-harness.js';

test('quarterd tunnel refuses flag-shaped model names', () => {
  const base = { type: 'task', taskId: 't1', brain: 'claude-code', prompt: 'hi' };
  assert.ok(parseQuarterdTask({ ...base, model: 'claude-sonnet-4-5' }));
  assert.equal(parseQuarterdTask({ ...base, model: '--dangerously-skip-permissions' }), null);
  assert.equal(parseQuarterdTask({ ...base, model: '  --model' }), null);
  assert.equal(parseQuarterdTask({ ...base, model: 'bad\nname' }), null);
});

test('paired device cannot restructure org, weaken policy, or override budget', async () => {
  const server = await startTestServer();
  try {
    const start = await server.api('/api/pairing/start', { method: 'POST', body: '{}' });
    const { code } = (await start.json()) as { code: string };
    const claim = await fetch(`${server.base}/api/pairing/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'Phone' }),
    });
    assert.equal(claim.status, 200);
    const cookie = (claim.headers.get('set-cookie') ?? '').split(';')[0];
    const call = (path: string, method: string, body: unknown = {}) =>
      fetch(`${server.base}${path}`, {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    for (const [path, method] of [
      ['/api/departments', 'POST'],
      ['/api/departments/dept-eng', 'PATCH'],
      ['/api/departments/dept-eng', 'DELETE'],
      ['/api/employees', 'POST'],
      ['/api/employees/eng-2', 'PATCH'],
      ['/api/employees/eng-2', 'DELETE'],
      ['/api/settings/verification', 'POST'],
      ['/api/settings/continuation', 'POST'],
      ['/api/services/default-brain', 'POST'],
    ] as const) {
      const res = await call(path, method);
      assert.equal(res.status, 403, `${method} ${path}`);
    }
    const override = await call('/api/tasks', 'POST', {
      title: 'x',
      prompt: 'y',
      employeeId: 'eng-2',
      budgetOverrideOnce: true,
    });
    assert.equal(override.status, 403, 'budget override is master-only');
    // Everyday powers stay: read state, dispatch within the limit.
    const state = await fetch(`${server.base}/api/state`, { headers: { cookie } });
    assert.equal(state.status, 200);
  } finally {
    server.close();
  }
});

test('a mock reviewer cannot verify real work; the gate parks honestly', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-r37-review-'));
  const store = new Store(dataDir);
  const config: AppConfig = {
    port: 0,
    token: 'test',
    dataDir,
    workspaces: [join(dataDir, 'workspaces')],
    adapters: {},
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
  };
  const srv = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: 'Done.\nEvidence: checked the stub\nAQ_STATUS: {"status":"complete","nextStep":""}',
              },
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  try {
    store.state.models.push({
      id: 'scripted',
      name: 'Scripted brain',
      adapter: 'openai-compatible',
      model: 'stub',
      internal: true,
      endpoint: `http://127.0.0.1:${port}/v1`,
    });
    const author = store.state.employees.find((e) => e.id === 'eng-2')!;
    author.defaultModelId = 'scripted';
    author.allowedModelIds = ['scripted'];
    author.fallbackModelIds = [];
    // Every possible reviewer runs only on demo.
    for (const e of store.state.employees) {
      if (e.id === 'eng-2') continue;
      e.defaultModelId = 'mock';
      e.allowedModelIds = ['mock'];
      e.fallbackModelIds = [];
    }
    const task = createTask(store, config, {
      title: 'Important real work',
      prompt: 'Do it.',
      employeeId: 'eng-2',
      tier: 'important',
    });
    const deadline = Date.now() + 10000;
    while (task.status !== 'needs_attention' && task.status !== 'done' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(task.status, 'needs_attention', 'mock verdict must not finish real work');
    assert.match(task.error ?? '', /real, full-strength brain/);
    assert.notEqual(task.verification?.state, 'approved');
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});
