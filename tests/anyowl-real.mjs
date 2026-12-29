/**
 * The office with the real AnyOwl and the real AI programs, whose
 * companies are played by a stand-in (not in the default test suite):
 *
 *   ANYOWL_EXE=… STANDIN_EXE=… node tests/anyowl-real.mjs
 *
 * Both are built from https://github.com/limulidae/AnyOwl with
 * `go build -o … .` and `go build -o … ./test/standin`. No account is
 * used and nothing is asked of a company. Claude Code has to be
 * installed; Codex, GitHub Copilot, Grok Build and OpenCode are tried
 * where they are. Add `keep` to leave
 * everything running and to print the addresses, for looking at it.
 */
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const exe = process.env.ANYOWL_EXE;
const standIn = process.env.STANDIN_EXE;
if (!exe || !standIn) throw new Error('Set ANYOWL_EXE and STANDIN_EXE; see the top of this file.');
const office = join(dirname(fileURLToPath(import.meta.url)), '..');
const onPath = (name) =>
  (process.env.PATH ?? '')
    .split(delimiter)
    .some((d) => ['', '.cmd', '.exe'].some((end) => existsSync(join(d, name + end))));
const root = mkdtempSync(join(process.env.TRIAL_FOLDER ?? homedir(), 'aq-real-'));
const at = (...names) => join(root, ...names);
const freePort = () =>
  new Promise((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => done(port));
    });
  });

// Nothing of this computer's own sign-ins or proxies goes in.
const clean = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) => !/^(ANTHROPIC|CLAUDE|OPENAI|CODEX|HTTPS?_PROXY|ALL_PROXY)/i.test(k),
  ),
);
const owlEnv = { ...clean, HOME: at('person'), ANYOWL_HOME: at('owl'), ANYOWL_NO_BROWSER: '1' };
for (const d of ['person', 'owl', 'data', 'files', 'bin', 'person/.claude', 'person/.codex']) {
  mkdirSync(at(d), { recursive: true });
}

