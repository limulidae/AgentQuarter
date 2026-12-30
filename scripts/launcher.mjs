#!/usr/bin/env node
/**
 * Agent Quarter launcher — what double-clicking the downloaded
 * package actually runs. The package bundles its own Node runtime,
 * so the user installs nothing: no Node, no npm, no terminal.
 *
 * The launcher:
 * - keeps the company data OUTSIDE the app folder, in the standard
 *   per-user data folder for the OS, so replacing the app folder
 *   with a newer download is the whole upgrade and nothing is lost;
 * - copies data from an old in-folder `data/` (pre-package installs)
 *   on first run, never deleting the original; a company found in a
 *   sibling folder is taken over only after asking (or with
 *   AQ_ADOPT_LEGACY=1), and sign-in keys / paired devices never
 *   travel with an adopted company;
 * - picks a free port near 4600 with a plain-language message, or
 *   notices Agent Quarter is already running and just opens it;
 * - starts the server on 127.0.0.1 only, waits until it answers,
 *   and opens the browser already signed in (the access key is
 *   read from the data folder and traded for a session cookie);
 * - writes a log next to the data so problems are findable, and
 *   stops the server cleanly on Ctrl+C / window close / Quit.
 */
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import { readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const packageRoot = dirname(fileURLToPath(import.meta.url));
const appDir = existsSync(join(packageRoot, 'app', 'package.json')) ? join(packageRoot, 'app') : packageRoot;
const smoke = process.env.AQ_SMOKE === '1' || process.argv.includes('--check');
const noOpen = smoke || process.env.AQ_NO_OPEN === '1';

function defaultDataDir() {
  if (process.env.AQ_DATA_DIR) return resolve(process.env.AQ_DATA_DIR);
  if (process.platform === 'win32') {
    return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'AgentQuarter');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'AgentQuarter');
  }
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'agent-quarter');
}

const dataDir = defaultDataDir();
// The employees' own folders are an ordinary folder of the person, not
// a part of the data folder: AIs work in them, and the data folder
// holds the office's records and its access token.
const workDir = process.env.AQ_WORK_DIR
  ? resolve(process.env.AQ_WORK_DIR)
  : process.env.AQ_DATA_DIR
    ? join(dataDir, 'workspaces')
    : join(homedir(), 'Agent Quarter Files');
const configPath = process.env.AQ_CONFIG_PATH
  ? resolve(process.env.AQ_CONFIG_PATH)
  : join(dataDir, 'config.local.json');
const logDir = join(dataDir, 'logs');
const logFile = join(logDir, 'agent-quarter.log');

let appVersion = '';
try {
  appVersion = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).version ?? '';
} catch {
  /* version is only used for the upgrade notice */
}

function say(line = '') {
  console.log(line);
  try {
    appendFileSync(logFile, `${line}\n`);
  } catch {
    /* logging must never stop the office from opening */
  }
}

/**
 * Ask before taking over a company found OUTSIDE this app folder.
 * A sibling folder is not proof of ownership: anyone who can drop a
 * folder next to the download (a shared Downloads folder, an unzip
 * of something else) could otherwise plant a company whose enabled
 * routines, connected services and paired devices silently become
 * yours on first launch. In-folder data (this app's own old data/)
 * is still taken over automatically — that folder is the app itself.
 * AQ_ADOPT_LEGACY=1 is the explicit opt-in for scripted installs.
 */
