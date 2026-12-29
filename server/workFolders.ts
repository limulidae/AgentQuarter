import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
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

/** One folder, moved whole or not at all. Returns why it stayed. */
function moveOne(from: string, to: string, rename: NonNullable<MoveDeps['rename']>): string | null {
  if (existsSync(to)) {
    // A start that was cut off after the copy and before the old one
    // was removed. Only a copy that is complete lets the old one go.
    if (folderFingerprint(from) !== folderFingerprint(to)) {
      return 'a different folder of the same name is already in the new place';
    }
    rmSync(from, { recursive: true, force: true });
    return null;
  }
  try {
    rename(from, to);
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') {
      return err instanceof Error ? err.message : String(err);
    }
  }
  // Another disk: copy beside the target, compare, and only then let
  // the finished copy take its place and the old one go.
  const half = `${to}.moving`;
  try {
    rmSync(half, { recursive: true, force: true });
    cpSync(from, half, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    if (folderFingerprint(from) !== folderFingerprint(half)) throw new Error('the copy was not complete');
    renameSync(half, to);
  } catch (err) {
    rmSync(half, { recursive: true, force: true });
    return err instanceof Error ? err.message : String(err);
  }
  rmSync(from, { recursive: true, force: true });
  return null;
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
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const why = moveOne(join(from, entry.name), join(to, entry.name), rename);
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
