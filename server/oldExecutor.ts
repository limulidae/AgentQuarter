import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * For offices that come from version 0.4. That version ran the
 * signed-in AIs through a background program of its own, Paseo, which
 * is no longer a part of Agent Quarter. An office that ended badly may
 * have left it running, and a phone that was paired with it could go on
 * using the AIs of this computer. So the first start of a newer office
 * ends it.
 *
 * Its folder (`paseo` in the data folder) holds old conversations. They
 * belong to the person, so it stays; only the password goes.
 */
export async function stopOldExecutor(dataDir: string): Promise<boolean> {
  let stopped = false;
  try {
    const { pid, listen } = JSON.parse(readFileSync(join(dataDir, 'paseo', 'paseo.pid'), 'utf8')) as {
      pid?: unknown;
      listen?: unknown;
    };
    // The number alone may belong to another program by now; the
    // address that is written beside it must still answer as Paseo does.
    if (Number.isInteger(pid) && Number(pid) > 1 && (await answers(listen))) {
      await end(Number(pid));
      stopped = !(await answers(listen));
    }
  } catch {
    /* No such file: it never ran here, or it ended by itself. */
  }
  rmSync(join(dataDir, 'paseo-password'), { force: true });
  return stopped;
}

async function answers(listen: unknown): Promise<boolean> {
  if (typeof listen !== 'string' || !/^127\.0\.0\.1:\d{1,5}$/.test(listen)) return false;
  try {
    const res = await fetch(`http://${listen}/api/health`, { signal: AbortSignal.timeout(1500) });
    return ((await res.json()) as { status?: unknown }).status === 'ok';
  } catch {
    return false;
  }
}

/** Ends the program and what it started. */
async function end(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    await new Promise<void>((done) => {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
      killer.once('error', () => done());
      killer.once('exit', () => done());
    });
    return;
  }
  // It was started as the leader of a group of its own.
  const signal = (name: NodeJS.Signals | 0): boolean => {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, name);
        return true;
      } catch {
        /* Not a leader, or gone. */
      }
    }
    return false;
  };
  signal('SIGTERM');
  for (let i = 0; i < 50 && signal(0); i++) await new Promise((r) => setTimeout(r, 100));
  if (signal(0)) signal('SIGKILL');
}
