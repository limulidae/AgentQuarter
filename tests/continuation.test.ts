import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { cancelTask, continueTask, createTask, decideApproval } from '../server/dispatch.js';
import { buildPrompt, parseContinuation, parseExecuteReport, parseHandoff } from '../server/adapters.js';
import { employeeUsage } from '../server/budget.js';
import { Store } from '../server/store.js';
import { localQuarterd } from '../server/quarterdManager.js';
import { QuarterdDaemon } from '../quarterd/daemon.js';
import { deriveScreenContent } from '../shared/walk.js';
import type { AppConfig } from '../server/config.js';
import type { Task } from '../shared/types.js';

function makeStore(): { store: Store; config: AppConfig; dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-continuation-'));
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
  return { store, config, dataDir };
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * Scripted brain: an OpenAI-compatible stub answering from a queue,
 * so incomplete → incomplete → complete chains run end to end
 * through the real dispatch path (no mock-adapter test hook).
 */
interface ScriptedBrain {
  prompts: string[];
  close: () => Promise<void>;
}

async function scriptedBrain(
  store: Store,
  employeeIds: string[],
  replies: (string | { delayMs: number; body: string })[],
): Promise<ScriptedBrain> {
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
      const next = queue.shift() ?? 'done\nAQ_STATUS: {"status":"complete","nextStep":""}';
      const body = typeof next === 'string' ? next : next.body;
      const delayMs = typeof next === 'string' ? 0 : next.delayMs;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: body } }] }));
      }, delayMs);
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
  });
  for (const id of employeeIds) {
    const employee = store.state.employees.find((e) => e.id === id)!;
    employee.defaultModelId = 'scripted';
    employee.allowedModelIds = ['scripted'];
    employee.fallbackModelIds = [];
  }
  return {
    prompts,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// The outward test runs a stand-in CLI through quarterd; stop the
// daemon this file spawned so the test process can exit.
after(async () => {
  await localQuarterd.shutdown().catch(() => undefined);
});

const incomplete = (text: string, nextStep: string) =>
  `${text}\nAQ_STATUS: {"status":"incomplete","nextStep":${JSON.stringify(nextStep)}}`;
const complete = (text: string) => `${text}\nAQ_STATUS: {"status":"complete","nextStep":""}`;

test('AQ_STATUS parsing: complete, incomplete, missing, quoted, invalid, duplicate', () => {
  assert.deepEqual(parseContinuation(complete('found it')), {
    status: 'complete',
    nextStep: '',
    markerFound: true,
    invalid: false,
    cleaned: 'found it',
  });
  const inc = parseContinuation(incomplete('two places, checking menus', 'check today’s menu'));
  assert.equal(inc.status, 'incomplete');
  assert.equal(inc.nextStep, 'check today’s menu');
  assert.equal(inc.cleaned, 'two places, checking menus');
  // Missing marker = complete (backward compat for older brains).
  const missing = parseContinuation('plain answer, no marker');
  assert.equal(missing.status, 'complete');
  assert.equal(missing.markerFound, false);
  // Marker quoted mid-output with text after it is content, not a verdict.
  const quoted = parseContinuation(
    'The page said:\nAQ_STATUS: {"status":"incomplete","nextStep":"x"}\nAnyway, here is the answer.',
  );
  assert.equal(quoted.status, 'complete');
  assert.equal(quoted.markerFound, false);
  // Unreadable / ambiguous trailing markers are never read as complete.
  for (const bad of [
    'work\nAQ_STATUS: not json',
    'work\nAQ_STATUS: {"status":"maybe"}',
    'work\nAQ_STATUS: {"status":"complete"}\nAQ_STATUS: {"status":"incomplete","nextStep":"more"}',
  ]) {
    const parsed = parseContinuation(bad);
    assert.equal(parsed.status, 'incomplete', bad);
    assert.equal(parsed.invalid, true, bad);
    assert.ok(parsed.nextStep.length > 0, bad);
  }
  // Aliases and case are forgiven; canonical form is what prompts teach.
  assert.equal(
    parseContinuation('x\nAQ_STATUS: {"status":"INCOMPLETE","next_step":"keep going"}').nextStep,
    'keep going',
  );
  assert.equal(parseContinuation('x\nAQ_STATUS: {"status":"done"}').status, 'complete');
  // Marker block order: handoff, result, status-last all parse.
  const outward =
    'sent\nAQ_HANDOFF: {"to":"Rhea","note":"fyi"}\nAQ_RESULT: {"performed":true,"evidence":"id 1"}\nAQ_STATUS: {"status":"incomplete","nextStep":"send the follow-up"}';
  assert.equal(parseExecuteReport(outward).performed, true);
  assert.equal(parseContinuation(outward).status, 'incomplete');
  assert.equal(parseHandoff(parseContinuation(outward).cleaned)?.to, 'Rhea');
});

test('incomplete → incomplete → complete: same task, thread rounds, budget counts each round', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2'],
    [
      incomplete('Found two Neihu places; menus not checked yet.', 'Check which serves lu rou fan today'),
      incomplete('One serves it today; verifying opening hours.', 'Verify opening hours'),
      complete('Go to the second place — lu rou fan today, open until 21:00.'),
    ],
  );
  try {
    const task = createTask(store, config, {
      title: 'Neihu lu rou fan',
      prompt: 'Find a Neihu restaurant serving lu rou fan today.',
      employeeId: 'eng-2',
    });
    assert.equal(task.continuation?.maxRounds, 5, 'company default is 5 rounds');
    await waitFor(() => task.status === 'done', 'loop to complete');
    assert.equal(brain.prompts.length, 3, 'three real rounds ran');
    assert.ok(brain.prompts[0].includes('AQ_STATUS:'), 'prompt teaches the marker');
    assert.ok(brain.prompts[1].includes('round 2 of at most 5'));
    assert.ok(brain.prompts[1].includes('Check which serves lu rou fan today'));
    assert.ok(brain.prompts[1].includes('Found two Neihu places'), 'partial result carried over');
    assert.ok(brain.prompts[2].includes('round 3 of at most 5'));
    assert.equal(task.continuation?.round, 3);
    assert.deepEqual(
      task.continuation?.rounds.map((r) => r.status),
      ['incomplete', 'incomplete', 'complete'],
    );
    assert.ok(!String(task.result).includes('AQ_STATUS'), 'marker stripped from result');
    const roundEntries = (task.thread ?? []).filter((m) => m.kind === 'round');
    assert.equal(roundEntries.length, 3, 'thread shows every round');
    assert.ok(roundEntries[0].message.includes('Round 1 of 5 — incomplete'));
    assert.ok(roundEntries[0].message.includes('Next step: Check which serves lu rou fan today'));
    assert.equal(employeeUsage(store.state, 'eng-2'), 3, 'each round counted once');
    assert.equal(store.state.audit.filter((a) => a.action === 'task.continuation').length, 2);
  } finally {
    await brain.close();
  }
});

