import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AnyOwl, type AnyOwlDeps } from '../server/ai/anyowl.js';
import type { RunInput } from '../server/ai/types.js';
import type { AdapterKind } from '../shared/types.js';
import type { AppConfig } from '../server/config.js';
import { StandInOwl } from './stand-in-owl.js';

/** The office's side of AnyOwl, against a stand-in that keeps its protocol. */

async function world(t: TestContext, deps: AnyOwlDeps = {}, linked = true) {
  const owl = await new StandInOwl().start();
  t.after(() => owl.stop());
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'aq-anyowl-')));
  const work = join(dataDir, 'work');
  mkdirSync(work);
  const config = { dataDir, workspaces: [work], adapters: {} } as unknown as AppConfig;
  const ai = new AnyOwl({ home: () => owl.home, find: () => null, ...deps });
  ai.bind(config);
  owl.rights = { ...owl.rights, folders: [{ path: work, write: true }] };
  const allow = async () => {
    await ai.connect();
    owl.answer = 'yes';
    await until(async () => (await ai.status()).state === 'ready');
  };
  if (linked) await allow();
  const input = (more: Partial<RunInput> = {}): RunInput => ({
    adapter: 'claude-code',
    model: '',
    prompt: 'Do the thing',
    cwd: work,
    phase: 'execute',
    employeeName: 'Finn',
    taskId: 'task-1',
    sessionEligible: true,
    ...more,
  });
  return { owl, ai, config, work, dataDir, input, allow };
}

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('it never happened');
}

test('connecting: the person is shown the code, and the token is for this person alone', async (t) => {
  const { owl, ai, work, dataDir, allow } = await world(t, {}, false);
  assert.equal((await ai.status()).state, 'unlinked');
  const asked = await ai.connect();
  assert.equal(asked.state, 'asking');
  assert.deepEqual(asked.asked, { check: 'K7M2', opened: true });
  await ai.connect();
  assert.equal(owl.connects.length, 1, 'pressing twice asks once');
  await allow();
  const needs = owl.connects[0].body.needs as Record<string, unknown>;
  assert.deepEqual(needs.folders, [{ path: work, write: true }]);
  assert.equal(needs.commands, 'ask_or_box', 'commands wait for the person unless they choose otherwise');
  const file = join(dataDir, 'anyowl-token');
  assert.equal(readFileSync(file, 'utf8').trim(), owl.token);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('connecting: a no is a no, and can be asked again', async (t) => {
  const { owl, ai } = await world(t, {}, false);
  await ai.connect();
  owl.answer = 'no';
  await until(async () => (await ai.status()).state === 'unlinked');
  assert.equal((await ai.status()).refused, true);
});

test('a program that only stands on the port gets no token', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.announce('another secret');
  assert.equal((await ai.status()).state, 'missing');
  const result = await ai.run(input());
  assert.equal(result.ok, false);
  assert.equal(owl.asked.length, 0);
});

test('AnyOwl is not there: said plainly, with what to do, and certain that nothing ran', async (t) => {
  const { owl, ai, input } = await world(t);
  await owl.stop();
  const result = await ai.run(input());
  assert.equal(result.ok, false);
  assert.equal(result.spawned, false);
  assert.match(result.error!, /AnyOwl is not on this computer.*Install it from https:\/\/github\.com/s);
  assert.equal((await ai.status()).state, 'missing');
});

test('AnyOwl is installed but not running: the office starts it', async (t) => {
  const { owl, ai, input } = await world(t, {
    find: () => '/somewhere/anyowl',
    start: async () => owl.announce(),
  });
  owl.announce('it is another one now');
  const result = await ai.run(input());
  assert.equal(result.ok, true, result.error ?? '');
});

test('AnyOwl cannot be started: the reason is shown', async (t) => {
  const { owl, ai, input } = await world(t, {
    find: () => '/somewhere/anyowl',
    start: async () => {
      throw new Error('it ended with code 3');
    },
  });
  await owl.stop();
  const result = await ai.run(input());
  assert.match(result.error!, /could not be started: it ended with code 3/);
  assert.equal((await ai.status()).state, 'stopped');
});

test('not connected: the task says where to press', async (t) => {
  const { ai, input } = await world(t, {}, false);
  const result = await ai.run(input());
  assert.match(result.error!, /press Connect to AnyOwl/);
  assert.equal(result.spawned, false);
});

test('a task may work in its folder; what answered is written down', async (t) => {
  const { owl, ai, input, work } = await world(t);
  owl.play = (_q, say) => {
    say({ type: 'start' });
    say({ type: 'done', text: ' Done. \n', name: 'Claude', modelName: 'Opus 5.6', conversation: 'c_1' });
  };
  const result = await ai.run(input({ model: 'opus', timeoutMs: 90_000 }));
  assert.equal(result.ok, true);
  assert.equal(result.output, 'Done.');
  assert.equal(result.ranAs, 'Claude · Opus 5.6');
  assert.deepEqual(result.session, { status: 'active', sessionId: 'c_1', established: true });
  const q = owl.asked[0];
  assert.equal(q.ai, 'claude');
  assert.equal(q.model, 'opus');
  assert.equal(q.folder, work);
  assert.equal(q.write, true);
  assert.equal(q.commands, true);
  assert.equal(q.remember, true);
  assert.equal(q.minutes, 2, 'whole minutes, never fewer than asked');
});

test('the Test button says what AnyOwl says, and asks the AI nothing', async (t) => {
  const { owl, ai } = await world(t);
  assert.equal((await ai.test('claude-code', 'Claude Code')).ok, true);
  const codex = await ai.test('codex', 'Codex');
  assert.equal(codex.ok, false);
  assert.match(codex.message, /not ready in AnyOwl/);
  owl.paused = true;
  assert.match((await ai.test('claude-code', 'Claude Code')).message, /Press Resume/);
  await ai.disconnect();
  const none = await ai.test('claude-code', 'Claude Code');
  assert.equal(none.ok, false);
  assert.match(none.message, /Press Connect to AnyOwl/);
  assert.equal(owl.asked.length, 0);
});

test('commands and web are asked for only as far as the person allowed them', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.rights = { ...owl.rights, commands: 'no', web: false };
  await ai.run(input());
  assert.equal(owl.asked[0].commands, false);
  assert.equal(owl.asked[0].web, false);
});