async function confirmSiblingAdoption(legacyRoot) {
  if (process.env.AQ_ADOPT_LEGACY === '1') return true;
  if (smoke || !process.stdin.isTTY || !process.stdout.isTTY) return false;
  say(`Found an older Agent Quarter company next to this app: ${legacyRoot}`);
  say('Taking it over copies its company, routines and connected AI services');
  say('into your data folder. Only say yes if that folder is really yours.');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise((resolvePromise) =>
      rl.question('Take over that company? [y/N] ', resolvePromise),
    );
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

// Credential-bearing files never travel with an adopted company: the
// session token and paired-device sessions belong to the old install
// (whoever planted the folder would know them), and quarterd.json is
// a stale daemon discovery file. Fresh ones are created on start.
const ADOPTION_EXCLUDED = new Set([
  '.session-token',
  'devices.json',
  'office-keys.json',
  'quarterd.json',
  'anyowl-token',
]);

async function prepareDataDir() {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  try {
    if (existsSync(logFile) && statSync(logFile).size > 5 * 1024 * 1024) {
      renameSync(logFile, `${logFile}.old`);
    }
  } catch {
    /* rotation is best-effort */
  }
  // Pre-package installs (0.1.0) kept data inside the app folder.
  // Copy it (never move/delete) the first time the packaged app
  // runs, so upgrading keeps the company. #102: the old folder is
  // usually NEXT TO the new download, not inside it — look at
  // sibling folders too. Exactly one old company beside us: copy
  // it over (original untouched) and say so. Several: name them
  // and let the person choose, rather than guessing.
  const legacyRoots = [appDir, packageRoot];
  for (const base of [dirname(packageRoot), dirname(appDir)]) {
    try {
      for (const name of readdirSync(base)) legacyRoots.push(join(base, name));
    } catch {
      /* unreadable parent: in-folder checks above still apply */
    }
  }
  const legacyCompanies = [...new Set(legacyRoots.map((root) => resolve(root)))].filter((root) =>
    existsSync(join(root, 'data', 'state.json')),
  );
  let legacyConfig = null;
  if (!existsSync(join(dataDir, 'state.json'))) {
    if (legacyCompanies.length === 1) {
      const legacyRoot = legacyCompanies[0];
      const ownFolder = [appDir, packageRoot].some((dir) => resolve(dir) === legacyRoot);
      if (ownFolder || (await confirmSiblingAdoption(legacyRoot))) {
        const legacy = join(legacyRoot, 'data');
        cpSync(legacy, dataDir, {
          recursive: true,
          force: false,
          filter: (src) => !ADOPTION_EXCLUDED.has(basename(src)),
        });
        legacyConfig = join(legacyRoot, 'config.local.json');
        say(`Found your existing company in ${legacy} and copied it to ${dataDir}.`);
        say('The old folder was left untouched; you can delete it once the office looks right.');
        say('For safety the old sign-in key and paired phones were not copied;');
        say('this office starts with a fresh key, so pair phones again if needed.');
      } else {
        say(`Found an older Agent Quarter folder next to this one: ${legacyRoot}`);
        say('Nothing was copied — a folder beside the download is not proof it is yours,');
        say('and its routines and connected services would have come with it.');
        say('If it IS your old company, copy its "data" folder contents and its');
        say(`config.local.json into ${dataDir}, then start again.`);
      }
    } else if (legacyCompanies.length > 1) {
      say('Found more than one older Agent Quarter folder next to this one:');
      for (const root of legacyCompanies) say(`  ${root}`);
      say('Nothing was copied. To take one over, copy its "data" folder contents');
      say(`and its config.local.json into ${dataDir}, then start again.`);
    }
  }
  if (!existsSync(configPath)) {
    const candidates = [
      ...(legacyConfig ? [legacyConfig] : []),
      join(appDir, 'config.local.json'),
      join(packageRoot, 'config.local.json'),
    ];
    for (const legacy of candidates) {
      if (existsSync(legacy)) {
        cpSync(legacy, configPath, { force: false });
        say('Copied your existing settings (connected AI services) to the new data folder.');
        break;
      }
    }
  }
}

async function health(port) {
  // #104: a port is free only when a test listen on 127.0.0.1
  // succeeds. A silent/hung/non-web service must read as busy, not
  // free — otherwise the start dies with EADDRINUSE instead of
  // trying the next port as promised.
  const listenable = await new Promise((resolvePromise) => {
    const probe = createServer();
    probe.once('error', () => resolvePromise(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolvePromise(true)));
  });
  if (listenable) return 'free';
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return 'busy';
    const body = await res.json().catch(() => null);
    return body?.name === 'agent-quarter' ? 'agent-quarter' : 'busy';
  } catch {
    return 'busy';
  }
}

