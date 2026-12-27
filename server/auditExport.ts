import type { AuditEntry, OfficeState } from '../shared/types.js';
import { csvCell } from './taskExport.js';

/**
 * Audit-log search + export (round 30). The state push carries only
 * the newest 60 entries, so anything older was invisible in the UI
 * even though the newest 500 are kept. These helpers search and
 * export the full kept log. Round 32: entries past the live 500
 * archive to audit-archive.jsonl instead of being dropped, and
 * search/export merge live + archived (de-duplicated by id).
 * Fields are whitelisted one by one, like
 * the task-history export: a smuggled field in a hand-edited state
 * file must never ride along into a file the user may share.
 */

export interface AuditPage {
  entries: AuditEntry[];
  /** Entries matching the search (before paging). */
  total: number;
  /** Entries kept in total (live + archived), search or not. */
  kept: number;
}

function clean(entry: AuditEntry): AuditEntry {
  // Load-time validation only checks audit is an array, so a
  // hand-edited state file could carry non-strings or huge text.
  const text = (value: unknown, max: number): string =>
    typeof value === 'string' ? value.slice(0, max) : '';
  return {
    id: text(entry.id, 100),
    at: text(entry.at, 40),
    action: text(entry.action, 100),
    detail: text(entry.detail, 4000),
  };
}

function mergedAudit(state: OfficeState, archived: AuditEntry[]): AuditEntry[] {
  const liveIds = new Set(state.audit.map((entry) => entry.id));
  return [...state.audit, ...archived.filter((entry) => !liveIds.has(entry.id))].map(clean);
}

export function queryAudit(
  state: OfficeState,
  options: { q?: string; offset?: number; limit?: number } = {},
  archived: AuditEntry[] = [],
): AuditPage {
  const q = options.q?.trim().toLowerCase();
  const all = mergedAudit(state, archived);
  const matched = q
    ? all.filter((entry) => entry.action.toLowerCase().includes(q) || entry.detail.toLowerCase().includes(q))
    : all;
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(500, Math.max(1, options.limit ?? 60));
  return {
    entries: matched.slice(offset, offset + limit),
    total: matched.length,
    kept: all.length,
  };
}

export interface AuditExport {
  kind: 'agent-quarter-audit-log';
  version: 1;
  exportedAt: string;
  companyName: string;
  counts: { total: number };
  entries: AuditEntry[];
}

export function buildAuditExport(state: OfficeState, archived: AuditEntry[] = []): AuditExport {
  const entries = mergedAudit(state, archived);
  return {
    kind: 'agent-quarter-audit-log',
    version: 1,
    exportedAt: new Date().toISOString(),
    companyName: state.companyName ?? '',
    counts: { total: entries.length },
    entries,
  };
}

export function auditToCsv(audit: AuditExport): string {
  const lines = ['at,action,detail'];
  for (const entry of audit.entries) {
    lines.push([csvCell(entry.at), csvCell(entry.action), csvCell(entry.detail)].join(','));
  }
  // BOM + CRLF so Excel opens UTF-8 (zh-TW details) correctly.
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