test('connected tools are for approved and ordinary work, where the person is asked', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.ai = [{ id: 'claude', name: 'Claude', ready: true, can: { connected: true } }];
  const connected = async (more = {}) => {
    await ai.run(input(more));
    return owl.asked.at(-1)!.connected;
  };
  owl.rights = { ...owl.rights, commands: 'ask_or_box' };
  assert.equal(await connected(), true);
  assert.equal(await connected({ phase: 'draft' }), undefined);
  assert.equal(await connected({ adapter: 'codex' }), undefined);
  owl.rights = { ...owl.rights, commands: 'box' };
  assert.equal(await connected(), undefined);
  // Another AI, chosen by the person, has no such tools: it does the rest.
  owl.rights = { ...owl.rights, commands: 'ask' };
  owl.play = (q, say) =>
    q.connected ? say({ type: 'error', code: 'cannot' }) : say({ type: 'done', text: 'ok' });
  assert.equal((await ai.run(input())).ok, true);
});

test('a draft without a folder is told that it sees no files', async (t) => {
  const { owl, ai, input, config, work } = await world(t);
  const last = () => owl.asked.at(-1)!;
  const blind = () => last().folder === undefined && /You see no files/.test(String(last().text));
  // Kept away from the files on purpose, it is not told about them.
  await ai.run(input({ phase: 'draft', emptyFolder: true }));
  assert.equal(last().folder, undefined);
  assert.equal(last().text, 'Do the thing');
  // The office's own settings hold keys.
  config.configPath = join(work, 'config.local.json');
  await ai.run(input({ phase: 'draft' }));
  assert.ok(blind());
  config.configPath = undefined;
  // An AI that cannot be held to reading writes from the words alone.
  owl.play = (q, say) =>
    q.folder
      ? say({ type: 'error', code: 'cannot', message: 'The AI for this app cannot do that.' })
      : say({ type: 'done', text: 'Dear customer' });
  const result = await ai.run(input({ phase: 'draft', adapter: 'codex' }));
  assert.equal(result.output, 'Dear customer');
  assert.ok(blind());
  // An approved action is never cut down like that.
  const act = await ai.run(input({ adapter: 'codex' }));
  assert.equal(act.ok, false);
  assert.equal(act.spawned, false);
});

