import {
  appendFileSync,
  chmodSync,
  closeSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  MAX_CONTINUATION_ROUNDS,
  maxRoundsOf,
  type AuditEntry,
  type OfficeState,
  type Task,
} from '../shared/types.js';
import { isTaskTier, normalizeVerificationPolicy, type TaskVerification } from '../shared/verification.js';
import { loadPersistedJson } from './config.js';
import {
  ARCHIVE_SCHEMA_VERSION,
  MigrationError,
  STATE_SCHEMA_VERSION,
  assertNotFromFuture,
  backupBeforeMigration,
  isFutureArchiveRecord,
  migrateState,
} from './migrate.js';
import { hasExistingData, seedState } from './seed.js';
import { TERMINAL_STATUSES, previewTask } from './publicState.js';
import type { TaskPage, TaskQuery } from './publicState.js';

/**
 * Finished-task retention in the live state file. Routines create
 * tasks on their own, so without a bound every save rewrites (and
 * startup parses) an ever-growing file — measured ~4.3 MB at 500
 * typical finished tasks, ~21.6 MB with long results. Older finished
 * tasks move to data/task-archive.jsonl (append-only, same folder):
 * nothing is deleted, search and task detail still find them, and
 * the live file stays bounded. Active work, pending approvals, and
 * each routine's newest task are never archived.
 */
export const RETAIN_TERMINAL_TASKS = 500;
/** Newest audit entries kept live; older ones archive, never drop. */
export const RETAIN_AUDIT_ENTRIES = 500;
const ARCHIVE_TRIGGER = RETAIN_TERMINAL_TASKS + 100;
/**
 * Byte bound beside the count bound (round 24): 500 finished tasks
 * with long results measured ~20 MB of live state rewritten
 * synchronously on every mutation (~200 ms per save), because
 * retention counted tasks, not bytes. Keep roughly this much finished
 * text live; older finished tasks move to the archive sooner. They
 * stay searchable/exportable — nothing is deleted. A floor of newest
 * tasks is always kept so a few huge results cannot empty the board.
 */
export const RETAIN_TERMINAL_BYTES = 8 * 1024 * 1024;
const RETAIN_TERMINAL_MIN = 50;

/** Cheap size estimate for a task: its text plus fixed overhead. */
function taskTextBytes(task: Task): number {
  let bytes =
    512 +
    task.title.length +
    task.prompt.length +
    (task.draft?.length ?? 0) +
    (task.result?.length ?? 0) +
    (task.error?.length ?? 0) +
    // The verification snapshot duplicates the result text; leaving it
    // out understated live state by up to half and defeated the byte
    // bound this estimate feeds.
    (task.verification?.submittedText?.length ?? 0);
  for (const message of task.thread ?? []) bytes += message.message.length + 128;
  return bytes;
}

/**
 * What every state broadcast needs from the archive: how many
 * archived tasks exist and their status counts — NOT the tasks
 * themselves. Parsing the whole archive for that (measured 116 MB /
 * 20k tasks) made the first broadcast pay a full parse and kept every
 * archived task resident forever. The summary is cached in memory
 * and in a small sidecar index next to the archive, validated against
 * the archive's size+mtime; the full archive is parsed only when
 * someone actually searches, opens, or exports old work.
 */
export interface ArchivedSummary {
  total: number;
  counts: Record<string, number>;
  /** Archived task id -> status, for de-duplicating against live tasks. */
  entries: Map<string, string>;
}

/**
 * One archived task's index entry (round 27): where its JSONL line
 * lives, so detail reads pread a single line and no-q search pages
 * from the index alone. The full archive used to be parsed whole
 * (measured 430 ms / +76 MB resident at 20k tasks) on the first
 * search/detail and kept forever; now only these small entries
 * (~180 B each) stay resident, in memory and in the v2 sidecar.
 */
interface ArchiveEntry {
  status: string;
  offset: number;
  length: number;
  createdAt: string;
  employeeId: string;
}

/**
 * JSON file store under data/ (gitignored). The interface is deliberately small so it
 * can be swapped for SQLite (node:sqlite) later without touching callers — see README roadmap.
 */
export class Store {
  private file: string;
  private archiveFile: string;
  private archiveIndexFile: string;
  private auditArchiveFile: string;
  private auditArchiveCountCache: { key: string; count: number } | null = null;
  private auditArchiveCache: { key: string; entries: AuditEntry[] } | null = null;
  private archiveIndexCache: {
    key: string;
    entries: Map<string, ArchiveEntry>;
    summary: ArchivedSummary;
  } | null = null;
  state: OfficeState;
  /** Called after every persisted mutation; index.ts broadcasts it over WebSocket. */
  onSave: (() => void) | null = null;
  /**
   * When the previous process last saved, captured before this process
   * stamps its own saves. The scheduler uses it to report routine
   * firings missed while the app was closed. Null on first run and on
   * state files written before this existed (nothing to compare).
   */
  previousLastSeenAt: string | null = null;
  /**
   * Set by the shutdown handler before anything is stopped (#78),
   * mirroring config.stopping for code that holds the store. Queued
   * tasks are parked at the same moment (parkQueuedTasksForShutdown),
   * so a dispatch pump turn during shutdown finds nothing to start.
   */
  stopping = false;

