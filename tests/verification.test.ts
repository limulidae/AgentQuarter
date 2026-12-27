import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { continueTask, createTask } from '../server/dispatch.js';
import { parseReview } from '../server/adapters.js';
import { employeeUsage } from '../server/budget.js';
import { Store } from '../server/store.js';
import {
  DEFAULT_VERIFICATION_POLICY,
  hasEvidenceSection,
  normalizeVerificationPolicy,
  reviewerCandidates,
} from '../shared/verification.js';
import type { AppConfig } from '../server/config.js';
import { startTestServer } from './server-harness.js';

function makeStore(): { store: Store; config: AppConfig } {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-verification-'));
  const store = new Store(dataDir);
  const config: AppConfig = {
    port: 0,
    token: 'test-token',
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
  return { store, config };
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Scripted brain answering from a queue through real dispatch. */
async function scriptedBrain(
  store: Store,
  employeeIds: string[],
  replies: string[],
  options: { limited?: boolean } = {},
): Promise<{ prompts: string[]; endpoint: string; close: () => Promise<void> }> {
  const prompts: string[] = [];
  const queue = [...replies];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      try {
        const parsed = JSON.parse(raw) as { messages?: { content?: string }[] };
        prompts.push(parsed.messages?.[0]?.content ?? '');
      } catch {
        prompts.push('');
      }
      const body = queue.shift() ?? complete('done\nEvidence: checked the stub reply queue');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: body } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  store.state.models.push({
    id: 'scripted',
    name: 'Scripted brain',
    adapter: 'openai-compatible',
    model: 'stub',
    internal: true,
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    ...(options.limited ? { capabilityTier: 'limited' as const } : {}),
  });
  for (const id of employeeIds) {
    const employee = store.state.employees.find((e) => e.id === id)!;
    employee.defaultModelId = 'scripted';
    employee.allowedModelIds = ['scripted'];
    employee.fallbackModelIds = [];
  }
  return {
    prompts,
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const complete = (text: string) => `${text}\nAQ_STATUS: {"status":"complete","nextStep":""}`;
const approve = (reason = 'evidence links check out') =>
  `Checked it.\nAQ_REVIEW: {"verdict":"approve","reason":${JSON.stringify(reason)}}\nAQ_STATUS: {"status":"complete","nextStep":""}`;
const reject = (reason: string) =>
  `Not yet.\nAQ_REVIEW: {"verdict":"reject","reason":${JSON.stringify(reason)}}\nAQ_STATUS: {"status":"complete","nextStep":""}`;

test('policy defaults, normalization, evidence section, reviewer candidates, verdict parsing', () => {
  assert.equal(DEFAULT_VERIFICATION_POLICY.enabled, true);
  assert.equal(DEFAULT_VERIFICATION_POLICY.tiers.routine.reviewerRequired, false);
  assert.equal(DEFAULT_VERIFICATION_POLICY.tiers.important.evidenceRequired, true);
  assert.equal(DEFAULT_VERIFICATION_POLICY.tiers.important.reviewerRequired, true);
  assert.equal(DEFAULT_VERIFICATION_POLICY.tiers.critical.maxRounds, 8);
  // Absent policy = defaults; a string "false" never flips a gate.
  assert.deepEqual(normalizeVerificationPolicy(undefined), DEFAULT_VERIFICATION_POLICY);
  const repaired = normalizeVerificationPolicy({
    enabled: 'false',
    tiers: { important: { evidenceRequired: 'false', reviewerMode: 'bogus', maxRounds: 99 } },
  });
  assert.equal(repaired.enabled, true, 'only boolean false disables');
  assert.equal(repaired.tiers.important.evidenceRequired, true);
  assert.equal(repaired.tiers.important.reviewerMode, 'auto');
  assert.equal(repaired.tiers.important.maxRounds, 20, 'clamped to ceiling');

  assert.equal(hasEvidenceSection('Answer.\nEvidence: https://example.com/menu checked today'), true);
  assert.equal(hasEvidenceSection('答案。\n證據：查了官網菜單，今日有供應'), true);
  assert.equal(hasEvidenceSection('Answer with a link https://example.com but no section'), false);
  assert.equal(hasEvidenceSection('Answer.\nEvidence: none'), false);
  assert.equal(hasEvidenceSection('Answer.\nEvidence:\n'), false);
  assert.equal(hasEvidenceSection('## Evidence\n- tests/verification.test.ts: all green'), true);

  const author = { id: 'a', name: 'A', departmentId: 'd', managerId: 'm', isLead: false };
  const people = [
    author,
    { id: 'm', name: 'M', departmentId: 'd', managerId: null, isLead: true },
    { id: 'r', name: 'R', departmentId: 'x', managerId: null, isLead: true },
  ];
  assert.deepEqual(
    reviewerCandidates('auto', null, author, people).map((e) => e.id),
    ['m', 'r'],
  );
  assert.deepEqual(reviewerCandidates('employee', 'a', author, people), [], 'never self-review');

  assert.equal(parseReview(approve()).verdict, 'approve');
  assert.equal(parseReview(reject('no source')).verdict, 'reject');
  assert.equal(parseReview(complete('looks fine')).verdict, null, 'no verdict is not approval');
  assert.equal(
    parseReview(`${approve()}\nAQ_REVIEW: {"verdict":"reject","reason":"x"}`).verdict,
    null,
    'duplicated verdict is ambiguous',
  );
});

test('evidence missing loops back to author, then reviewer approves and only then done', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2', 'eng-lead'],
    [
      complete('The place serves lu rou fan today.'),
      complete('The place serves lu rou fan today.\nEvidence: checked the menu page and opening hours'),
      approve(),
    ],
  );
  try {
    const task = createTask(store, config, {
      title: 'Important lunch research',
      prompt: 'Find a Neihu place serving lu rou fan today.',
      employeeId: 'eng-2',
      tier: 'important',
    });
    assert.equal(task.verification?.evidenceRequired, true);
    assert.equal(task.verification?.reviewerRequired, true);
    await waitFor(() => task.status === 'done', 'verified done');
    assert.equal(brain.prompts.length, 3, 'author, author again, reviewer');
    assert.ok(brain.prompts[0].includes('[Evidence required]'), 'prompt teaches evidence');
    assert.ok(brain.prompts[1].includes('no Evidence section'), 'plain bounce reason fed back');
    assert.ok(brain.prompts[2].includes('[Verification review]'), 'reviewer prompt');
    assert.ok(brain.prompts[2].includes('Evidence: checked the menu page'), 'submitted work fenced in');
    assert.ok(String(task.result).includes('Evidence: checked'), 'author result kept, not reviewer text');
    assert.equal(task.employeeId, 'eng-2', 'assignee returns to author');
    assert.equal(task.verification?.state, 'approved');
    assert.equal(task.verification?.reviewerName, 'Evan', 'auto reviewer is the manager');
    const notes = (task.thread ?? []).filter((m) => m.kind === 'verification');
    assert.ok(notes.length >= 3, 'thread shows bounce, handoff, approval');
    assert.equal(employeeUsage(store.state, 'eng-2'), 2, 'author rounds counted');
    assert.equal(employeeUsage(store.state, 'eng-lead'), 1, 'review counted against reviewer');
    assert.ok(store.state.audit.some((a) => a.action === 'task.verification_evidence_missing'));
    assert.ok(store.state.audit.some((a) => a.action === 'task.verification_approved'));
  } finally {
    await brain.close();
  }
});

test('reviewer reject sends work back with reason; second submission approves', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2', 'eng-lead'],
    [
      complete('Answer v1.\nEvidence: one blog post from last year'),
      reject('evidence is a year old; check today’s menu'),
      complete('Answer v2.\nEvidence: today’s menu page and a phone-hours listing'),
      approve('fresh evidence checks out'),
    ],
  );
  try {
    const task = createTask(store, config, {
      title: 'Critical check',
      prompt: 'Check it properly.',
      employeeId: 'eng-2',
      tier: 'critical',
    });
    assert.equal(task.continuation?.maxRounds, 8, 'critical tier round cap applies');
    await waitFor(() => task.status === 'done', 'done after reject cycle');
    assert.equal(brain.prompts.length, 4);
    assert.ok(brain.prompts[2].includes('rejected this critical work'), 'reject reason fed back');
    assert.ok(brain.prompts[2].includes('year old'));
    assert.ok(String(task.result).includes('Answer v2'));
    assert.equal(task.verification?.reviewAttempts, 2);
    assert.ok(store.state.audit.some((a) => a.action === 'task.verification_rejected'));
  } finally {
    await brain.close();
  }
});