test('a draft never asks for a right to act, and never enters the conversation', async (t) => {
  const { owl, ai, input, work } = await world(t);
  owl.rights = { ...owl.rights, commands: 'yes' };
  for (const adapter of ['claude-code', 'codex'] as const) {
    const result = await ai.run(input({ adapter, phase: 'draft', sessionAgentId: 'c_1' }));
    assert.equal(result.ok, true);
    assert.equal(result.session, undefined);
  }
  for (const q of owl.asked) {
    assert.equal(q.folder, work, 'it may read there');
    assert.equal(q.text, 'Do the thing');
    for (const right of ['write', 'commands', 'web']) assert.ok(!q[right], `${String(q.ai)}: ${right}`);
    assert.equal(q.after, undefined);
    assert.equal(q.remember, undefined);
  }
});

test('confidential work: nothing of it is in what AnyOwl lists', async (t) => {
  const { owl, ai, input } = await world(t);
  const waits: (string | null)[] = [];
  owl.play = (_q, say) => {
    say({ type: 'waiting', what: 'Bash: send the salary list' });
    say({ type: 'done', text: 'ok' });
  };
  await ai.run(input({ confidential: true, onWaiting: (w) => waits.push(w) }));
  assert.equal(owl.asked[0].private, true);
  assert.equal(owl.asked[0].only, true, 'no other AI gets it');
  assert.equal(owl.asked[0].title, 'Finn: confidential task');
  assert.deepEqual(waits, ['', null]);
});

test('waiting for the person is told, and that it goes on', async (t) => {
  const { owl, ai, input } = await world(t);
  const waits: (string | null)[] = [];
  owl.play = (_q, say) => {
    say({ type: 'start' });
    say({ type: 'waiting', what: 'Bash: npm test' });
    say({ type: 'doing', what: 'Bash: npm test', ok: true });
    say({ type: 'done', text: 'ok' });
  };
  await ai.run(input({ onWaiting: (w) => waits.push(w) }));
  assert.deepEqual(waits, ['Bash: npm test', null]);
});

test('the next task goes on with the conversation; a lost one begins anew', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.play = (q, say) =>
    q.after === 'c_lost'
      ? say({ type: 'error', code: 'not_found', message: 'This does not exist any more.' })
      : say({ type: 'done', text: 'ok', conversation: String(q.after ?? 'c_new') });
  const on = await ai.run(input({ sessionAgentId: 'c_1' }));
  assert.equal(on.session?.sessionId, 'c_1');
  const anew = await ai.run(input({ sessionAgentId: 'c_lost' }));
  assert.equal(anew.ok, true);
  assert.equal(anew.session?.sessionId, 'c_new');
  assert.equal(owl.asked.at(-1)!.remember, true);
  // From 0.4.1: a conversation of that time is not even asked for.
  await ai.run(input({ sessionAgentId: '7d9f2c1e-0000-4000-8000-000000000000' }));
  assert.equal(owl.asked.at(-1)!.after, undefined);
  assert.equal(owl.asked.at(-1)!.remember, true);
});

test('stopping: comes back when AnyOwl says that nothing runs any more', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.play = (_q, say) => say({ type: 'start' });
  const run = ai.run(input());
  await until(() => owl.asked.length === 1);
  assert.equal(await ai.cancel('task-1'), 1);
  const result = await run;
  assert.equal(result.ok, false);
  assert.match(result.error!, /Stopped by the boss/);
  assert.deepEqual(owl.stopped, [owl.asked[0].id]);
  assert.equal(await ai.cancel('task-1'), 0, 'nothing left to stop');
});

test('stopped after it was asked: nobody may say that nothing ran', async (t) => {
  const { owl, ai, input } = await world(t);
  // AnyOwl has not said a word about the question yet.
  owl.play = () => undefined;
  const run = ai.run(input());
  await until(() => owl.asked.length === 1);
  await ai.cancelAll();
  const result = await run;
  assert.equal(result.ok, false);
  assert.equal(result.spawned, true, 'the approval must not come back as if nothing was sent');
});