function readToken() {
  if (process.env.AQ_TOKEN) return process.env.AQ_TOKEN;
  try {
    return readFileSync(join(dataDir, '.session-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

function openBrowser(url) {
  if (noOpen) return;
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
  } catch {
    say(`Open ${url} in your browser.`);
  }
}

function officeUrl(port) {
  const token = readToken();
  return `http://127.0.0.1:${port}/${token ? `?token=${encodeURIComponent(token)}` : ''}`;
}

async function pickPort() {
  const wanted = Number(process.env.PORT) || 4600;
  for (let port = wanted; port < wanted + 11; port++) {
    const state = await health(port);
    if (state === 'agent-quarter') return { port, alreadyRunning: true };
    if (state === 'free') return { port, alreadyRunning: false };
    say(`Port ${port} is being used by another app, trying ${port + 1}...`);
  }
  return null;
}

async function waitReady(port, child) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) return false;
    if ((await health(port)) === 'agent-quarter') return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * macOS .app launches have no terminal window, so there is nothing
 * to Ctrl+C. Show a small dialog instead: Open office / Quit.
 */
function macDialogLoop(port, shutdown) {
  if (process.platform !== 'darwin' || process.env.AQ_LAUNCHER_DIALOG !== '1' || noOpen) return;
  const show = () => {
    const script =
      'display dialog "Agent Quarter is running. Your office is open in your browser." ' +
      'with title "Agent Quarter" buttons {"Quit", "Open office"} default button "Open office"';
    const proc = spawn('osascript', ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.on('error', () => {});
    proc.on('exit', () => {
      if (out.includes('Quit')) shutdown();
      else {
        openBrowser(officeUrl(port));
        show();
      }
    });
  };
  show();
}

async function main() {
  await prepareDataDir();
  say('');
  say(`Agent Quarter${appVersion ? ` ${appVersion}` : ''}`);
  say(`Your company and settings live in: ${dataDir}`);
  say('Updating later = replace this app folder with the newer download;');
  say('your company stays where it is. Upgrading only replaces the');
  say('program folder; your company and settings are kept.');
  say('');

  const picked = await pickPort();
  if (!picked) {
    say('Agent Quarter could not start: ports 4600-4610 are all in use by other apps.');
    say('Close one of those apps, then double-click Agent Quarter again.');
    process.exit(1);
  }
  const { port, alreadyRunning } = picked;
  if (alreadyRunning && !smoke) {
    say('Agent Quarter is already running — opening your office.');
    openBrowser(officeUrl(port));
    return;
  }

  const serverEntry = join(appDir, 'dist-server', 'server', 'index.js');
  if (!existsSync(serverEntry)) {
    say('Agent Quarter could not start: this download looks incomplete.');
    say('Please download it again from the releases page and unzip the whole folder.');
    process.exit(1);
  }

  const logStream = createWriteStream(logFile, { flags: 'a' });
  const child = spawn(process.execPath, [serverEntry], {
    cwd: appDir,
    env: {
      ...process.env,
      PORT: String(port),
      AQ_DATA_DIR: dataDir,
      AQ_CONFIG_PATH: configPath,
      AQ_WORK_DIR: workDir,
      ...(appVersion ? { AQ_APP_VERSION: appVersion } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      process.stdout.write(chunk);
      logStream.write(chunk);
    });
  }

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    say('');
    say('Stopping Agent Quarter...');
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 15_000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const ready = await waitReady(port, child);
  if (!ready) {
    say('');
    say('Agent Quarter could not start. The log may say why:');
    say(`  ${logFile}`);
    say('If another app is using the port, close it and try again.');
    child.kill('SIGKILL');
    process.exit(1);
  }

  if (smoke) {
    // CI / self-check: prove the packaged app serves the office and
    // the signed-in API without any system Node or npm involved.
    const page = await fetch(`http://127.0.0.1:${port}/`);
    const html = await page.text();
    const token = readToken();
    const state = await fetch(`http://127.0.0.1:${port}/api/state`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    say(`Smoke check: page ${page.status}, signed-in state ${state.status}, data ${dataDir}`);
    shutdown();
    const code = await new Promise((r) => child.on('exit', r));
    const ok = page.ok && html.includes('<div id="root">') && state.ok;
    say(ok ? 'Smoke check passed.' : 'Smoke check FAILED.');
    process.exit(ok ? 0 : 1);
    void code;
  }

  say(`Your office is open at http://127.0.0.1:${port}`);
  say('Keep this window open while you use it. To stop, close this window');
  say('(or press Ctrl+C). Closing this window stops the office.');
  openBrowser(officeUrl(port));
  macDialogLoop(port, shutdown);

  const code = await new Promise((r) => child.on('exit', r));
  logStream.end();
  if (!stopping && code !== 0) {
    say('');
    say(`Agent Quarter stopped unexpectedly (code ${code}). Log: ${logFile}`);
    process.exit(code ?? 1);
  }
}

main().catch((err) => {
  console.error(`Agent Quarter could not start: ${err instanceof Error ? err.message : err}`);
  console.error(`Log: ${logFile}`);
  process.exit(1);
});