test('policy off and routine tier keep the old behavior exactly', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2'],
    [complete('plain answer'), complete('critical but off')],
  );
  try {
    const routine = createTask(store, config, {
      title: 'routine',
      prompt: 'routine',
      employeeId: 'eng-2',
    });
    await waitFor(() => routine.status === 'done', 'routine done in one round');
    assert.equal(routine.verification?.state, 'not_required');
    assert.equal(routine.thread, undefined, 'no verification thread clutter');

    store.state.verificationPolicy = { ...DEFAULT_VERIFICATION_POLICY, enabled: false };
    const critical = createTask(store, config, {
      title: 'critical but policy off',
      prompt: 'x',
      employeeId: 'eng-2',
      tier: 'critical',
    });
    await waitFor(() => critical.status === 'done', 'policy off done without gate');
    assert.equal(critical.verification?.state, 'not_required');
    assert.equal(brain.prompts.length, 2, 'no reviewer runs');
  } finally {
    await brain.close();
  }
});

test('limited brain upgrades routine work to evidence + reviewer', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2', 'eng-lead'],
    [complete('weak answer\nEvidence: checked the source file directly'), approve()],
    { limited: true },
  );
  // Reviewer on a standard brain (same stub): a limited reviewer
  // would be skipped for a stronger candidate by design.
  store.state.models.push({
    id: 'scripted-strong',
    name: 'Scripted strong brain',
    adapter: 'openai-compatible',
    model: 'stub',
    internal: true,
    endpoint: brain.endpoint,
  });
  const reviewer = store.state.employees.find((e) => e.id === 'eng-lead')!;
  reviewer.defaultModelId = 'scripted-strong';
  reviewer.allowedModelIds = ['scripted-strong'];
  try {
    const task = createTask(store, config, {
      title: 'routine on a weak brain',
      prompt: 'x',
      employeeId: 'eng-2',
    });
    assert.equal(task.verification?.limitedBrainUpgrade, true);
    assert.equal(task.verification?.reviewerRequired, true);
    await waitFor(() => task.status === 'done', 'weak-brain work verified');
    assert.equal(brain.prompts.length, 2, 'author plus reviewer');
    assert.equal(task.verification?.state, 'approved');
  } finally {
    await brain.close();
  }
});