test('stopped before it was asked: it is never asked', async (t) => {
  const { owl, ai, input } = await world(t);
  const run = ai.run(input());
  assert.equal(await ai.cancel('task-1'), 1);
  const result = await run;
  assert.equal(owl.asked.length, 0);
  assert.equal(result.spawned, false);
  assert.match(result.error!, /Stopped by the boss/);
});

test('stopped on the page of AnyOwl: no other AI goes on with it', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.play = (_q, say) => {
    say({ type: 'start' });
    say({ type: 'error', code: 'stopped', message: 'The question was stopped.' });
  };
  const result = await ai.run(input());
  assert.equal(result.stopped, true);
  assert.equal(result.spawned, true);
});

test('a failure does not end a conversation, and is not tried again', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.play = (_q, say) => say({ type: 'error', code: 'ai_failed', message: 'The AI could not answer.' });
  const failed = await ai.run(input({ sessionAgentId: 'c_1' }));
  assert.equal(failed.ok, false);
  assert.equal(failed.session, undefined, 'the next task goes on with it');
  assert.equal(owl.asked.length, 1, 'and nothing is asked twice');
});

const LOOSE = { id: 'opencode', name: 'OpenCode', ready: true, can: { folders: true, commands: ['yes'] } };
const COPILOT = {
  id: 'copilot',
  name: 'GitHub Copilot',
  ready: true,
  can: { folders: true, commands: ['no', 'yes'] },
};

test('every command without asking is asked for by name, and only for an AI in use here', async (t) => {
  const { owl, ai } = await world(t, {}, false);
  const used: AdapterKind[] = ['claude-code', 'copilot'];
  ai.bindUses(() => used);
  await ai.connect();
  assert.equal('commandsFor' in (owl.connects[0].body.needs as object), false);
  owl.answer = 'yes';
  await until(async () => (await ai.status()).state === 'ready');
  // The person begins to use OpenCode: the office says what is missing and asks for that.
  used.push('opencode');
  assert.deepEqual((await ai.status()).missingCommands, [], 'not on this computer: nothing to ask for');
  owl.ai.push(LOOSE);
  assert.deepEqual((await ai.status()).missingCommands, ['OpenCode']);
  const said = await ai.test('opencode', 'OpenCode');
  assert.equal(said.ok, false);
  assert.match(said.message, /Press Ask in AnyOwl/);
  await ai.connect();
  const needs = owl.connects[1].body.needs as Record<string, unknown>;
  assert.equal(needs.commands, 'ask_or_box', 'the others go on asking');
  assert.deepEqual(needs.commandsFor, { opencode: 'yes' });
  owl.rights = { ...owl.rights, commandsFor: { opencode: 'yes' } };
  assert.deepEqual((await ai.status()).missingCommands, []);
  assert.equal((await ai.test('opencode', 'OpenCode')).ok, true);
});

test('OpenCode works in a folder only with every command allowed, and drafts without one', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.ai.push(LOOSE);
  const no = await ai.run(input({ adapter: 'opencode' }));
  assert.equal(no.spawned, false);
  assert.equal(no.stopped, true, 'no fallback takes its work over');
  assert.match(no.error!, /OpenCode can work in a folder only if .*Ask in AnyOwl/s);
  assert.equal(owl.asked.length, 0);
  owl.rights = { ...owl.rights, commandsFor: { opencode: 'yes' } };
  await ai.run(input({ adapter: 'opencode', model: 'company/llama', confidential: true }));
  const own = owl.asked.at(-1)!;
  assert.equal(own.commands, true);
  assert.deepEqual([own.ai, own.model, own.only], ['opencode', 'company/llama', true]);
  // The right that OpenCode has is not one for a draft.
  await ai.run(input({ adapter: 'opencode', phase: 'draft' }));
  const draft = owl.asked.at(-1)!;
  for (const field of ['folder', 'write', 'commands', 'web']) assert.equal(draft[field], undefined, field);
  assert.match(String(draft.text), /You see no files/);
});