test('round cap stops honestly in needs_attention; boss Continue finishes it', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2'],
    [
      incomplete('partial one', 'step two'),
      incomplete('partial two', 'step three'),
      complete('finally done'),
    ],
  );
  try {
    const task = createTask(store, config, {
      title: 'long job',
      prompt: 'long job',
      employeeId: 'eng-2',
      maxRounds: 2,
    });
    await waitFor(() => task.status === 'needs_attention', 'cap stop');
    assert.notEqual(task.status, 'done');
    assert.equal(task.result, 'partial two', 'final partial result preserved');
    assert.equal(task.continuation?.nextStep, 'step three');
    assert.ok(String(task.error).includes('round limit (2 of 2)'));
    assert.ok(String(task.error).includes('Next step: step three'));
    assert.equal(brain.prompts.length, 2, 'no round past the cap');
    continueTask(store, config, task.id, { extraRounds: 1 });
    await waitFor(() => task.status === 'done', 'continued to done');
    assert.equal(task.continuation?.round, 3);
    assert.equal(task.continuation?.maxRounds, 3);
    assert.equal(task.result, 'finally done');
  } finally {
    await brain.close();
  }
});

test('cancel mid-loop stops after the running round; cancel of stopped task closes it', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2'],
    [
      incomplete('partial one', 'step two'),
      { delayMs: 400, body: incomplete('partial two', 'step three') },
      complete('must never run'),
    ],
  );
  try {
    const task = createTask(store, config, {
      title: 'long job',
      prompt: 'long job',
      employeeId: 'eng-2',
    });
    await waitFor(() => brain.prompts.length === 2 && task.status === 'running', 'round 2 running');
    cancelTask(store, task.id);
    assert.equal(task.continuation?.stopRequested, true);
    await waitFor(() => task.status === 'needs_attention', 'loop stopped');
    assert.equal(brain.prompts.length, 2, 'no further round after cancel');
    assert.equal(task.result, 'partial two');
    assert.ok(String(task.error).includes('You stopped this after round 2 of 5'));
    cancelTask(store, task.id);
    assert.equal(task.status, 'closed');
    assert.equal(task.result, 'partial two', 'partial preserved after cancel');
  } finally {
    await brain.close();
  }
});