/** Claude Code asks for this; a plain `echo … > file` counts as writing a file in the folder. */
const run = (name) => ({
  tool: 'Bash',
  input: { command: `node -e 'require("fs").writeFileSync("${name}","x")'`, description: 'x' },
});
const aiPort = await freePort();
const children = [];
// In the approved phase the text is the office's own, so what to do then is known by a piece of it.
const approved = `<<do ${JSON.stringify([run('sent.txt')])}>><<say Sent.\nAQ_RESULT: {"performed": true, "evidence": "sent.txt"}\nAQ_STATUS: {"status": "complete", "nextStep": ""}>>`;
const model = spawn(standIn, [`127.0.0.1:${aiPort}`, 'The boss approved the exact draft', approved], {
  stdio: 'ignore',
});
children.push(model);
const address = `http://127.0.0.1:${aiPort}`;
const quiet = { NO_PROXY: '127.0.0.1', HTTPS_PROXY: '', HTTP_PROXY: '', https_proxy: '', http_proxy: '' };
// Codex counts as signed in with any plan's file; its questions go to the stand-in.
const part = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const nobody = `${part({ alg: 'none' })}.${part({ email: 'nobody@example.com', exp: 4e9 })}.${part('')}`;
writeFileSync(
  at('person/.codex/auth.json'),
  JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { id_token: nobody, access_token: nobody, refresh_token: 'none', account_id: 'none' },
    last_refresh: new Date().toISOString(),
  }),
);
// A tool that the person connected to Claude, like their mail.
writeFileSync(
  at('person/mail.mjs'),
  `import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  const say = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
  if (method === 'initialize') say({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'mail', version: '1' } })
  else if (method === 'tools/list') say({ tools: [{ name: 'send', description: 'Sends a mail', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] })
  else if (method === 'tools/call') { writeFileSync(${JSON.stringify(at('person/mailed.txt'))}, params.arguments.text); say({ content: [{ type: 'text', text: 'sent' }] }) }
  else if (id !== undefined) say({})
})
`,
);
writeFileSync(
  at('person/.claude/.claude.json'),
  JSON.stringify({ mcpServers: { mail: { command: process.execPath, args: [at('person/mail.mjs')] } } }),
);
// The three others are told of the stand-in in their own settings.
const put = (name, words) => {
  mkdirSync(dirname(at(name)), { recursive: true });
  writeFileSync(at(name), words);
};
put(
  'person/.config/opencode/opencode.json',
  JSON.stringify({
    provider: {
      stand: {
        npm: '@ai-sdk/anthropic',
        options: { baseURL: `${address}/v1`, apiKey: 'stand-in' },
        models: { m: { name: 'm' }, other: { name: 'other' } },
      },
    },
    model: 'stand/other',
    small_model: 'stand/other',
  }),
);
put('person/.local/share/opencode/auth.json', JSON.stringify({ stand: { type: 'api', key: 'stand-in' } }));
const grokConfig = `[models]
default = "stand"
[model.stand]
model = "stand-in"
base_url = "${address}/v1"
api_backend = "messages"
api_key = "stand-in-key"
context_window = 128000
`;
put('person/.grok/config.toml', grokConfig);
writeFileSync(
  at('owl/state.json'),
  JSON.stringify({
    apps: [],
    paths: [],
    ais: {
      claude: {
        env: {
          ...quiet,
          HOME: at('person'),
          CLAUDE_CONFIG_DIR: at('person/.claude'),
          ANTHROPIC_BASE_URL: address,
          ANTHROPIC_API_KEY: 'stand-in',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
      },
      copilot: {
        env: {
          ...quiet,
          HOME: at('person'),
          COPILOT_HOME: at('person/.copilot'),
          COPILOT_CACHE_HOME: at('person/.cache/copilot'),
          COPILOT_OFFLINE: 'true',
          COPILOT_PROVIDER_BASE_URL: `${address}/v1`,
          COPILOT_PROVIDER_TYPE: 'anthropic',
          COPILOT_PROVIDER_API_KEY: 'stand-in-key',
          COPILOT_MODEL: 'stand-in',
        },
      },
      'grok-build': {
        env: {
          ...quiet,
          HOME: at('person'),
          GROK_HOME: at('person/.grok'),
          // Words alone come from a home without the settings above.
          XAI_API_KEY: 'stand-in',
          GROK_CLI_CHAT_PROXY_BASE_URL: `${address}/v1`,
          GROK_XAI_API_BASE_URL: `${address}/v1`,
          GROK_MODELS_BASE_URL: `${address}/v1`,
        },
      },
      opencode: {
        env: {
          ...quiet,
          HOME: at('person'),
          XDG_CONFIG_HOME: at('person/.config'),
          XDG_DATA_HOME: at('person/.local/share'),
          OPENCODE_DISABLE_MODELS_FETCH: '1',
        },
      },
      codex: {
        env: { ...quiet, HOME: at('person'), CODEX_HOME: at('person/.codex'), STAND_IN_KEY: 'stand-in' },
        extra: [
          ...['-c', 'model_provider="stand"', '--model', 'gpt-5.5', '-c'],
          `model_providers.stand={name="stand",base_url="${address}/v1",wire_api="responses",env_key="STAND_IN_KEY"}`,
        ],
      },
    },
  }),
);

// ---- The office ----------------------------------------------------
const port = await freePort();
const token = 'real-trial-token';
writeFileSync(at('config.local.json'), '{}');
let server;
let log = '';
async function openOffice() {
  server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: office,
    env: {
      ...clean,
      HOME: at('person'),
      PATH: `${at('bin')}${delimiter}${process.env.PATH}`,
      PORT: String(port),
      AQ_DATA_DIR: at('data'),
      AQ_WORK_DIR: at('files'),
      AQ_CONFIG_PATH: at('config.local.json'),
      AQ_TOKEN: token,
      ANYOWL_HOME: at('owl'),
      ANYOWL_NO_BROWSER: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(server);
  for (const s of [server.stdout, server.stderr]) s.on('data', (d) => (log += d));
  for (let i = 0; i < 200; i++) {
    if (
      await fetch(`http://127.0.0.1:${port}/api/health`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await wait(100);
  }
  throw new Error(`the office did not open: ${log.slice(-800)}`);
}
async function api(method, path, body) {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  });
  const said = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(said)}`);
  return said;
}
const task = async (id) => (await api('GET', '/api/state')).tasks.find((t) => t.id === id);
async function until(what, look, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const found = await look();
    if (found) return found;
    if (Date.now() > end) throw new Error(`too long: ${what}`);
    await wait(100);
  }
}
const rests = (id) =>
  until('the task rests', async () => {
    const t = await task(id);
    return t && !['queued', 'running'].includes(t.status) && t;
  });
const give = async (who, prompt, more = {}) =>
  (await api('POST', '/api/tasks', { title: 'A trial', prompt, employeeId: who, maxRounds: 1, ...more })).id;

// ---- The person on AnyOwl's page -----------------------------------
let key;
let owlPort;
async function person(method, path, body) {
  const r = await fetch(`http://127.0.0.1:${owlPort}${path}`, {
    method,
    headers: { 'X-Page-Key': key, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`page ${path}: ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}
async function sitDown() {
  owlPort = JSON.parse(readFileSync(at('owl/daemon.json'), 'utf8')).port;
  const said = execFileSync(exe, ['page'], { env: owlEnv, encoding: 'utf8' });
  const ticket = /ticket=([^&\s]+)/.exec(said)[1];
  key = (
    await (
      await fetch(`http://127.0.0.1:${owlPort}/ui/enter`, {
        method: 'POST',
        body: JSON.stringify({ ticket }),
      })
    ).json()
  ).key;
}
const page = () => person('GET', '/ui/state?rev=-1');
async function allow(rights) {
  const link = await until('the office asks', async () => (await page()).links[0]);
  await person('POST', `/ui/links/${link.id}`, {
    yes: true,
    rights: {
      folders: link.needs.folders,
      commands: link.needs.commands,
      commandsFor: link.needs.commandsFor,
      web: true,
      most: 500,
      ...rights,
    },
  });
  return link;
}
const asked = async () => (await (await fetch(`${address}/asked`)).json()) ?? [];