test('unreadable verdict re-asks reviewer; budget stop parks and Continue resumes', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2', 'eng-lead'],
    [
      complete('no evidence here'),
      complete('fixed\nEvidence: checked the official page just now'),
      complete('looks fine to me'),
      approve(),
    ],
  );
  try {
    store.state.employees.find((e) => e.id === 'eng-2')!.dailyTaskCap = 1;
    const task = createTask(store, config, {
      title: 'important, capped author',
      prompt: 'x',
      employeeId: 'eng-2',
      tier: 'important',
    });
    await waitFor(() => task.status === 'needs_attention', 'budget parks evidence bounce');
    assert.notEqual(task.status, 'done');
    assert.ok(String(task.error).includes('Daily limit reached'));
    assert.ok(String(task.error).includes('no Evidence section'));
    continueTask(store, config, task.id, { budgetOverrideOnce: true });
    await waitFor(() => task.status === 'done', 'continued through review');
    assert.equal(brain.prompts.length, 4, 'author, author, reviewer, reviewer re-ask');
    assert.ok(brain.prompts[3].includes('no readable approve/reject verdict'));
    assert.equal(task.verification?.reviewAttempts, 2);
  } finally {
    await brain.close();
  }
});

test('named reviewer who is the author refuses dispatch plainly', async () => {
  const { store, config } = makeStore();
  store.state.verificationPolicy = normalizeVerificationPolicy({
    enabled: true,
    tiers: {
      important: {
        evidenceRequired: true,
        reviewerRequired: true,
        reviewerMode: 'employee',
        reviewerEmployeeId: 'eng-2',
        maxRounds: null,
      },
    },
  });
  assert.throws(
    () =>
      createTask(store, config, {
        title: 'self review',
        prompt: 'x',
        employeeId: 'eng-2',
        tier: 'important',
      }),
    /nobody verifies their own work/,
  );
});

test('settings route validates strictly and dispatch carries the tier', async () => {
  const server = await startTestServer();
  try {
    const bad = await server.api('/api/settings/verification', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: 'false', tiers: {} }),
    });
    assert.equal(bad.status, 400, 'string false refused');
    const policy = normalizeVerificationPolicy({
      enabled: true,
      tiers: {
        important: {
          evidenceRequired: true,
          reviewerRequired: true,
          reviewerMode: 'employee',
          reviewerEmployeeId: 'rev-lead',
          maxRounds: 6,
        },
      },
    });
    const ok = await server.api('/api/settings/verification', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(policy),
    });
    assert.equal(ok.status, 200);
    const badTier = await server.api('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x', employeeId: 'eng-2', tier: 'urgent' }),
    });
    assert.equal(badTier.status, 400, 'unknown tier refused');
    const created = await server.api('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'important demo', prompt: 'x', employeeId: 'eng-2', tier: 'important' }),
    });
    assert.equal(created.status, 200);
    const task = (await created.json()) as {
      tier: string;
      verification: { reviewerMode: string; policyReviewerEmployeeId: string };
      continuation: { maxRounds: number };
    };
    assert.equal(task.tier, 'important');
    assert.equal(task.verification.policyReviewerEmployeeId, 'rev-lead');
    assert.equal(task.continuation.maxRounds, 6, 'tier round cap from settings');
  } finally {
    server.close();
  }
});