test('daily budget cap stops the loop honestly; override continues', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2'],
    [
      incomplete('partial one', 'step two'),
      incomplete('partial two', 'step three'),
      complete('done after override'),
    ],
  );
  try {
    store.state.employees.find((e) => e.id === 'eng-2')!.dailyTaskCap = 2;
    const task = createTask(store, config, {
      title: 'long job',
      prompt: 'long job',
      employeeId: 'eng-2',
    });
    await waitFor(() => task.status === 'needs_attention', 'budget stop');
    assert.equal(brain.prompts.length, 2, 'budget refused round 3 before dispatch');
    assert.ok(String(task.error).includes('Daily limit reached'));
    assert.ok(String(task.error).includes('still incomplete'));
    assert.equal(task.result, 'partial two');
    assert.throws(() => continueTask(store, config, task.id), /Daily limit reached/);
    assert.equal(task.status, 'needs_attention', 'refused continue changes nothing');
    continueTask(store, config, task.id, { budgetOverrideOnce: true });
    await waitFor(() => task.status === 'done', 'override continue done');
    assert.equal(employeeUsage(store.state, 'eng-2'), 3, 'override round still counted');
  } finally {
    await brain.close();
  }
});

test('continuation before handoff: incomplete handoff fires only after complete', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2', 'rev-lead'],
    [
      `${incomplete('fix drafted, tests still running', 'wait for tests')}\n`.replace(
        '\nAQ_STATUS',
        '\nAQ_HANDOFF: {"to":"Rhea","note":"please review the fix"}\nAQ_STATUS',
      ),
      complete('fix done, tests green'),
      complete('reviewed, looks good'),
    ],
  );
  try {
    const task = createTask(store, config, {
      title: 'fix bug',
      prompt: 'fix bug',
      employeeId: 'eng-2',
    });
    await waitFor(
      () => store.state.tasks.some((t) => t.employeeId === 'rev-lead' && t.status === 'done'),
      'handoff child done',
    );
    assert.equal(task.status, 'done');
    const child = store.state.tasks.find((t) => t.employeeId === 'rev-lead')!;
    assert.equal(child.handoffNote, 'please review the fix');
    assert.equal(brain.prompts.length, 3, 'round 1, round 2, then the colleague');
  } finally {
    await brain.close();
  }
});

