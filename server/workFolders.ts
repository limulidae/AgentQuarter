import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { OfficeState } from '../shared/types.js';

/**
 * Where employees without a folder of their own do their work.
 *
 * Up to 0.4.1 this was `workspaces/` inside the data folder, beside
 * the office's own records and its access token. On Windows and Mac
 * that is also inside the place where most programs keep their
 * sign-ins, which AnyOwl never opens to an app. So the installed
 * program now uses an ordinary folder in the person's home, and the
 * folders that exist are moved there on the first start.
 */

/** Everything in a folder, as text: names, links, sizes and contents. */
export function folderFingerprint(root: string): string {
  const hash = createHash('sha256');
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const info = lstatSync(path);
      const shown = relative(root, path).split(sep).join('/');
      if (info.isSymbolicLink()) hash.update(`l ${shown}\0${readlinkSync(path)}\0`);
      else if (info.isDirectory()) {
        hash.update(`d ${shown}\0`);
        walk(path);
      } else {
        hash.update(`f ${shown}\0${info.size}\0`);
        hash.update(readFileSync(path));
      }
    }
  };
  walk(root);
  return hash.digest('hex');
}

export interface MoveDeps {
  rename?: (from: string, to: string) => void;
}

/**
 * An old folder whose files are complete in the new place gets this in
 * front of its name before it is removed. The new name comes in one
 * step, so a removal that is cut off, or that waits for a program to
 * close a file, never looks like a folder that somebody works in.
 */
const DONE = '.moved-';

const words = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Best effort: what is left is tried again at the next start. */
function remove(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    /* A program has one of the files open. */
  }
}

/** One folder, moved whole or not at all. Returns why it stayed. */
function moveOne(
  from: string,
  to: string,
  name: string,
  rename: NonNullable<MoveDeps['rename']>,
): string | null {
  const old = join(from, name);
  const now = join(to, name);
  const done = join(from, DONE + name);
  if (lstatSync(old).isSymbolicLink()) return moveLink(old, now);
  if (existsSync(now)) {
    if (folderFingerprint(old) !== folderFingerprint(now)) {
      return 'a different folder of the same name is already in the new place';
    }
  } else {
    try {
      rename(old, now);
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') return words(err);
    }
    // Another disk: copy beside the target and compare. The old one
    // steps aside before the copy takes its place, so at every moment
    // there is exactly one folder that counts.
    const half = `${now}.moving`;
    try {
      rmSync(half, { recursive: true, force: true });
      cpSync(old, half, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      if (folderFingerprint(old) !== folderFingerprint(half)) throw new Error('the copy was not complete');
      remove(done);
      renameSync(old, done);
    } catch (err) {
      remove(half);
      return words(err);
    }
    try {
      renameSync(half, now);
    } catch (err) {
      renameSync(done, old);
      remove(half);
      return words(err);
    }
    remove(done);
    return null;
  }
  // The same files in both places: the old ones can go.
  try {
    remove(done);
    renameSync(old, done);
  } catch (err) {
    return words(err);
  }
  remove(done);
  return null;
}

/** A link to a folder elsewhere: the link moves, the folder does not. */
function moveLink(old: string, now: string): string | null {
  try {
    const target = realpathSync(old);
    if (!existsSync(now)) symlinkSync(target, now, 'junction');
    else if (realpathSync(now) !== target) {
      return 'a different folder of the same name is already in the new place';
    }
    unlinkSync(old);
    return null;
  } catch (err) {
    return words(err);
  }
}

/** What a start that was cut off left behind. */
function finishOld(from: string, to: string): void {
  for (const entry of readdirSync(from)) {
    if (!entry.startsWith(DONE)) continue;
    const name = entry.slice(DONE.length);
    const done = join(from, entry);
    // Cut off before the copy took its place: this is still the one that counts.
    if (!existsSync(join(to, name)) && !existsSync(join(from, name))) renameSync(done, join(from, name));
    else remove(done);
  }
}

export interface MoveReport {
  moved: string[];
  stayed: { name: string; why: string }[];
}

/**
 * Move the built-in work folders from the data folder to `to`. Folder
 * settings that point into the old place follow. Nothing is deleted
 * that is not in the new place; what cannot move stays where it is.
 */
export function moveWorkFolders(
  from: string,
  to: string,
  state: Pick<OfficeState, 'employees'>,
  deps: MoveDeps = {},
): MoveReport {
  const report: MoveReport = { moved: [], stayed: [] };
  if (resolve(from) === resolve(to) || !existsSync(from)) return report;
  const rename = deps.rename ?? renameSync;
  mkdirSync(to, { recursive: true, mode: 0o700 });
  finishOld(from, to);
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.name.startsWith(DONE)) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const why = moveOne(from, to, entry.name, rename);
    if (why) report.stayed.push({ name: entry.name, why });
    else report.moved.push(entry.name);
  }
  const stayed = new Set(report.stayed.map((s) => s.name));
  for (const employee of state.employees) {
    if (!employee.workspace?.trim()) {
      // Their files are still in the old place, so that is where they
      // go on working. The next start tries the move again.
      if (stayed.has(employee.id)) employee.workspace = join(from, employee.id);
      continue;
    }
    const inside = relative(resolve(from), resolve(employee.workspace));
    if (!inside || inside.startsWith('..') || resolve(inside) === inside) continue;
    if (stayed.has(inside.split(sep)[0])) continue;
    const next = join(to, inside);
    // Only where the folder really went: a setting must never point
    // at an empty place while the files are in the old one.
    if (existsSync(next)) employee.workspace = inside === employee.id ? '' : next;
  }
  if (report.moved.length > 0) {
    writeFileSync(
      join(from, 'MOVED.txt'),
      `The employees' folders are now in:\n${to}\n\nAgent Quarter 0.4.1 and older look for them here. To go back to such a version,\nmove the folders back first.\n`,
    );
  }
  return report;
}