  constructor(dataDir: string) {
    // State, archive, and backups hold confidential prompts, drafts,
    // and results: owner-only directory and files (0600/0700), same
    // standard as config.local.json. Modes are best-effort on Windows.
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dataDir, 0o700);
    } catch {
      /* existing dir owned oddly; file modes below still apply */
    }
    this.file = join(dataDir, 'state.json');
    this.archiveFile = join(dataDir, 'task-archive.jsonl');
    this.archiveIndexFile = join(dataDir, 'task-archive-index.json');
    this.auditArchiveFile = join(dataDir, 'audit-archive.jsonl');
    const loaded = this.loadStateFile();
    if (loaded) {
      const themeQuarantined = quarantineCorruptTheme(loaded, dataDir);
      // Upgrade path: older data is migrated step by step, but only
      // after a backup copy exists. Migration is pure and runs
      // before any write, so a failure leaves the original file
      // exactly as it was (see server/migrate.ts).
      const loadedVersion = loaded.meta?.schemaVersion ?? 1;
      const backup =
        loadedVersion < STATE_SCHEMA_VERSION
          ? backupBeforeMigration(this.file, join(dataDir, 'backups'), 'state', loadedVersion)
          : null;
      let migratedState: ReturnType<typeof migrateState>;
      try {
        migratedState = migrateState(loaded);
      } catch (err) {
        // Only now may the message mention the backup: it exists.
        if (err instanceof MigrationError && backup && !err.backupSaved) {
          throw new MigrationError(err.what, err.detail, true);
        }
        throw err;
      }
      const { value, fromVersion, migrated } = migratedState;
      this.state = value;
      this.previousLastSeenAt = this.state.meta?.lastSeenAt ?? null;
      this.archiveAuditOverflow();
      const appVersion = process.env.AQ_APP_VERSION;
      const upgradedApp = Boolean(
        appVersion && this.state.meta?.appVersion && this.state.meta.appVersion !== appVersion,
      );
      if (migrated) {
        this.state.meta = {
          ...this.state.meta,
          schemaVersion: STATE_SCHEMA_VERSION,
          ...(appVersion ? { appVersion } : {}),
          upgradeNotice: {
            fromVersion,
            toVersion: STATE_SCHEMA_VERSION,
            at: new Date().toISOString(),
          },
        };
        this.audit(
          'config.migrated',
          `Company data updated from format ${fromVersion} to ${STATE_SCHEMA_VERSION}; ` +
            `pre-update backup saved as ${backup}`,
        );
        console.log(
          `Agent Quarter updated your saved company data (format ${fromVersion} -> ` +
            `${STATE_SCHEMA_VERSION}). Your company and settings carried over; ` +
            `a backup of the old format is in ${backup}`,
        );
        normalizeLoadedState(this.state);
        if (!this.save()) {
          console.error(
            'Agent Quarter migrated your data in memory but could not write it yet; ' +
              'it will keep retrying, and the pre-migration backup is untouched.',
          );
        }
      } else if (upgradedApp) {
        this.state.meta = {
          ...this.state.meta,
          appVersion,
          upgradeNotice: {
            fromVersion: STATE_SCHEMA_VERSION,
            toVersion: STATE_SCHEMA_VERSION,
            at: new Date().toISOString(),
          },
        };
        normalizeLoadedState(this.state);
        this.save();
      } else {
        if (appVersion && !this.state.meta?.appVersion) {
          this.state.meta = { ...this.state.meta, appVersion };
        }
        if (normalizeLoadedState(this.state) || themeQuarantined) this.save();
      }
      // Restart-repair audit entries may push past the live bound.
      this.archiveAuditOverflow();
    } else {
      this.state = seedState(process.env.AQ_LOCALE === 'zh-TW' ? 'zh-TW' : 'en');
      this.state.meta = {
        ...this.state.meta,
        schemaVersion: STATE_SCHEMA_VERSION,
        ...(process.env.AQ_APP_VERSION ? { appVersion: process.env.AQ_APP_VERSION } : {}),
      };
      this.save();
    }
  }

  /**
   * Parse state.json. Bad content (truncated, hand-mangled, wrong
   * shape) is quarantined beside the original for rescue and the
   * office reseeds instead of refusing to open. A read error is NOT
   * bad content (#77): a momentarily locked file used to be renamed
   * away and replaced with a fresh sample company — and when the
   * rename also failed, the sample was saved over the good file.
   * loadPersistedJson retries reads, then throws with the file
   * untouched; a failed quarantine rename throws too, so the
   * constructor's seed-and-save can never overwrite the original.
   */
  private loadStateFile(): OfficeState | null {
    // Downgrade guard first: data saved by a newer app must be
    // refused untouched — never quarantined as "broken" and never
    // reseeded over. A file that does not parse at all falls through
    // to the quarantine path below.
    if (existsSync(this.file)) {
      try {
        const peek = JSON.parse(readFileSync(this.file, 'utf8')) as {
          meta?: Record<string, unknown>;
        };
        assertNotFromFuture(peek?.meta, 'company data', STATE_SCHEMA_VERSION);
      } catch (err) {
        if (err instanceof Error && err.name === 'DowngradeError') throw err;
        if (err instanceof Error && err.name === 'MigrationError') throw err;
        /* unparseable: loadPersistedJson quarantines it below */
      }
    }
    const loaded = loadPersistedJson(this.file, 'its saved company data', (parsed) => {
      const state = parsed as OfficeState;
      const arrays = ['departments', 'employees', 'models', 'tasks', 'routines', 'approvals', 'audit'];
      if (
        !state ||
        typeof state !== 'object' ||
        arrays.some((key) => !Array.isArray((state as unknown as Record<string, unknown>)[key]))
      ) {
        throw new Error('saved company data has an unexpected shape');
      }
      state.meta = state.meta && typeof state.meta === 'object' ? state.meta : {};
      return state;
    });
    if (!loaded && existsSync(this.file)) {
      // Quarantine moved the broken file away, so this cannot happen;
      // guard anyway so a future refactor cannot seed over real data.
      throw new Error(
        `Agent Quarter could not load ${this.file} and will not overwrite it. ` +
          'Move the file aside yourself, then start again.',
      );
    }
    return loaded;
  }

  private saveRetryTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Persist, but never throw: a full disk or a read-only folder must
   * not crash the scheduler/dispatch paths or turn a mutation that
   * already happened in memory into a misleading 500 (the user would
   * retry and duplicate it). Failure is recorded in meta.saveError,
   * pushed to the UI as a warning banner, and retried until it lands.
   */
  save(): boolean {
    this.state.meta = { ...this.state.meta, lastSeenAt: new Date().toISOString() };
    try {
      this.archiveOldFinishedTasks();
      const tmp = `${this.file}.tmp`;
      // Compact JSON: this file is rewritten on every mutation, and
      // pretty-printing only made each synchronous write bigger.
      const { saveError: _dropped, ...meta } = this.state.meta;
      writeFileSync(tmp, JSON.stringify({ ...this.state, meta }), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const firstFailure = !this.state.meta.saveError;
      this.state.meta = { ...this.state.meta, saveError: detail };
      if (firstFailure) {
        console.error(`Agent Quarter could not save its data: ${detail}. Retrying in the background.`);
      }
      if (!this.saveRetryTimer) {
        this.saveRetryTimer = setTimeout(() => {
          this.saveRetryTimer = null;
          this.save();
        }, 5000);
        this.saveRetryTimer.unref?.();
      }
      this.onSave?.();
      return false;
    }
    const recovered = Boolean(this.state.meta.saveError);
    if (recovered) {
      const { saveError: _dropped, ...meta } = this.state.meta;
      this.state.meta = meta;
    }
    this.onSave?.();
    return true;
  }

  /**
   * Move finished tasks beyond the retention bound to the archive
   * file. Runs inside save() with hysteresis so it is not paid on
   * every mutation. The archive append happens before the state
   * write: a crash in between leaves a task in both places, which
   * search/detail de-duplicate by id — never in neither.
   */
  private archiveOldFinishedTasks(): void {
    const terminal = new Set<string>(TERMINAL_STATUSES);
    const pendingTaskIds = new Set(
      this.state.approvals.filter((a) => a.status === 'pending').map((a) => a.taskId),
    );
    const newestRoutineTaskIds = new Set<string>();
    const routinesSeen = new Set<string>();
    for (const task of this.state.tasks) {
      if (task.routineId && !routinesSeen.has(task.routineId)) {
        routinesSeen.add(task.routineId);
        newestRoutineTaskIds.add(task.id);
      }
    }
    const archivable = this.state.tasks.filter(
      (task) =>
        terminal.has(task.status) && !pendingTaskIds.has(task.id) && !newestRoutineTaskIds.has(task.id),
    );
    const archivableBytes = archivable.reduce((sum, task) => sum + taskTextBytes(task), 0);
    // Hysteresis on both bounds so archiving is not paid per mutation.
    if (archivable.length <= ARCHIVE_TRIGGER && archivableBytes <= RETAIN_TERMINAL_BYTES * 1.25) return;
    // Keep the newest tasks that fit BOTH bounds (tasks are stored
    // newest first); always keep a floor of the newest so the board
    // never empties just because results are long.
    let keep = 0;
    let keptBytes = 0;
    for (const task of archivable) {
      const bytes = taskTextBytes(task);
      if (keep >= RETAIN_TERMINAL_TASKS) break;
      if (keep >= RETAIN_TERMINAL_MIN && keptBytes + bytes > RETAIN_TERMINAL_BYTES) break;
      keep += 1;
      keptBytes += bytes;
    }
    const excess = archivable.slice(keep);
    if (excess.length === 0) return;
    const excessIds = new Set(excess.map((task) => task.id));
    const lineList = excess.map((task) =>
      JSON.stringify({
        schemaVersion: ARCHIVE_SCHEMA_VERSION,
        task,
        approvals: this.state.approvals.filter((a) => a.taskId === task.id),
      }),
    );
    // A previous append torn by a full disk or crash leaves a
    // half-written last line (#76). Appending straight after it put
    // this batch's first task on that broken line, where the reader
    // skips it — and the task was already out of the live list.
    // Terminate the torn line first so every new task starts clean.
    const needsNewline = archiveNeedsNewline(this.archiveFile);
    const preAppendSize = existsSync(this.archiveFile) ? statSync(this.archiveFile).size : 0;
    const payload = `${needsNewline ? '\n' : ''}${lineList.join('\n')}\n`;
    appendFileSync(this.archiveFile, payload, { mode: 0o600 });
    // Byte offsets for the v2 index (round 27). Buffer.byteLength,
    // not string length: zh-TW text is multi-byte.
    let offset = preAppendSize + (needsNewline ? 1 : 0);
    const appended: Array<[string, ArchiveEntry]> = excess.map((task, i) => {
      const length = Buffer.byteLength(lineList[i]);
      const entry: ArchiveEntry = {
        status: task.status,
        offset,
        length,
        createdAt: task.createdAt,
        employeeId: task.employeeId,
      };
      offset += length + 1;
      return [task.id, entry];
    });
    this.noteArchivedInIndex(appended, Buffer.byteLength(payload));
    this.state.tasks = this.state.tasks.filter((task) => !excessIds.has(task.id));
    this.state.approvals = this.state.approvals.filter((a) => !excessIds.has(a.taskId));
    this.audit(
      'history.archived',
      `Archived ${excess.length} older finished tasks to task-archive.jsonl (kept on this computer, still searchable)`,
    );
  }
  /**
   * Archived finished tasks, newest first. Streaming collect with
   * NO resident cache (round 27): callers that need everything
   * (export) pay transiently; search/detail use the index below.
   */
  archivedTasks(): Task[] {
    if (!existsSync(this.archiveFile)) return [];
    const byId = new Map<string, Task>();
    this.scanArchiveLines((task) => {
      if (task) byId.set(task.id, task);
    });
    return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * One archived task by id: index lookup + pread of its single
   * JSONL line (round 27; was a full-archive parse kept resident).
   * The line is verified — a same-size/same-mtime external edit
   * makes the offset point at someone else's task, so on mismatch
   * the index is rebuilt by scan once and the lookup retried.
   */
  archivedTaskById(id: string): Task | null {
    for (let attempt = 0; attempt < 2; attempt++) {
      const entries = this.archiveIndex();
      const entry = entries?.get(id);
      if (!entry) return null;
      const task = this.readArchivedLine(entry);
      if (task && task.id === id) return task;
      this.archiveIndexCache = null;
      // Force the rebuild now so the retry (and the sidecar) use
      // offsets scanned from the file as it actually is.
      this.archiveIndex(true);
    }
    return null;
  }

  /**
   * Search/page live + archived history with bounded memory
   * (round 27), same semantics as publicState.queryTasks: newest
   * first, live copy wins over an archived duplicate, last archive
   * line wins, preview-truncated page. Without search text the
   * archive side comes from the index alone and only the page's
   * lines are read; with text it streams the archive keeping only
   * lightweight match refs (full-text search has no inverted index,
   * so it costs a scan — but never resident task text).
   */
  queryTaskHistory(state: OfficeState, query: TaskQuery): TaskPage {
    const needle = (query.q ?? '').trim().toLowerCase();
    const employeeName = new Map(state.employees.map((e) => [e.id, e.name]));
    const liveIds = new Set(state.tasks.map((task) => task.id));
    const matches = (task: Task): boolean => {
      if (query.employeeId && task.employeeId !== query.employeeId) return false;
      if (query.statuses?.length && !query.statuses.includes(task.status)) return false;
      if (!needle) return true;
      if (query.hide?.(task)) return false;
      const haystack = [
        task.title,
        task.prompt,
        task.draft ?? '',
        task.result ?? '',
        task.error ?? '',
        employeeName.get(task.employeeId) ?? '',
      ]
        .join('\n')
        .toLowerCase();
      return haystack.includes(needle);
    };
    interface Ref {
      createdAt: string;
      status: string;
      live?: Task;
      entry?: ArchiveEntry;
      id: string;
    }
    const refs: Ref[] = state.tasks
      .filter(matches)
      .map((task) => ({ createdAt: task.createdAt, status: task.status, live: task, id: task.id }));
    if (!needle) {
      const entries = this.archiveIndex();
      if (entries) {
        for (const [id, entry] of entries) {
          if (liveIds.has(id)) continue;
          if (query.employeeId && entry.employeeId !== query.employeeId) continue;
          if (query.statuses?.length && !query.statuses.includes(entry.status as Task['status'])) continue;
          refs.push({ createdAt: entry.createdAt, status: entry.status, entry, id });
        }
      }
    } else if (existsSync(this.archiveFile)) {
      // Last line wins, including when the last copy stops matching.
      const matched = new Map<string, Ref>();
      this.scanArchiveLines((task, entry) => {
        if (!task || liveIds.has(task.id)) return;
        if (matches(task)) {
          matched.set(task.id, { createdAt: task.createdAt, status: task.status, entry, id: task.id });
        } else {
          matched.delete(task.id);
        }
      });
      refs.push(...matched.values());
    }
    refs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const counts: Record<string, number> = {};
    for (const ref of refs) counts[ref.status] = (counts[ref.status] ?? 0) + 1;
    const offset = Number.isFinite(query.offset) ? Math.max(0, Math.floor(query.offset as number)) : 0;
    const limit = Number.isFinite(query.limit)
      ? Math.min(100, Math.max(1, Math.floor(query.limit as number)))
      : 30;
    const terminal = new Set<string>(TERMINAL_STATUSES);
    const page: Task[] = [];
    for (const ref of refs.slice(offset, offset + limit)) {
      const task = ref.live ?? (ref.entry ? this.readArchivedLine(ref.entry) : null);
      if (!task || task.id !== ref.id) continue;
      page.push(terminal.has(task.status) ? previewTask(task) : task);
    }
    return { tasks: page, total: refs.length, counts };
  }

  /**
   * Archive totals for state broadcasts, without parsing (or keeping)
   * the archived tasks. Derived from the v2 index (memory, then
   * sidecar, then one streaming rebuild scan).
   */
  archivedSummary(): ArchivedSummary {
    const entries = this.archiveIndex();
    if (!entries) return { total: 0, counts: {}, entries: new Map() };
    return this.archiveIndexCache!.summary;
  }

  /**
   * The archive index: memory cache, then the v2 sidecar (validated
   * against the archive's exact size+mtime — a future mtime from a
   * clock skew or restore is fine as long as it matches; mismatch
   * rebuilds), then a streaming scan that rewrites the sidecar.
   * A v1 sidecar has no offsets, so it reads as stale and migrates.
   */
  private archiveIndex(forceRebuild = false): Map<string, ArchiveEntry> | null {
    if (!existsSync(this.archiveFile)) return null;
    const stat = statSync(this.archiveFile);
    const key = `${stat.mtimeMs}:${stat.size}`;
    if (!forceRebuild && this.archiveIndexCache?.key === key) return this.archiveIndexCache.entries;
    const entries =
      (!forceRebuild && this.readArchiveIndexSidecar(key, stat.size)) || this.scanArchiveIndex();
    this.rememberArchiveIndex(key, entries);
    return entries;
  }

  private rememberArchiveIndex(key: string, entries: Map<string, ArchiveEntry>): void {
    const counts: Record<string, number> = {};
    const summaryEntries = new Map<string, string>();
    for (const [id, entry] of entries) {
      counts[entry.status] = (counts[entry.status] ?? 0) + 1;
      summaryEntries.set(id, entry.status);
    }
    this.archiveIndexCache = {
      key,
      entries,
      summary: { total: entries.size, counts, entries: summaryEntries },
    };
    // Best-effort sidecar: a failed index write only costs one
    // rebuild scan next start; it must never fail a save.
    try {
      const [mtimeMs, size] = key.split(':').map(Number);
      const tmp = `${this.archiveIndexFile}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({
          version: 2,
          archiveSize: size,
          archiveMtimeMs: mtimeMs,
          entries: [...entries].map(([id, e]) => [
            id,
            e.status,
            e.offset,
            e.length,
            e.createdAt,
            e.employeeId,
          ]),
        }),
        { mode: 0o600 },
      );
      renameSync(tmp, this.archiveIndexFile);
    } catch {
      /* index is a cache, not the record */
    }
  }

  private readArchiveIndexSidecar(key: string, archiveSize: number): Map<string, ArchiveEntry> | null {
    try {
      const parsed = JSON.parse(readFileSync(this.archiveIndexFile, 'utf8')) as {
        version?: unknown;
        archiveSize?: unknown;
        archiveMtimeMs?: unknown;
        entries?: unknown;
      };
      const [mtimeMs, size] = key.split(':').map(Number);
      if (
        parsed.version !== 2 ||
        parsed.archiveSize !== size ||
        parsed.archiveMtimeMs !== mtimeMs ||
        !Array.isArray(parsed.entries)
      ) {
        return null;
      }
      const entries = new Map<string, ArchiveEntry>();
      for (const entry of parsed.entries) {
        if (
          !Array.isArray(entry) ||
          typeof entry[0] !== 'string' ||
          typeof entry[1] !== 'string' ||
          !Number.isInteger(entry[2]) ||
          !Number.isInteger(entry[3]) ||
          (entry[2] as number) < 0 ||
          (entry[3] as number) <= 0 ||
          (entry[2] as number) + (entry[3] as number) > archiveSize ||
          typeof entry[4] !== 'string' ||
          typeof entry[5] !== 'string'
        ) {
          return null;
        }
        entries.set(entry[0], {
          status: entry[1],
          offset: entry[2] as number,
          length: entry[3] as number,
          createdAt: entry[4],
          employeeId: entry[5],
        });
      }
      return entries;
    } catch {
      return null;
    }
  }

  /** Rebuild the index by streaming the archive; keeps no task text. */
  private scanArchiveIndex(): Map<string, ArchiveEntry> {
    const entries = new Map<string, ArchiveEntry>();
    this.scanArchiveLines((task, entry) => {
      if (task) entries.set(task.id, entry);
    });
    return entries;
  }

  /**
   * Stream the archive line by line in 1 MB chunks (memory bounded
   * by the longest line, not the file), reporting each parsed task
   * with its byte offset/length. Torn lines and records from a
   * newer app version are skipped, never mangled (same as before).
   */
  private scanArchiveLines(visit: (task: Task | null, entry: ArchiveEntry) => void): void {
    let fd: number;
    try {
      fd = openSync(this.archiveFile, 'r');
    } catch {
      return;
    }
    try {
      const chunk = Buffer.alloc(1024 * 1024);
      let carry = Buffer.alloc(0);
      let carryOffset = 0;
      let position = 0;
      const emit = (line: Buffer, offset: number) => {
        if (line.length === 0) return;
        let task: Task | null = null;
        try {
          const parsed = JSON.parse(line.toString('utf8')) as { task?: Task };
          if (!isFutureArchiveRecord(parsed) && parsed.task?.id) task = parsed.task;
        } catch {
          /* a torn line from a crash is skipped, not fatal */
        }
        visit(task, {
          status: task?.status ?? '',
          offset,
          length: line.length,
          createdAt: task?.createdAt ?? '',
          employeeId: task?.employeeId ?? '',
        });
      };
      for (;;) {
        const read = readSync(fd, chunk, 0, chunk.length, position);
        if (read === 0) break;
        position += read;
        let buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read);
        let start = 0;
        for (;;) {
          const nl = buf.indexOf(0x0a, start);
          if (nl === -1) break;
          emit(buf.subarray(start, nl), carryOffset + start);
          start = nl + 1;
        }
        carry = Buffer.from(buf.subarray(start));
        carryOffset += start;
        buf = Buffer.alloc(0);
      }
      if (carry.length > 0) emit(carry, carryOffset);
    } finally {
      closeSync(fd);
    }
  }

  /** Pread and parse one indexed archive line; null when unreadable. */
  private readArchivedLine(entry: ArchiveEntry): Task | null {
    let fd: number;
    try {
      fd = openSync(this.archiveFile, 'r');
    } catch {
      return null;
    }
    try {
      const buf = Buffer.alloc(entry.length);
      const read = readSync(fd, buf, 0, entry.length, entry.offset);
      if (read !== entry.length) return null;
      const parsed = JSON.parse(buf.toString('utf8')) as { task?: Task };
      if (isFutureArchiveRecord(parsed) || !parsed.task?.id) return null;
      return parsed.task;
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Fold a just-appended batch into the index/sidecar so the next
   * broadcast/search stays cheap. If no valid index is at hand,
   * leave the stale sidecar in place — its size/mtime no longer
   * match, so the next archiveIndex() rebuilds it honestly. The
   * sidecar is rewritten whole per archive batch (measured ~17 ms
   * at 20k entries, and batches are hysteresis-gated); an append
   * journal was not worth its own torn-line surface.
   */
  private noteArchivedInIndex(appended: Array<[string, ArchiveEntry]>, appendedBytes: number): void {
    try {
      const stat = statSync(this.archiveFile);
      const key = `${stat.mtimeMs}:${stat.size}`;
      const cached = this.archiveIndexCache;
      const current =
        cached && Number(cached.key.split(':')[1]) === stat.size - appendedBytes
          ? cached.entries
          : this.readArchiveIndexSidecarForAppend(stat.size - appendedBytes);
      if (!current) {
        this.archiveIndexCache = null;
        return;
      }
      const entries = new Map(current);
      for (const [id, entry] of appended) entries.set(id, entry);
      this.rememberArchiveIndex(key, entries);
    } catch {
      this.archiveIndexCache = null;
    }
  }

  /**
   * The pre-append sidecar, trusted as a base to extend only when it
   * describes exactly the archive as it was before this append
   * (same byte size); anything else rebuilds from a scan instead.
   */
  private readArchiveIndexSidecarForAppend(preAppendSize: number): Map<string, ArchiveEntry> | null {
    try {
      const parsed = JSON.parse(readFileSync(this.archiveIndexFile, 'utf8')) as {
        version?: unknown;
        archiveSize?: unknown;
        entries?: unknown;
      };
      if (parsed.version !== 2 || parsed.archiveSize !== preAppendSize || !Array.isArray(parsed.entries)) {
        return null;
      }
      // Reuse the strict entry validation against the pre-append size.
      const mtimeMs = (parsed as { archiveMtimeMs?: unknown }).archiveMtimeMs;
      if (typeof mtimeMs !== 'number') return null;
      return this.readArchiveIndexSidecar(`${mtimeMs}:${preAppendSize}`, preAppendSize);
    } catch {
      return null;
    }
  }

  audit(action: string, detail: string): void {
    // Coalesce repeated scenery edits (#33): a colour-picker drag must not
    // flood the 500-entry log and push out approvals/execute history.
    if (action === 'theme.updated' && this.state.audit[0]?.action === 'theme.updated') {
      this.state.audit[0] = { ...this.state.audit[0], at: new Date().toISOString(), detail };
      return;
    }
    this.state.audit.unshift({
      id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
      action,
      detail,
    });
    this.archiveAuditOverflow();
  }

  /**
   * Move audit entries past the live bound to audit-archive.jsonl
   * (append-only, owner-only) instead of dropping them: the log is
   * the evidence trail for approvals and outward actions, so losing
   * the oldest entries silently (the pre-round-32 slice) destroyed
   * exactly the history a later dispute needs. Append happens
   * before the live trim; if the append fails the entries stay live
   * (state grows) rather than vanishing. Search/export merge the
   * archive back in, de-duplicated by id, so a crash between append
   * and trim counts each entry once.
   */
  private archiveAuditOverflow(): void {
    if (this.state.audit.length <= RETAIN_AUDIT_ENTRIES) return;
    const overflow = this.state.audit.slice(RETAIN_AUDIT_ENTRIES);
    try {
      appendFileSync(
        this.auditArchiveFile,
        overflow.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
        { mode: 0o600 },
      );
      try {
        chmodSync(this.auditArchiveFile, 0o600);
      } catch {
        /* mode is best-effort on Windows */
      }
    } catch (err) {
      console.error(
        `Agent Quarter could not archive older audit entries (${String(err instanceof Error ? err.message : err)}); ` +
          'keeping them in the live log instead of dropping them.',
      );
      return;
    }
    this.state.audit = this.state.audit.slice(0, RETAIN_AUDIT_ENTRIES);
  }

  /**
   * Archived audit entries, newest first; torn/foreign lines skipped.
   * Parsed result cached by size+mtime (same key as the count cache):
   * search and export call this per request, and re-reading +
   * re-parsing the whole archive each time measured 200-280 ms at
   * 50k entries, blocking every other request. Callers must not
   * mutate the returned array.
   */
  readArchivedAudit(): AuditEntry[] {
    let key: string;
    try {
      const stat = statSync(this.auditArchiveFile);
      key = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      this.auditArchiveCache = null;
      return [];
    }
    if (this.auditArchiveCache?.key === key) return this.auditArchiveCache.entries;
    let raw: string;
    try {
      raw = readFileSync(this.auditArchiveFile, 'utf8');
    } catch {
      return [];
    }
    const entries: AuditEntry[] = [];
    const seen = new Set<string>();
    // Lines were appended oldest-batch first, newest-first within a
    // batch, so reversing every line yields newest first overall.
    for (const line of raw.split('\n').reverse()) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as AuditEntry;
        if (!parsed || typeof parsed.id !== 'string' || seen.has(parsed.id)) continue;
        seen.add(parsed.id);
        entries.push(parsed);
      } catch {
        /* torn final line from a crash mid-append: skip it */
      }
    }
    this.auditArchiveCache = { key, entries };
    return entries;
  }

  /** Archived audit count for broadcast totals, cached by size+mtime. */
  auditArchiveCount(): number {
    let key: string;
    try {
      const stat = statSync(this.auditArchiveFile);
      key = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return 0;
    }
    if (this.auditArchiveCountCache?.key === key) return this.auditArchiveCountCache.count;
    const count = this.readArchivedAudit().length;
    this.auditArchiveCountCache = { key, count };
    return count;
  }
}

/**
 * A theme whose format version is unreadable (hand-edited to a string,
 * say) must not brick startup: the broken design is copied aside for
 * rescue, the office boots with the default design, and a plain
 * warning says what happened. A theme from a NEWER version (integer
 * above ours) is left alone — that is a downgrade, not corruption,
 * and themeFromState already falls back without destroying it.
 */
function quarantineCorruptTheme(state: OfficeState, dataDir: string): boolean {
  const corruptVersion = (theme: unknown): boolean => {
    if (!theme || typeof theme !== 'object' || Array.isArray(theme)) return false;
    const version = (theme as Record<string, unknown>).schemaVersion;
    return (
      version !== undefined && (typeof version !== 'number' || !Number.isInteger(version) || version < 1)
    );
  };
  const quarantined: Record<string, unknown> = {};
  if (corruptVersion(state.theme)) {
    quarantined.theme = state.theme;
    delete state.theme;
  }
  if (Array.isArray(state.themePresets)) {
    const kept = state.themePresets.filter((preset) => !corruptVersion(preset?.theme));
    if (kept.length !== state.themePresets.length) {
      quarantined.themePresets = state.themePresets.filter((preset) => corruptVersion(preset?.theme));
      state.themePresets = kept;
    }
  }
  if (Object.keys(quarantined).length === 0) return false;
  let savedAs = '';
  try {
    const backupDir = join(dataDir, 'backups');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    savedAs = join(backupDir, `theme-quarantine-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(savedAs, JSON.stringify(quarantined, null, 2), { mode: 0o600 });
  } catch {
    /* warning below simply omits the rescue path */
  }
  console.warn(
    'Agent Quarter could not read your saved office design (its format version is not readable), ' +
      'so the office opened with the default design instead. Your company and settings are untouched' +
      (savedAs ? `; the broken design was kept in ${savedAs} in case you want to rescue it.` : '.'),
  );
  return true;
}

/**
 * Repair persisted state after a restart. Returns true when anything changed.
 * - Tasks left 'running'/'queued' by a previous process can never finish:
 *   mark them 'interrupted' with an audit entry instead of stuck forever,
 *   except outward execute-phase tasks (#27): one that was running may
 *   already have acted, so it becomes 'needs_verification' (check first,
 *   never "dispatch again"); one that was only queued never started, so
 *   it returns to 'awaiting_approval' with a fresh pending approval.
 * - Employees reset to idle, except those genuinely awaiting approval.
 * - One-time migration: strip the old seed's implicit mock fallback so a
 *   failed real run can no longer silently complete with fake output.
 *   (Mock can be re-added explicitly in Organization settings afterwards.)
 * - Fill in fields added after older state files were written.
 */
export function normalizeLoadedState(state: OfficeState): boolean {
  let changed = false;
  const now = new Date().toISOString();
  const audit = (action: string, detail: string) => {
    state.audit.unshift({
      id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: now,
      action,
      detail,
    });
    // No trim here: the Store archives overflow to
    // audit-archive.jsonl after load (round 32), never drops it.
  };

  // Hand-edited state must not turn the string "false" (truthy!) into
  // a safety flag: every boolean field is true only when it is exactly
  // boolean true. This runs before anything reads outward/confidential/
  // internal/enabled below or at dispatch time.
  const forceBool = (record: Record<string, unknown>, field: string) => {
    if (record[field] === undefined) return;
    const next = record[field] === true;
    if (record[field] !== next) {
      record[field] = next;
      changed = true;
    }
  };
  for (const department of state.departments) {
    forceBool(department as unknown as Record<string, unknown>, 'confidentialOnlyInternal');
  }
  for (const employee of state.employees) {
    forceBool(employee as unknown as Record<string, unknown>, 'isLead');
    // Standing instructions (added after some state files were written):
    // absent is fine; a non-text or over-long hand edit is repaired here
    // so dispatch/export never meet a shape they did not promise.
    if (employee.instructions !== undefined && typeof employee.instructions !== 'string') {
      employee.instructions = undefined;
      changed = true;
    } else if (typeof employee.instructions === 'string' && employee.instructions.length > 4000) {
      employee.instructions = employee.instructions.slice(0, 4000);
      changed = true;
    }
  }
  for (const model of state.models) {
    forceBool(model as unknown as Record<string, unknown>, 'internal');
  }
  for (const routine of state.routines) {
    const record = routine as unknown as Record<string, unknown>;
    forceBool(record, 'enabled');
    forceBool(record, 'outward');
    forceBool(record, 'confidential');
    // Missed/skipped run notes (round 23): a hand-edited count, date or
    // reason must not render nonsense on the routine card. Absent is
    // fine (older state files); wrong shapes are repaired to empty.
    for (const field of ['missedCount', 'skippedCount'] as const) {
      const value = routine[field];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
        routine[field] = 0;
        changed = true;
      }
    }
    for (const field of ['lastMissedAt', 'lastSkippedAt'] as const) {
      const value = routine[field];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        routine[field] = null;
        changed = true;
      }
    }
    if (
      routine.lastSkipReason !== undefined &&
      routine.lastSkipReason !== null &&
      routine.lastSkipReason !== 'overlap' &&
      routine.lastSkipReason !== 'failed' &&
      routine.lastSkipReason !== 'budget'
    ) {
      routine.lastSkipReason = null;
      changed = true;
    }
    if (
      routine.lastSkipError !== undefined &&
      routine.lastSkipError !== null &&
      typeof routine.lastSkipError !== 'string'
    ) {
      routine.lastSkipError = null;
      changed = true;
    } else if (typeof routine.lastSkipError === 'string' && routine.lastSkipError.length > 1200) {
      routine.lastSkipError = routine.lastSkipError.slice(0, 1200);
      changed = true;
    }
  }
  // Company continuation default: hand-edited nonsense falls back to
  // the built-in default instead of looping forever or never.
  if (state.defaultMaxRounds !== undefined) {
    const cleaned = maxRoundsOf(state.defaultMaxRounds);
    if (cleaned !== state.defaultMaxRounds) {
      state.defaultMaxRounds = cleaned;
      changed = true;
    }
  }
  // Verification policy: hand-edited shapes are rebuilt field by
  // field (only an explicit boolean false turns the gate off).
  if (state.verificationPolicy !== undefined) {
    const cleaned = normalizeVerificationPolicy(state.verificationPolicy);
    if (JSON.stringify(cleaned) !== JSON.stringify(state.verificationPolicy)) {
      state.verificationPolicy = cleaned;
      changed = true;
    }
  }
  for (const model of state.models) {
    if (
      model.capabilityTier !== undefined &&
      model.capabilityTier !== 'limited' &&
      model.capabilityTier !== 'standard'
    ) {
      model.capabilityTier = undefined;
      changed = true;
    }
  }
  for (const task of state.tasks) {
    const record = task as unknown as Record<string, unknown>;
    forceBool(record, 'outward');
    forceBool(record, 'confidential');
    forceBool(record, 'draftIsMock');
    forceBool(record, 'resultIsMock');
    forceBool(record, 'executeAttempted');
    forceBool(record, 'historyTruncated');
    // Continuation loop state: repair hand-edited shapes so dispatch
    // and the UI never meet a round counter they cannot trust. A
    // needs_attention task keeps its partial result/next step; only
    // the counters are clamped.
    if (task.continuation !== undefined) {
      const cont = task.continuation as unknown as Record<string, unknown> | null;
      if (!cont || typeof cont !== 'object' || Array.isArray(cont)) {
        task.continuation = undefined;
        changed = true;
      } else {
        const maxRounds = maxRoundsOf(cont.maxRounds, state.defaultMaxRounds);
        const round =
          typeof cont.round === 'number' && Number.isInteger(cont.round) && cont.round >= 1
            ? Math.min(cont.round, MAX_CONTINUATION_ROUNDS + 20)
            : 1;
        const rounds = (Array.isArray(cont.rounds) ? cont.rounds : [])
          .filter(
            (r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && !Array.isArray(r),
          )
          .slice(-MAX_CONTINUATION_ROUNDS)
          .map((r) => ({
            round: typeof r.round === 'number' && Number.isInteger(r.round) && r.round >= 1 ? r.round : 1,
            at: typeof r.at === 'string' ? r.at : now,
            status: r.status === 'complete' ? ('complete' as const) : ('incomplete' as const),
            nextStep: typeof r.nextStep === 'string' ? r.nextStep.slice(0, 2000) : '',
            phase: r.phase === 'draft' ? ('draft' as const) : ('execute' as const),
          }));
        const next = {
          maxRounds,
          round,
          status:
            cont.status === 'complete' || cont.status === 'incomplete'
              ? (cont.status as 'complete' | 'incomplete')
              : undefined,
          nextStep: typeof cont.nextStep === 'string' ? cont.nextStep.slice(0, 2000) : undefined,
          rounds,
          stopRequested: cont.stopRequested === true ? true : undefined,
          pendingHandoff:
            cont.pendingHandoff &&
            typeof cont.pendingHandoff === 'object' &&
            typeof (cont.pendingHandoff as Record<string, unknown>).to === 'string'
              ? {
                  to: String((cont.pendingHandoff as Record<string, unknown>).to).slice(0, 200),
                  note:
                    typeof (cont.pendingHandoff as Record<string, unknown>).note === 'string'
                      ? String((cont.pendingHandoff as Record<string, unknown>).note).slice(0, 2000)
                      : '',
                }
              : undefined,
        };
        if (JSON.stringify(next) !== JSON.stringify(task.continuation)) {
          task.continuation = next;
          changed = true;
        }
      }
    }
  }
  for (const task of state.tasks) {
    if (task.tier !== undefined && !isTaskTier(task.tier)) {
      task.tier = 'routine';
      changed = true;
    }
    if (task.verification === undefined) continue;
    const raw = task.verification as unknown as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      task.verification = undefined;
      changed = true;
      continue;
    }
    const tier = isTaskTier(raw.tier) ? raw.tier : (task.tier ?? 'routine');
    const evidenceRequired = raw.evidenceRequired === true;
    const reviewerRequired = raw.reviewerRequired === true;
    const states = ['not_required', 'awaiting_evidence', 'awaiting_review', 'approved', 'needs_attention'];
    const next: TaskVerification = {
      tier,
      policyEnabled: raw.policyEnabled !== false,
      evidenceRequired,
      reviewerRequired,
      reviewerMode:
        raw.reviewerMode === 'manager' || raw.reviewerMode === 'employee' ? raw.reviewerMode : 'auto',
      policyReviewerEmployeeId:
        typeof raw.policyReviewerEmployeeId === 'string' ? raw.policyReviewerEmployeeId.slice(0, 100) : null,
      authorEmployeeId: typeof raw.authorEmployeeId === 'string' ? raw.authorEmployeeId : task.employeeId,
      authorName: typeof raw.authorName === 'string' ? raw.authorName.slice(0, 200) : '',
      authorDepartmentId:
        typeof raw.authorDepartmentId === 'string' ? raw.authorDepartmentId : task.departmentId,
      reviewerEmployeeId:
        typeof raw.reviewerEmployeeId === 'string' ? raw.reviewerEmployeeId.slice(0, 100) : null,
      reviewerName: typeof raw.reviewerName === 'string' ? raw.reviewerName.slice(0, 200) : null,
      state: states.includes(String(raw.state))
        ? (raw.state as TaskVerification['state'])
        : evidenceRequired || reviewerRequired
          ? 'awaiting_evidence'
          : 'not_required',
      resumeState:
        raw.resumeState === 'awaiting_review' || raw.resumeState === 'awaiting_evidence'
          ? raw.resumeState
          : undefined,
      attempts:
        typeof raw.attempts === 'number' && Number.isInteger(raw.attempts) && raw.attempts >= 0
          ? Math.min(raw.attempts, 1000)
          : 0,
      reviewAttempts:
        typeof raw.reviewAttempts === 'number' &&
        Number.isInteger(raw.reviewAttempts) &&
        raw.reviewAttempts >= 0
          ? Math.min(raw.reviewAttempts, 1000)
          : 0,
      lastReason: typeof raw.lastReason === 'string' ? raw.lastReason.slice(0, 4000) : undefined,
      feedback: typeof raw.feedback === 'string' ? raw.feedback.slice(0, 4000) : undefined,
      limitedBrainUpgrade: raw.limitedBrainUpgrade === true ? true : undefined,
      submittedKind:
        raw.submittedKind === 'draft' ? 'draft' : raw.submittedKind === 'result' ? 'result' : undefined,
      submittedText: typeof raw.submittedText === 'string' ? raw.submittedText.slice(0, 100000) : undefined,
      submittedIsMock: raw.submittedIsMock === true ? true : undefined,
      pendingHandoff:
        raw.pendingHandoff &&
        typeof raw.pendingHandoff === 'object' &&
        typeof (raw.pendingHandoff as Record<string, unknown>).to === 'string'
          ? {
              to: String((raw.pendingHandoff as Record<string, unknown>).to).slice(0, 200),
              note:
                typeof (raw.pendingHandoff as Record<string, unknown>).note === 'string'
                  ? String((raw.pendingHandoff as Record<string, unknown>).note).slice(0, 2000)
                  : '',
            }
          : undefined,
    };
    if (JSON.stringify(next) !== JSON.stringify(task.verification)) {
      task.verification = next;
      changed = true;
    }
    if (!task.tier) task.tier = tier;
  }
  if (state.meta) {
    const meta = state.meta as unknown as Record<string, unknown>;
    forceBool(meta, 'mockFallbackStripped');
    forceBool(meta, 'companyCreated');
  }

  for (const task of state.tasks) {
    if (task.phase === undefined) {
      task.phase = task.outward && !task.draft ? 'draft' : 'execute';
      changed = true;
    }
    if (task.draft === undefined) {
      task.draft = null;
      changed = true;
    }
    if (task.draftModelUsedId === undefined) {
      task.draftModelUsedId = null;
      changed = true;
    }
    if (task.draftIsMock === undefined) {
      task.draftIsMock = false;
      changed = true;
    }
    if (task.resultIsMock === undefined) {
      task.resultIsMock = false;
      changed = true;
    }
    if (task.executeAttempted === undefined) {
      // Legacy state predates the flag (#28): a needs_verification task
      // by definition may already have acted.
      task.executeAttempted = task.status === 'needs_verification';
      changed = true;
    }
    delete task.waitingFor;
    if (task.status === 'running' || task.status === 'queued') {
      const wasRunning = task.status === 'running';
      if (task.verification?.state === 'awaiting_review') {
        // Restart during a verification review: the review itself
        // acts on nothing outward, and the submitted work is
        // preserved unverified — Continue resumes the review.
        task.status = 'needs_attention';
        task.verification.state = 'needs_attention';
        task.verification.resumeState = 'awaiting_review';
        task.error =
          'Server restarted during verification, so this work is preserved but not verified or marked done. Continue it to resume the review, pass it to a colleague, or cancel it.';
        audit('task.needs_attention', `"${task.title}" verification interrupted by server restart`);
      } else if (task.outward && task.phase === 'execute' && wasRunning) {
        // The action may already have happened before the restart (#27).
        // Same care as an execute failure/timeout: check first, and let
        // the boss mark it done, close it, or approve again (#28).
        task.status = 'needs_verification';
        task.executeAttempted = true;
        task.error =
          'Server restarted while the execute phase was running. The outward action may already have happened, so it was NOT retried automatically. Check whether it went through; then mark it done, close it, or approve again only if it did not happen.';
        audit(
          'task.needs_verification',
          `"${task.title}" was executing when the server restarted; check whether the action already happened`,
        );
      } else if (task.outward && task.phase === 'execute' && task.draft) {
        // Approved but only queued: nothing had started yet (#27), so
        // the approved draft simply waits for a fresh approval.
        task.status = 'awaiting_approval';
        task.error = task.executeAttempted
          ? 'Server restarted before this approved draft started executing again, but an earlier attempt may already have acted. Check whether it went through before approving again.'
          : 'Server restarted before the approved draft started executing, so nothing was sent yet. Approve again when ready.';
        if (!state.approvals.some((a) => a.taskId === task.id && a.status === 'pending')) {
          state.approvals.unshift({
            id: `approval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            taskId: task.id,
            status: 'pending',
            createdAt: now,
            decidedAt: null,
          });
        }
        audit(
          'task.awaiting_approval',
          `"${task.title}" was approved but had not started when the server restarted; awaiting a fresh approval${task.executeAttempted ? ' (earlier attempt may already have acted)' : ', nothing sent'}`,
        );
      } else {
        task.status = 'interrupted';
        task.error = 'Server restarted before this task finished; marked interrupted. Please dispatch again.';
        audit('task.interrupted', `"${task.title}" interrupted by server restart`);
      }
      task.updatedAt = now;
      changed = true;
    }
  }

  // Approval/task agreement (round 27): an orphan pending approval
  // on a finished task could resurrect it into the execute phase
  // (double-send), and an awaiting_approval task with no pending
  // approval is stuck forever — approve throws, nothing else moves
  // it. Repair both directions; decideApproval also refuses orphans
  // at runtime in case one appears without a restart.
  {
    const taskById = new Map(state.tasks.map((t) => [t.id, t]));
    for (const approval of state.approvals) {
      if (approval.status !== 'pending') continue;
      const task = taskById.get(approval.taskId);
      if (!task || task.status !== 'awaiting_approval') {
        approval.status = 'rejected';
        approval.decidedAt = now;
        changed = true;
        audit(
          'approval.orphan_closed',
          `Closed a leftover pending approval${task ? ` for "${task.title}" (task is ${task.status})` : ' for a task that no longer exists'}; nothing was executed`,
        );
      }
    }
    for (const task of state.tasks) {
      if (task.status !== 'awaiting_approval') continue;
      if (!state.approvals.some((a) => a.taskId === task.id && a.status === 'pending')) {
        state.approvals.unshift({
          id: `approval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          taskId: task.id,
          status: 'pending',
          createdAt: now,
          decidedAt: null,
        });
        changed = true;
        audit(
          'task.awaiting_approval',
          `"${task.title}" was awaiting approval with no approval to decide; restored one so it can be approved or rejected`,
        );
      }
    }
  }

  const awaitingEmployeeIds = new Set(
    state.tasks.filter((t) => t.status === 'awaiting_approval').map((t) => t.employeeId),
  );
  for (const employee of state.employees) {
    const next = awaitingEmployeeIds.has(employee.id) ? 'waiting' : 'idle';
    // An employee with a draft awaiting the boss is waiting, even if
    // a stale 'error' from before the restart says otherwise.
    if (employee.status !== next && (employee.status !== 'error' || next === 'waiting')) {
      employee.status = next;
      changed = true;
    }
    if (employee.currentTaskId !== null) {
      employee.currentTaskId = null;
      changed = true;
    }
  }

  // Repair reporting loops saved by older versions (#21): new loops are
  // rejected at the API, but a legacy A<->B loop would otherwise freeze
  // the employee form and make server validation reject unrelated edits.
  // Break each loop by moving one member to report to the boss.
  {
    const byId = new Map(state.employees.map((e) => [e.id, e]));
    for (const employee of state.employees) {
      if (employee.managerId === employee.id || (employee.managerId && !byId.has(employee.managerId))) {
        audit(
          'config.migrated',
          `Repaired reporting line: ${employee.name} now reports to the boss (was ${employee.managerId === employee.id ? 'their own manager' : 'a missing manager'})`,
        );
        employee.managerId = null;
        changed = true;
      }
    }
    for (const employee of state.employees) {
      const seen = new Set<string>([employee.id]);
      let cur = employee.managerId ? byId.get(employee.managerId) : undefined;
      while (cur) {
        if (seen.has(cur.id)) {
          audit(
            'config.migrated',
            `Repaired reporting loop: ${cur.name} now reports to the boss (loop detected in saved data)`,
          );
          cur.managerId = null;
          changed = true;
          break;
        }
        seen.add(cur.id);
        cur = cur.managerId ? byId.get(cur.managerId) : undefined;
      }
    }
  }

  // Legacy installs predate the setup wizard: mark a company that already
  // has real data so wizard close/skip and template replace treat it as
  // existing instead of a fresh seed (#22).
  if (!state.meta?.companyCreated && hasExistingData(state)) {
    state.meta = { ...state.meta, companyCreated: true };
    audit('config.migrated', 'Existing company detected from saved data; setup wizard will not replace it');
    changed = true;
  }

  if (!state.meta?.mockFallbackStripped) {
    let stripped = 0;
    for (const employee of state.employees) {
      if (employee.defaultModelId !== 'mock' && employee.fallbackModelIds.includes('mock')) {
        employee.fallbackModelIds = employee.fallbackModelIds.filter((id) => id !== 'mock');
        stripped += 1;
      }
    }
    state.meta = { ...state.meta, mockFallbackStripped: true };
    if (stripped > 0) {
      audit(
        'config.migrated',
        `Removed legacy seed mock fallback from ${stripped} employees to prevent fake completion`,
      );
    }
    changed = true;
  }
  return changed;
}

/** True when the archive exists, is non-empty, and does not end in a newline (#76). */
function archiveNeedsNewline(archiveFile: string): boolean {
  let fd: number;
  try {
    const { size } = statSync(archiveFile);
    if (size === 0) return false;
    fd = openSync(archiveFile, 'r');
    try {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      return last[0] !== 0x0a;
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing archive: the append creates it. Unreadable archive: let
    // the append itself surface the real error to save()'s retry path.
    return false;
  }
}

/**
 * Park every queued task before shutdown stops the running ones
 * (#78). Without this, the moment a stopped task ended, the dispatch
 * pump started the next waiting task — which then ran on alone after
 * the app exited, including approved outward work. Parking mirrors
 * what a restart would do to queued work (normalizeLoadedState), just
 * earlier: an approved outward draft that never started returns to
 * awaiting_approval with its approval intact; anything else is
 * interrupted and can be dispatched again after restart. Running
 * tasks are untouched here — shutdown kills their programs, and
 * their own completion path records the outcome. Returns how many
 * tasks were parked. The caller saves.
 */
export function parkQueuedTasksForShutdown(state: OfficeState): number {
  const now = new Date().toISOString();
  let parked = 0;
  for (const task of state.tasks) {
    if (task.status !== 'queued') continue;
    parked += 1;
    if (task.verification?.state === 'awaiting_review') {
      task.status = 'needs_attention';
      task.verification.state = 'needs_attention';
      task.verification.resumeState = 'awaiting_review';
      task.error =
        'Agent Quarter stopped before verification ran, so this work is preserved but not verified or marked done. Continue it to resume the review, pass it to a colleague, or cancel it.';
    } else if (task.outward && task.phase === 'execute' && task.draft) {
      task.status = 'awaiting_approval';
      task.error = task.executeAttempted
        ? 'Agent Quarter stopped before this approved draft started executing again, but an earlier attempt may already have acted. Check whether it went through before approving again.'
        : 'Agent Quarter stopped before the approved draft started executing, so nothing was sent yet. Approve again when ready.';
      if (!state.approvals.some((a) => a.taskId === task.id && a.status === 'pending')) {
        state.approvals.unshift({
          id: `approval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          taskId: task.id,
          status: 'pending',
          createdAt: now,
          decidedAt: null,
        });
      }
      const employee = state.employees.find((e) => e.id === task.employeeId);
      if (employee && employee.currentTaskId === null && employee.status !== 'error') {
        employee.status = 'waiting';
      }
    } else {
      task.status = 'interrupted';
      task.error =
        'Agent Quarter stopped before this task started; marked interrupted. Please dispatch again.';
    }
    task.updatedAt = now;
    state.audit.unshift({
      id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: now,
      action: 'task.parked_shutdown',
      detail: `"${task.title}" was waiting when Agent Quarter stopped; it was not started`,
    });
  }
  // Overflow past the live bound archives on next start / audit().
  return parked;
}

/**
 * Keep the newest `keep` org backups in data/backups, delete older
 * ones. Every import/template writes one; without a bound the folder
 * grows forever. Only our own org-before-*.json names are touched.
 */
export function pruneBackups(backupDir: string, keep = 20): void {
  try {
    // #108: pre-migration settings copies are bounded too (their
    // keys are stripped on start; see scrubConfigBackups).
    const files = [
      ...readdirSync(backupDir)
        .filter((name) => /^org-before-.*\.json$/.test(name))
        .sort()
        .reverse()
        .slice(keep),
      ...readdirSync(backupDir)
        .filter((name) => /^pre-migration-config-.*\.json$/.test(name))
        .sort()
        .reverse()
        .slice(keep),
    ];
    for (const name of files) {
      try {
        unlinkSync(join(backupDir, name));
      } catch {
        /* a locked file stays; next backup retries the prune */
      }
    }
  } catch {
    /* no backup dir yet */
  }
}