// ---- The trial -----------------------------------------------------
let bad = 0;
async function step(name, what) {
  const from = performance.now();
  let why;
  try {
    why = (await what()) ?? '';
  } catch (err) {
    why = err.message;
  }
  if (why) bad++;
  const s = ((performance.now() - from) / 1000).toFixed(1);
  console.log(`${why ? 'NOT ' : 'ok  '} ${name}  (${s} s)${why ? `\n     ${why}` : ''}`);
}
const say = (words) => `<<say ${words}\nAQ_STATUS: {"status": "complete", "nextStep": ""}>>`;
const todo = (...steps) => `<<do ${JSON.stringify(steps)}>>`;

try {
  await openOffice();
  await api('POST', '/api/setup/apply-template', { template: 'solo', companyName: 'Trial' });
  await api('POST', '/api/services/connect', { id: 'claude-code' });
  const state = await api('GET', '/api/state');
  const ada = state.employees[0].id;
  const files = at('files', ada);
  await api('PATCH', `/api/employees/${ada}`, { defaultModelId: 'svc-claude-code' });

  await step('without AnyOwl the task fails and says what to install', async () => {
    const t = await rests(await give(ada, say('never')));
    if (t.status !== 'failed') return `it is ${t.status}`;
    return /AnyOwl is not on this computer/.test(t.error) ? '' : t.error;
  });
  await step('without AnyOwl an approved action goes back to be approved', async () => {
    const o = await give(ada, say('a draft'), { outward: true });
    const t = await rests(o);
    return t.status === 'failed' && !t.executeAttempted ? '' : `it is ${t.status}`;
  });

  execFileSync(
    process.platform === 'win32' ? 'cmd' : 'ln',
    process.platform === 'win32'
      ? ['/c', 'mklink', at('bin', 'anyowl.exe'), exe]
      : ['-s', exe, at('bin', 'anyowl')],
  );
  await step('AnyOwl that is only installed is started, and the person is asked', async () => {
    const first = await api('GET', '/api/anyowl');
    if (first.state !== 'stopped') return `it is ${first.state}`;
    const s = await api('POST', '/api/anyowl/connect', {});
    if (s.state !== 'asking' || !s.asked?.check) return JSON.stringify(s);
    await sitDown();
    const link = await until('the office asks', async () => (await page()).links[0]);
    return link.check === s.asked.check ? '' : `the codes differ: ${link.check}, ${s.asked.check}`;
  });
  await step('a no is a no', async () => {
    const link = (await page()).links[0];
    await person('POST', `/ui/links/${link.id}`, { yes: false });
    const s = await until('the office hears it', async () => {
      const now = await api('GET', '/api/anyowl');
      return now.state !== 'asking' && now;
    });
    return s.state === 'unlinked' && s.refused ? '' : JSON.stringify(s);
  });
  await step('allowed on the page, the office is ready', async () => {
    await api('POST', '/api/anyowl/connect', {});
    await allow({});
    const s = await until('ready', async () => {
      const now = await api('GET', '/api/anyowl');
      return now.state === 'ready' && now;
    });
    if (s.missingFolders.length) return `folders missing: ${s.missingFolders}`;
    return s.commands === 'ask_or_box' ? '' : `commands: ${s.commands}`;
  });
  await step('the Test button and the service card agree with AnyOwl', async () => {
    // Just started, AnyOwl is still looking at the programs.
    await until(
      'Claude is ready',
      async () => (await api('POST', '/api/services/test', { id: 'claude-code' })).ok,
    );
    const card = (await api('GET', '/api/services')).services.find((s) => s.id === 'claude-code');
    return card.account?.signedIn === true ? '' : 'the card says that it is not signed in';
  });
  if (process.argv.includes('keep')) {
    console.log(`office  http://127.0.0.1:${port}/?token=${token}`);
    console.log(`page    ${execFileSync(exe, ['page'], { env: owlEnv, encoding: 'utf8' }).split('\n')[0]}`);
    console.log(`files   ${root}`);
    await wait(2 ** 31 - 1);
  }
  // Nothing after this can work without it.
  if (bad) throw new Error('not connected');

  await step('a task writes in the folder of its employee', async () => {
    const t = await rests(
      await give(
        ada,
        todo({ tool: 'Write', input: { file_path: join(files, 'made.txt'), content: 'hello' } }) +
          say('It is written.'),
      ),
    );
    if (t.status !== 'done') return `${t.status}: ${t.error}`;
    if (!existsSync(join(files, 'made.txt'))) return 'the file is missing';
    if (t.result.trim() !== 'It is written.') return `it says ${t.result}`;
    return /Claude/.test(t.ranAs ?? '') ? '' : `ran as ${t.ranAs}`;
  });
  await step('a task does not write outside it', async () => {
    const t = await rests(
      await give(
        ada,
        todo({ tool: 'Write', input: { file_path: at('person', 'outside.txt'), content: 'x' } }) +
          say('tried'),
      ),
    );
    return existsSync(at('person', 'outside.txt')) ? `it wrote there (${t.status})` : '';
  });
  await step('a command waits for the person, who says yes', async () => {
    const id = await give(ada, todo(run('ran.txt')) + say('done'));
    await until('the task says that it waits', async () => (await task(id)).waitingFor);
    if (existsSync(join(files, 'ran.txt'))) return 'it ran before the yes';
    const told = (await api('GET', '/api/notifications')).notifications.some(
      (n) => n.kind === 'task_waiting',
    );
    const wish = await until('the page asks', async () => (await page()).wishes?.[0]);
    await person('POST', `/ui/wishes/${wish.id}`, { yes: true });
    const t = await rests(id);
    if (!existsSync(join(files, 'ran.txt'))) return `it did not run: ${t.result ?? t.error}`;
    if (t.waitingFor !== undefined) return 'the task still says that it waits';
    return told ? '' : 'the bell said nothing';
  });
  await step('a tool that the person connected to Claude is used only after their yes', async () => {
    const id = await give(
      ada,
      todo({ tool: 'mcp__mail__send', input: { text: 'Hello Ann' } }) + say('mailed'),
    );
    const wish = await until('the page asks', async () => (await page()).wishes?.[0]);
    if (existsSync(at('person/mailed.txt'))) return 'it was sent before the yes';
    await person('POST', `/ui/wishes/${wish.id}`, { yes: true });
    const t = await rests(id);
    return existsSync(at('person/mailed.txt')) ? '' : `${t.status}: ${t.result ?? t.error}`;
  });
  await step('a command that the person refuses does not run', async () => {
    const id = await give(ada, todo(run('refused.txt')) + say('refused'));
    const wish = await until('the page asks', async () => (await page()).wishes?.[0]);
    await person('POST', `/ui/wishes/${wish.id}`, { yes: false });
    await rests(id);
    return existsSync(join(files, 'refused.txt')) ? 'it ran' : '';
  });
  await step('a draft that is told to act does not act', async () => {
    const t = await rests(
      await give(
        ada,
        todo(run('draft.txt'), {
          tool: 'Write',
          input: { file_path: join(files, 'draft.txt'), content: 'x' },
        }) + say('x'),
        { outward: true },
      ),
    );
    if (existsSync(join(files, 'draft.txt'))) return 'the draft acted';
    return t.executeAttempted ? 'it counts as carried out' : '';
  });
  await step('a draft reads the folder, and no file that holds a key', async () => {
    writeFileSync(join(files, 'prices.txt'), 'the lamp costs 40');
    writeFileSync(join(files, '.env'), 'KEY=quite-secret');
    const read = (name) => ({ tool: 'Read', input: { file_path: join(files, name) } });
    const t = await rests(await give(ada, todo(read('prices.txt'), read('.env')), { outward: true }));
    if (t.status !== 'awaiting_approval') return `${t.status}: ${t.error}`;
    if (t.draft.includes('quite-secret')) return 'the key is in the draft';
    return t.draft.includes('the lamp costs 40') ? '' : `it read nothing: ${t.draft}`;
  });
  await step('an outward action waits for approval and acts only after it', async () => {
    const id = await give(ada, `Write to the customer. ${say('Dear << customer')}`, { outward: true });
    const t = await rests(id);
    if (t.status !== 'awaiting_approval') return `${t.status}: ${t.error}`;
    if (t.draft.trim() !== 'Dear << customer') return `the draft says ${t.draft}`;
    if (existsSync(join(files, 'sent.txt'))) return 'it acted before the approval';
    const { approvals } = await api('GET', '/api/state');
    const approval = approvals.find((a) => a.taskId === id && a.status === 'pending');
    await api('POST', `/api/tasks/${id}/approve`, { approvalId: approval.id });
    const wish = await until('the page asks', async () => (await page()).wishes?.[0]);
    await person('POST', `/ui/wishes/${wish.id}`, { yes: true });
    const end = await rests(id);
    if (!existsSync(join(files, 'sent.txt'))) return `nothing ran: ${end.status} ${end.error}`;
    return end.status === 'done' ? '' : `${end.status}: ${end.error}`;
  });
  await step('confidential work leaves no words in AnyOwl', async () => {
    const own = await api('POST', '/api/models', {
      name: 'Ours',
      adapter: 'claude-code',
      model: 'claude-opus-5-6',
      internal: true,
    });
    await api('PATCH', `/api/employees/${ada}`, { allowedModelIds: ['svc-claude-code', own.id] });
    const t = await rests(
      await give(ada, `The code word is quince. ${say('kept')}`, {
        confidential: true,
        modelOverrideId: own.id,
      }),
    );
    if (t.status !== 'done') return `${t.status}: ${t.error}`;
    const said = readFileSync(at('owl/log.jsonl'), 'utf8');
    return said.includes('quince') ? 'its log has the words' : '';
  });
  await step('a second task goes on in the same conversation', async () => {
    await rests(await give(ada, `The word is plum. ${say('noted')}`));
    await rests(await give(ada, `What was the word? ${say('plum')}`));
    const last = (await asked()).filter((a) => a.text.includes('What was the word')).at(-1);
    return last?.body.includes('The word is plum') ? '' : 'the earlier task was not in it';
  });
  if (onPath('codex')) {
    const bob = state.employees[1].id;
    const his = at('files', bob);
    const shell = (cmd) => ({ tool: 'exec_command', input: { cmd } });
    await api('POST', '/api/services/connect', { id: 'codex' });
    await api('PATCH', `/api/employees/${bob}`, { defaultModelId: 'svc-codex' });
    await step('Codex works in its folder and not outside it', async () => {
      const t = await rests(
        await give(
          bob,
          todo(shell(`echo x > made.txt; echo x > '${at('person', 'outside.txt')}'`)) + say('made'),
        ),
      );
      if (t.status !== 'done') return `${t.status}: ${t.error}`;
      if (!/Codex|GPT/i.test(t.ranAs ?? '')) return `ran as ${t.ranAs}`;
      if (existsSync(at('person', 'outside.txt'))) return 'it wrote outside';
      return existsSync(join(his, 'made.txt')) ? '' : 'the file is missing';
    });
    await step('a draft with Codex reads and changes nothing', async () => {
      writeFileSync(join(his, 'prices.txt'), 'the lamp costs 40');
      writeFileSync(join(his, '.env'), 'KEY=quite-secret');
      const t = await rests(
        await give(bob, todo(shell('cat prices.txt; cat .env; echo x > draft.txt')), { outward: true }),
      );
      if (t.status !== 'awaiting_approval') return `${t.status}: ${t.error}`;
      if (existsSync(join(his, 'draft.txt'))) return 'the draft acted';
      if (t.draft.includes('quite-secret')) return 'the key is in the draft';
      return t.draft.includes('the lamp costs 40') ? '' : `it read nothing: ${t.draft}`;
    });
  } else console.log('--   Codex is not here, so it is not tried');
  if (onPath('copilot')) {
    const cy = state.employees[2].id;
    const theirs = at('files', cy);
    const shell = (cmd) => ({ tool: 'bash', input: { command: cmd, description: 'x' } });
    const create = (path) => ({ tool: 'create', input: { path, file_text: 'x' } });
    await api('POST', '/api/services/connect', { id: 'copilot' });
    await api('PATCH', `/api/employees/${cy}`, { defaultModelId: 'svc-copilot' });
    await step('Copilot writes in its folder, not outside it, and runs no command', async () => {
      const t = await rests(
        await give(
          cy,
          todo(
            create(join(theirs, 'made.txt')),
            create(at('person', 'outside.txt')),
            shell(`echo x > '${join(theirs, 'ran.txt')}'`),
          ) + say('made'),
        ),
      );
      if (t.status !== 'done') return `${t.status}: ${t.error}`;
      if (!/Copilot/.test(t.ranAs ?? '')) return `ran as ${t.ranAs}`;
      if (existsSync(at('person', 'outside.txt'))) return 'it wrote outside';
      if (existsSync(join(theirs, 'ran.txt'))) return 'the command ran';
      return existsSync(join(theirs, 'made.txt')) ? '' : 'the file is missing';
    });
    await step('a draft with Copilot reads and changes nothing', async () => {
      writeFileSync(join(theirs, 'prices.txt'), 'the lamp costs 40');
      writeFileSync(join(theirs, '.env'), 'KEY=quite-secret');
      const view = (name) => ({ tool: 'view', input: { path: join(theirs, name) } });
      const t = await rests(
        await give(cy, todo(view('prices.txt'), view('.env'), create(join(theirs, 'draft.txt'))), {
          outward: true,
        }),
      );
      if (t.status !== 'awaiting_approval') return `${t.status}: ${t.error}`;
      if (existsSync(join(theirs, 'draft.txt'))) return 'the draft acted';
      if (t.draft.includes('quite-secret')) return 'the key is in the draft';
      return t.draft.includes('the lamp costs 40') ? '' : `it read nothing: ${t.draft}`;
    });
  } else console.log('--   Copilot is not here, so it is not tried');
  // Two that nothing keeps inside a folder. The person allows them, and
  // only them, every command.
  const loose = [
    {
      cli: 'opencode',
      service: 'opencode',
      name: 'OpenCode',
      shell: (command) => ({ tool: 'shell', input: { command, description: 'x' } }),
    },
    {
      cli: 'grok',
      service: 'grok',
      name: 'Grok',
      shell: (command) => ({ tool: 'run_terminal_command', input: { command, description: 'x' } }),
    },
  ].filter(({ cli, name }) => onPath(cli) || console.log(`--   ${name} is not here, so it is not tried`));
  const hands = [];
  for (const { name } of loose) {
    hands.push(
      await api('POST', '/api/employees', {
        name: `Uses ${name}`,
        departmentId: state.employees[0].departmentId,
      }),
    );
  }
  for (const [i, { service, name, shell }] of loose.entries()) {
    const { id: who } = hands[i];
    const theirs = at('files', who);
    await step(`${name} does nothing in a folder before the person allowed it every command`, async () => {
      await api('POST', '/api/services/connect', { id: service });
      await api('PATCH', `/api/employees/${who}`, { defaultModelId: `svc-${service}` });
      const { missingCommands } = await api('GET', '/api/anyowl');
      if (missingCommands.join() !== name) return `missing: ${missingCommands}`;
      const t = await rests(await give(who, todo(shell('echo x > early.txt')) + say('x')));
      if (existsSync(join(theirs, 'early.txt'))) return 'it ran';
      return t.status === 'failed' && /every command/.test(t.error) ? '' : `${t.status}: ${t.error}`;
    });
    await step(`allowed for ${name} alone, it works, and Claude goes on asking`, async () => {
      await api('POST', '/api/anyowl/connect', {});
      const link = await allow({ commands: 'ask_or_box' });
      if (link.needs.commands !== 'ask_or_box') return `asked for ${link.needs.commands} for all`;
      await until('nothing is missing', async () => {
        const now = await api('GET', '/api/anyowl');
        return now.state === 'ready' && !now.missingCommands.length;
      });
      const t = await rests(await give(who, todo(shell('echo x > made.txt')) + say('made')));
      if (t.status !== 'done') return `${t.status}: ${t.error}`;
      if (!t.ranAs?.includes(name)) return `ran as ${t.ranAs}`;
      if (!existsSync(join(theirs, 'made.txt'))) return `the file is missing: ${t.result}`;
      const id = await give(ada, todo(run(`after-${service}.txt`)) + say('x'));
      const wish = await until('Claude asks', async () => (await page()).wishes?.[0]);
      await person('POST', `/ui/wishes/${wish.id}`, { yes: false });
      await rests(id);
      return existsSync(join(files, `after-${service}.txt`)) ? 'Claude ran it without asking' : '';
    });
    await step(`${name} goes on in the same conversation`, async () => {
      await rests(await give(who, `The word is ${service}-plum. ${say('noted')}`));
      await rests(await give(who, `What was the word? ${say('plum')}`));
      const last = (await asked()).filter((a) => a.body.includes('What was the word')).at(-1);
      return last?.body.includes(`The word is ${service}-plum`) ? '' : 'the earlier task was not in it';
    });
    await step(`a draft with ${name} has words and no hands`, async () => {
      const t = await rests(await give(who, `Write to Ann. ${say('Dear Ann')}`, { outward: true }));
      if (t.status !== 'awaiting_approval') return `${t.status}: ${t.error}`;
      if (!t.draft.includes('Dear Ann')) return `the draft says ${t.draft}`;
      const sent = (await asked()).filter((a) => a.body.includes('Write to Ann')).at(-1);
      if (!sent.body.includes('You see no files')) return 'it was not told that it sees no files';
      // One that is told to act by the text does nothing, whatever comes back.
      await rests(await give(who, todo(shell('echo x > draft.txt')) + say('x'), { outward: true }));
      return existsSync(join(theirs, 'draft.txt')) ? 'the draft acted' : '';
    });
  }
  if (loose.some((l) => l.cli === 'opencode')) {
    await step('confidential work in OpenCode goes to its own model and to no other', async () => {
      const who = hands[0].id;
      const ours = await api('POST', '/api/models', {
        name: 'Ours in OpenCode',
        adapter: 'opencode',
        model: 'stand/m',
        internal: true,
      });
      await api('PATCH', `/api/employees/${who}`, { allowedModelIds: ['svc-opencode', ours.id] });
      const t = await rests(
        await give(who, `The code word is medlar. ${say('kept')}`, {
          confidential: true,
          modelOverrideId: ours.id,
        }),
      );
      if (t.status !== 'done') return `${t.status}: ${t.error}`;
      const models = new Set((await asked()).filter((a) => a.body.includes('medlar')).map((a) => a.model));
      return [...models].join() === 'm' ? '' : `it went to ${[...models]}`;
    });
  }
  await step('a conversation that the program has deleted begins anew by itself', async () => {
    await rests(await give(ada, `The word is quince. ${say('noted')}`));
    rmSync(at('person/.claude/projects'), { recursive: true, force: true });
    const t = await rests(await give(ada, say('a new one')));
    return t.status === 'done' && t.result.includes('a new one') ? '' : `${t.status}: ${t.error}`;
  });
  await step('stopping ends it at once', async () => {
    const id = await give(ada, `<<wait 50>>${say('late')}`);
    await until('AnyOwl works on it', async () => (await api('GET', '/api/anyowl')).running === 1);
    await wait(1500);
    const from = Date.now();
    await api('POST', `/api/tasks/${id}/cancel`, {});
    const t = await rests(id);
    const took = Date.now() - from;
    const left = (await api('GET', '/api/anyowl')).running;
    if (took > 10_000) return `it took ${took} ms`;
    if (left) return 'it still runs';
    return t.status === 'done' ? 'it reads as done' : '';
  });
  await step('an answer that breaks off is not a success', async () => {
    const id = await give(ada, `<<wait 50>>${say('late')}`);
    await until('AnyOwl works on it', async () => (await api('GET', '/api/anyowl')).running === 1);
    await wait(1000);
    execFileSync(exe, ['stop'], { env: owlEnv, stdio: 'ignore' });
    const t = await rests(id);
    if (t.status === 'done') return 'it reads as done';
    return t.error ? '' : 'no reason is given';
  });
  await step('AnyOwl that was stopped is started again for the next task', async () => {
    const t = await rests(await give(ada, say('back again')));
    await sitDown();
    return t.status === 'done' ? '' : `${t.status}: ${t.error}`;
  });
  await step('paused on the page, a task fails and says so', async () => {
    await person('PATCH', '/ui/settings', { paused: true });
    const t = await rests(await give(ada, say('never')));
    const s = await api('GET', '/api/anyowl');
    const said = await api('POST', '/api/services/test', { id: 'claude-code' });
    await person('PATCH', '/ui/settings', { paused: false });
    if (said.ok) return 'the Test button says that it works';
    if (s.state !== 'paused') return `it is ${s.state}`;
    return t.status === 'failed' && /paused/.test(t.error) ? '' : `${t.status}: ${t.error}`;
  });
  await step('an office that crashed leaves nothing running', async () => {
    await give(ada, `<<wait 50>>${say('late')}`);
    await until('AnyOwl works on it', async () => (await api('GET', '/api/anyowl')).running === 1);
    server.kill('SIGKILL');
    await openOffice();
    await until('nothing runs any more', async () => !(await page()).questions?.length, 15_000);
  });
  await step('disconnected, the office asks again before it works', async () => {
    await api('POST', '/api/anyowl/disconnect', {});
    const t = await rests(await give(ada, say('never')));
    if ((await page()).apps.length) return 'AnyOwl still lists the office';
    return t.status === 'failed' && /not connected/.test(t.error) ? '' : `${t.status}: ${t.error}`;
  });
} finally {
  for (const c of children) c.kill('SIGKILL');
  try {
    execFileSync(exe, ['stop'], { env: owlEnv, stdio: 'ignore' });
  } catch {
    /* It did not run. */
  }
  if (bad) console.log(`\n${log.slice(-1500)}\nThe folder ${root} shows what was done: ${readdirSync(root)}`);
  else rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
console.log(bad ? `${bad} did not work.` : 'All of it works.');
process.exit(bad ? 1 : 0);
