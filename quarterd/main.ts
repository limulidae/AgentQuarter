import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QuarterdDaemon } from './daemon.js';
import {
  PAIRING_CODE_ERRORS,
  parsePairingCode,
  sanitizeServerName,
  validateRemoteUrl,
  type QuarterdRegistration,
} from './deployment.js';
import type { QuarterdBrainConfig } from './protocol.js';

/**
 * quarterd — the background daemon that owns local AI execution.
 *
 * Division of labour: the main program is the office (UI/server, org
 * chart, tasks, approvals, routines, architect); quarterd runs in the
 * background on the host, gatekeeps who may use this computer's AI,
 * invokes the signed-in subscription CLIs, and holds the tunnel to a
 * registered remote server. Main never spawns a subscription CLI
 * itself — locally it asks quarterd over IPC, so local-only mode uses
 * the same execution path as remote mode. Mock/demo and API-key
 * brains stay in main.
 *
 * Most owners never run this by hand: the office starts and supervises
 * quarterd, and its Connect screen shows status and start/stop.
 * Standalone, the same daemon:
 *
 *   npm run quarterd
 *     Local-only (the default): serves the office on this computer
 *     over local IPC, dials nothing out, no remote server may dispatch.
 *
 *   AQ_QUARTERD_PAIRING=<pairing code> npm run quarterd
 *     Register this host to the one remote server that issued the
 *     code. Only that server may dispatch, only to allowlisted brains.
 *     (AQ_QUARTERD_URL + AQ_QUARTERD_TOKEN is the explicit form.)
 *
 * Optional AQ_QUARTERD_CONFIG points at a JSON file registering extra
 * local CLI brains (never commit it — it names your local programs):
 *
 *   { "brains": { "my-cli": { "command": "my-cli", "args": ["{prompt}"],
 *       "cwd": "/path/to/work",
 *       "draft": { "command": "my-cli", "args": ["--read-only", "{prompt}"] } } },
 *     "allowOutward": false }
 *
 * Without joined services or a config file only the clearly-labeled
 * demo brain is offered remotely, which spends no quota.
 * 本機專用是預設：quarterd 在背景服務這台電腦的辦公室，不對外連線。
 * 要讓遠端 server 用這台電腦的 AI，主人必須明確註冊（貼配對碼），
 * 隨時可切回本機專用，立刻失效。
 */
interface QuarterdConfigFile {
  brains?: Record<
    string,
    {
      command: string;
      args?: string[];
      cwd?: string;
      timeoutMs?: number;
      draft?: { command: string; args?: string[]; timeoutMs?: number };
    }
  >;
  allowOutward?: boolean;
}

function appRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

function registrationFromEnv(): QuarterdRegistration | null {
  const pairing = process.env.AQ_QUARTERD_PAIRING;
  if (pairing) {
    const parsed = parsePairingCode(pairing);
    if (!parsed.ok) {
      console.error(`quarterd: ${PAIRING_CODE_ERRORS[parsed.error]}`);
      process.exit(2);
    }
    return parsed.registration;
  }
  const url = process.env.AQ_QUARTERD_URL;
  const token = process.env.AQ_QUARTERD_TOKEN;
  if (!url && !token) return null;
  if (!url || !token) {
    console.error(
      'quarterd: registering a remote server needs both AQ_QUARTERD_URL and ' +
        'AQ_QUARTERD_TOKEN, or one AQ_QUARTERD_PAIRING code. ' +
        '註冊遠端 server 需要網址加 token，或一組配對碼。',
    );
    process.exit(2);
  }
  const checked = validateRemoteUrl(url);
  if (!checked.ok) {
    console.error(`quarterd: ${PAIRING_CODE_ERRORS[checked.error]}`);
    process.exit(2);
  }
  return {
    serverName: sanitizeServerName(process.env.AQ_QUARTERD_SERVER_NAME, checked.url),
    url: checked.url,
    token,
  };
}

async function main(): Promise<void> {
  const root = appRoot();
  const dataDir = resolve(process.env.AQ_DATA_DIR ?? join(root, 'data'));
  const configPath = process.env.AQ_CONFIG_PATH
    ? resolve(process.env.AQ_CONFIG_PATH)
    : join(root, 'config.local.json');
  // Explicit local-only wins over any stray registration in the env:
  // the owner said nobody remote may use these agents.
  const forceLocalOnly = process.env.AQ_QUARTERD_MODE === 'local-only';
  const registration = forceLocalOnly ? null : registrationFromEnv();

  const customBrains: QuarterdBrainConfig[] = [];
  let allowOutward = false;
  const quarterdConfigPath = process.env.AQ_QUARTERD_CONFIG;
  if (quarterdConfigPath) {
    const cfg = JSON.parse(readFileSync(quarterdConfigPath, 'utf8')) as QuarterdConfigFile;
    allowOutward = cfg.allowOutward === true;
    for (const [id, b] of Object.entries(cfg.brains ?? {})) {
      customBrains.push({
        id,
        adapter: id,
        remote: true,
        executeTemplate: {
          command: b.command,
          args: b.args ?? ['{prompt}'],
          timeoutMs: b.timeoutMs ?? 600_000,
        },
        draftTemplate: b.draft
          ? {
              command: b.draft.command,
              args: b.draft.args ?? ['{prompt}'],
              timeoutMs: b.draft.timeoutMs ?? b.timeoutMs ?? 600_000,
            }
          : null,
        draftError: b.draft
          ? null
          : `Draft phase is blocked for brain "${id}" on this host: no restricted draft command is registered for it in AQ_QUARTERD_CONFIG.`,
        cwd: b.cwd ?? process.cwd(),
      });
    }
  }

  const parentPid = Number(process.env.AQ_QUARTERD_PARENT_PID);
  const daemon = new QuarterdDaemon({
    dataDir,
    configPath,
    registration,
    forceLocalOnly,
    customBrains,
    allowOutward,
    hostId: process.env.AQ_QUARTERD_HOST_ID ?? hostname(),
    parentPid: Number.isInteger(parentPid) && parentPid > 0 ? parentPid : undefined,
  });
  try {
    await daemon.start();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const shutdown = () => {
    void daemon.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main();