test('outward: draft loops before approval; execute-incomplete drafts again for fresh approval', async () => {
  const { store, config, dataDir } = makeStore();
  // Stand-in CLI answering per invocation count.
  const counter = join(dataDir, 'count.txt');
  const cli = join(dataDir, 'fake-claude.mjs');
  writeFileSync(
    cli,
    `import { readFileSync, writeFileSync } from 'node:fs';
let n = 0;
try { n = Number(readFileSync(${JSON.stringify(counter)}, 'utf8')) || 0; } catch {}
writeFileSync(${JSON.stringify(counter)}, String(n + 1));
const replies = [
  'checking the mailing list first\\nAQ_STATUS: {"status":"incomplete","nextStep":"confirm recipients"}',
  'Dear team, summary attached.\\nAQ_STATUS: {"status":"complete","nextStep":""}',
  'sent the first mail\\nAQ_RESULT: {"performed":true,"evidence":"msg 1"}\\nAQ_STATUS: {"status":"incomplete","nextStep":"send the follow-up mail"}',
  'Dear team, follow-up attached.\\nAQ_STATUS: {"status":"complete","nextStep":""}',
  'sent the follow-up\\nAQ_RESULT: {"performed":true,"evidence":"msg 2"}\\nAQ_STATUS: {"status":"complete","nextStep":""}',
];
console.log(replies[Math.min(n, replies.length - 1)]);
`,
  );
  chmodSync(cli, 0o755);
  // Shell wrapper: quarterd appends CLI flags (--model, session)
  // that node itself would reject; the wrapper ignores them.
  const wrapper = join(dataDir, 'fake-claude');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${cli}\n`);
  chmodSync(wrapper, 0o755);
  config.adapters = {
    'claude-code': { command: wrapper, args: ['{prompt}'], timeoutMs: 10000 },
  };
  const employee = store.state.employees.find((e) => e.id === 'eng-2')!;
  employee.defaultModelId = 'claude-opus';
  employee.allowedModelIds = ['claude-opus'];
  employee.fallbackModelIds = [];
  const task: Task = createTask(store, config, {
    title: 'Mail the team',
    prompt: 'Mail the team the summary, then a follow-up.',
    employeeId: 'eng-2',
    outward: true,
  });
  // Round 1 draft incomplete → round 2 draft complete → approval.
  await waitFor(() => task.status === 'awaiting_approval', 'draft ready after 2 rounds');
  assert.equal(task.draft, 'Dear team, summary attached.');
  assert.equal(task.continuation?.round, 2);
  decideApproval(store, config, task.id, true);
  // Execute performed but incomplete → back to draft, fresh approval.
  await waitFor(
    () => task.status === 'awaiting_approval' && task.phase === 'draft' && task.continuation?.round === 3,
    'second draft awaiting fresh approval',
  );
  assert.equal(task.draft, 'Dear team, follow-up attached.');
  assert.ok(String(task.result).includes('sent the first mail'), 'partial execute result preserved');
  assert.equal(store.state.approvals.filter((a) => a.taskId === task.id && a.status === 'pending').length, 1);
  decideApproval(store, config, task.id, true);
  await waitFor(() => task.status === 'done', 'outward loop done');
  assert.ok(String(task.result).includes('sent the follow-up'));
});

test('monitor shows round x/y and stopped state; prompt carries continuation context', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2'],
    [incomplete('partial', 'next thing'), incomplete('partial two', 'next thing two')],
  );
  try {
    const task = createTask(store, config, {
      title: 'Neihu lu rou fan',
      prompt: 'find it',
      employeeId: 'eng-2',
      maxRounds: 2,
    });
    await waitFor(() => task.status === 'needs_attention', 'stopped');
    const employee = store.state.employees.find((e) => e.id === 'eng-2')!;
    const screen = deriveScreenContent({ employee, task, locale: 'en' });
    assert.equal(screen.kind, 'error');
    assert.equal(screen.headline, 'Stopped — needs you');
    assert.ok(screen.subline.includes('Round 2/2'));
    const zh = deriveScreenContent({ employee, task, locale: 'zh-TW' });
    assert.ok(zh.subline.includes('第 2/2 輪'));
    // Confidential monitor: round shows, title/next step never do.
    task.confidential = true;
    const secret = deriveScreenContent({ employee, task, locale: 'en' });
    assert.equal(secret.headline, 'Confidential work');
    assert.ok(secret.subline.includes('Round 2/2'));
    assert.ok(!secret.subline.includes('lu rou'));
    const prompt = buildPrompt(employee, task);
    assert.ok(prompt.includes('Continuation — round 2 of at most 2'));
  } finally {
    await brain.close();
  }
});

test('company default rounds and per-task clamp', async () => {
  const { store, config } = makeStore();
  store.state.defaultMaxRounds = 3;
  const brain = await scriptedBrain(store, ['eng-2'], [complete('a'), complete('b')]);
  try {
    const a = createTask(store, config, { title: 'a', prompt: 'a', employeeId: 'eng-2' });
    assert.equal(a.continuation?.maxRounds, 3, 'company default applies');
    const b = createTask(store, config, {
      title: 'b',
      prompt: 'b',
      employeeId: 'eng-2',
      maxRounds: 99,
    });
    assert.equal(b.continuation?.maxRounds, 20, 'hard ceiling clamps');
    await waitFor(() => a.status === 'done' && b.status === 'done', 'both done');
    assert.equal(a.thread, undefined, 'one-round complete task has no thread clutter');
  } finally {
    await brain.close();
  }
});

test('quarterd mechanics: verdict + host count, cap refusal, cancel refusal, Continue round allowed', async () => {
  const { dataDir } = makeStore();
  const daemon = new QuarterdDaemon({ dataDir, forceLocalOnly: true, log: () => undefined });
  const task = (round: number, maxRounds: number, cancelKey = 'task-mech') => ({
    type: 'task' as const,
    taskId: cancelKey,
    brain: 'demo',
    prompt: 'check menus\nAQ_STATUS: {"status":"incomplete","nextStep":"quoted in prompt, not a verdict"}',
    continuation: { round, maxRounds, cancelKey },
  });
  // Demo brain echoes the prompt; the quoted marker is mid-output
  // content, so the verdict is complete-by-absence, counted once.
  const first = await daemon.execute('demo', task(1, 2), 'local');
  assert.equal(first.ok, true);
  assert.equal(first.continuation?.roundsRun, 1);
  assert.equal(first.continuation?.round, 1);
  assert.equal(first.continuation?.maxRounds, 2);
  const second = await daemon.execute('demo', task(2, 2), 'local');
  assert.equal(second.continuation?.roundsRun, 2, 'host counts every executed round');
  // Past the policy cap: refused before anything runs.
  const pastCap = await daemon.execute('demo', task(3, 2), 'local');
  assert.equal(pastCap.ok, false);
  assert.match(String(pastCap.error), /past this task's limit of 2 rounds/);
  assert.equal(pastCap.continuation, undefined, 'refused round is not counted');
  // Cancelled key: same/lower round refused, higher (boss Continue) allowed.
  await daemon.cancelTask('task-mech', { atRound: 2, kill: false });
  const cancelled = await daemon.execute('demo', task(2, 5), 'local');
  assert.equal(cancelled.ok, false);
  assert.match(String(cancelled.error), /cancelled/);
  const continued = await daemon.execute('demo', task(3, 5), 'local');
  assert.equal(continued.ok, true, 'a higher round after Continue is not blocked');
  assert.equal(continued.continuation?.roundsRun, 3);
  // Malformed policy never runs.
  const malformed = await daemon.execute(
    'demo',
    { ...task(1, 2), continuation: { round: 0, maxRounds: 2 } as never },
    'local',
  );
  assert.equal(malformed.ok, false);
  assert.match(String(malformed.error), /Malformed continuation policy/);
});

test('verification hold: important complete claim is held for evidence + reviewer, not done', async () => {
  const { store, config } = makeStore();
  const brain = await scriptedBrain(
    store,
    ['eng-2', 'eng-lead'],
    [
      // Author claims complete with no Evidence section: bounced.
      complete('The restaurant serves lu rou fan today.'),
      // Author adds evidence: held for the reviewer, still not done.
      complete(
        'The restaurant serves lu rou fan today.\nEvidence:\n- Menu page checked today lists lu rou fan.\n- Opening hours page shows open until 21:00.',
      ),
      // Reviewer approves: only now may it finish.
      'Checked both cited pages; they support the claim.\nAQ_REVIEW: {"verdict":"approve","reason":"menu and hours evidence checked"}\nAQ_STATUS: {"status":"complete","nextStep":""}',
    ],
  );
  try {
    const task = createTask(store, config, {
      title: 'Verify lu rou fan',
      prompt: 'Find a Neihu restaurant serving lu rou fan today, with proof.',
      employeeId: 'eng-2',
      tier: 'important',
    });
    assert.equal(task.verification?.evidenceRequired, true);
    assert.equal(task.verification?.reviewerRequired, true);
    await waitFor(() => task.status === 'done', 'verified done');
    assert.equal(brain.prompts.length, 3, 'author, author rework, reviewer');
    assert.ok(brain.prompts[1].includes('Verification feedback'), 'missing evidence bounced to author');
    assert.ok(brain.prompts[2].includes('[Verification review]'), 'reviewer run is a review, not a redo');
    assert.equal(task.verification?.state, 'approved');
    assert.ok(String(task.result).includes('Evidence:'), "author's submitted result is what finishes");
    assert.ok(!String(task.result).includes('AQ_REVIEW'), 'reviewer text never becomes the result');
  } finally {
    await brain.close();
  }
});