test('Copilot cannot ask: it works on the files alone, unless the person allows it every command', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.ai.push(COPILOT);
  await ai.run(input({ adapter: 'copilot' }));
  assert.equal(owl.asked.at(-1)!.commands, false);
  assert.equal(owl.asked.at(-1)!.write, true);
  assert.equal(owl.asked.at(-1)!.web, false, 'and it cannot search the web, so it is not asked to');
  owl.rights = { ...owl.rights, commandsFor: { copilot: 'yes' } };
  await ai.run(input({ adapter: 'copilot' }));
  assert.equal(owl.asked.at(-1)!.commands, true);
  // One that may run nothing is held to that, whatever the others may.
  owl.rights = { ...owl.rights, commandsFor: { claude: 'no' } };
  await ai.run(input());
  assert.equal(owl.asked.at(-1)!.commands, false);
});

test('a broken line: the same question is looked up, never asked twice', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.play = async (_q, say, line) => {
    say({ type: 'start' });
    await new Promise((r) => setTimeout(r, 50));
    line.destroy();
    say({ type: 'done', text: 'Sent once' });
  };
  const result = await ai.run(input());
  assert.equal(result.output, 'Sent once');
  assert.equal(owl.asked.length, 1);
});

test('AnyOwl was started anew in the middle: failed, and it may have acted', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.play = async (_q, say, line) => {
    say({ type: 'start' });
    await new Promise((r) => setTimeout(r, 50));
    owl.forgetQuestions();
    line.destroy();
  };
  const result = await ai.run(input());
  assert.equal(result.ok, false);
  assert.equal(result.spawned, true);
  assert.equal(owl.asked.length, 1, 'what it was told to do may be done already');
});

test('errors: AnyOwl\u2019s own words reach the person, and only real proof marks a service', async (t) => {
  const { owl, ai, input } = await world(t);
  const run = async (code: string, started = false) => {
    owl.play = (_q, say) => {
      if (started) say({ type: 'start' });
      say({ type: 'error', code, message: 'What happened.', fix: 'What to do.' });
    };
    return ai.run(input());
  };
  const limit = await run('limit_used_up', true);
  assert.equal(limit.error, 'What happened. What to do.');
  assert.equal(limit.failureKind, 'quota');
  assert.equal((await run('not_signed_in')).failureKind, 'auth');
  const daily = await run('daily_limit');
  assert.equal(daily.failureKind, undefined, 'a limit the person set says nothing about the AI');
  assert.equal(daily.spawned, false);
  assert.equal((await run('ai_failed')).spawned, true, 'not certain, so never "nothing was sent"');
});

test('an empty answer is not a success', async (t) => {
  const { owl, ai, input } = await world(t);
  owl.play = (_q, say) => say({ type: 'done', text: '  ' });
  const result = await ai.run(input());
  assert.equal(result.ok, false);
  assert.match(result.error!, /without giving an answer/);
});

test('disconnected on AnyOwl\u2019s page: the token goes, and the office says so', async (t) => {
  const { owl, ai, input, dataDir } = await world(t);
  owl.token = 'owl_other';
  const result = await ai.run(input());
  assert.match(result.error!, /no longer connected to AnyOwl/);
  assert.equal(existsSync(join(dataDir, 'anyowl-token')), false);
  assert.equal((await ai.status()).state, 'unlinked');
});

test('status: a folder that is not allowed, a pause, and no AI are all named', async (t) => {
  const { owl, ai, config, dataDir } = await world(t);
  const other = join(dataDir, 'other');
  mkdirSync(other);
  config.workspaces.push(other, join(other, 'inside'));
  assert.deepEqual((await ai.status()).missingFolders, [other]);
  owl.paused = true;
  assert.equal((await ai.status()).state, 'paused');
  owl.paused = false;
  owl.ai = [{ id: 'claude', name: 'Claude', ready: false }];
  assert.equal((await ai.status()).state, 'no-ai');
  // Asking for more is asked as the app that is connected already.
  await ai.connect();
  assert.equal(owl.connects.at(-1)!.token, owl.token);
});

test('a start of the office ends what a crashed one left running', async (t) => {
  const { owl, ai } = await world(t);
  await ai.start();
  assert.deepEqual(owl.stopped, ['all']);
});
