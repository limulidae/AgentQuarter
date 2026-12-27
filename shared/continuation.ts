/**
 * Continuation-loop mechanics shared by main and quarterd.
 *
 * Architecture boundary: quarterd is thin — execution, session
 * binding, continuation mechanics (marker parsing, round counting,
 * cancel), budget counting on the host, deployment gatekeeping.
 * Policy lives in the main program's org settings: max rounds, task
 * tiering, verification rules, reviewer assignment. Main sends the
 * policy (round + maxRounds) with each dispatch; quarterd enforces
 * and reports the mechanics, and main decides what happens next
 * (next round, approval, budget reservation, verification hold).
 *
 * A `complete` marker is the employee's claim, not proof: when main
 * policy requires evidence/a reviewer, main holds the task instead
 * of marking it done (see docs/continuation.md).
 */

/**
 * Trailing marker block: the last non-empty lines, when they are all
 * AQ_* verdict lines (AQ_HANDOFF / AQ_RESULT / AQ_STATUS, any order,
 * instructed order is handoff, result, status-last). A marker quoted
 * mid-output with real text after it is content, not a verdict.
 */
// AQ_REVIEW is main's verification verdict marker (reviewer
// employee approving/rejecting submitted work); it rides in the
// same trailing block so it is stripped from stored text too.
const MARKER_PREFIXES = ['AQ_HANDOFF:', 'AQ_RESULT:', 'AQ_STATUS:', 'AQ_REVIEW:'] as const;

export function trailingMarkers(output: string): { lines: string[]; block: string[] } {
  const lines = output.split(/\r?\n/);
  const block: string[] = [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (trimmed === '') continue;
    if (!MARKER_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) break;
    block.unshift(trimmed);
  }
  return { lines, block };
}

export function withoutMarkerLines(lines: string[], markers: string[]): string {
  const drop = new Set(markers);
  return lines
    .filter((l) => !drop.has(l.trim()))
    .join('\n')
    .trimEnd();
}

/**
 * Continuation verdict: is the whole task actually finished, or does
 * the employee need another round? See docs/continuation.md.
 */
export interface ContinuationReport {
  status: 'complete' | 'incomplete';
  /** Concrete next step while incomplete ('' when complete/unstated). */
  nextStep: string;
  /** True when a trailing AQ_STATUS marker was present at all. */
  markerFound: boolean;
  /**
   * True when a trailing marker was present but unreadable or
   * ambiguous (bad JSON, unknown status, duplicated). That is never
   * read as complete: the loop continues (bounded by the round cap)
   * and asks the employee to restate, instead of faking done.
   */
  invalid: boolean;
  /** Output with the AQ_STATUS line(s) removed, for display/storage. */
  cleaned: string;
}

const COMPLETE_WORDS = new Set(['complete', 'completed', 'done', 'finished']);
const INCOMPLETE_WORDS = new Set([
  'incomplete',
  'in_progress',
  'in progress',
  'partial',
  'continue',
  'continuing',
]);

export function parseContinuation(output: string): ContinuationReport {
  const { lines, block } = trailingMarkers(output);
  const inBlock = block.filter((l) => l.startsWith('AQ_STATUS:'));
  if (inBlock.length === 0) {
    // No verdict (older brain, marker quoted mid-output only):
    // backward compatible — one round, treated as complete. The
    // prompt instructs every brain to always emit the marker.
    return { status: 'complete', nextStep: '', markerFound: false, invalid: false, cleaned: output };
  }
  const cleaned = withoutMarkerLines(lines, inBlock);
  const invalid = (nextStep: string): ContinuationReport => ({
    status: 'incomplete',
    nextStep,
    markerFound: true,
    invalid: true,
    cleaned,
  });
  if (inBlock.length !== 1) {
    return invalid('Restate your status with exactly one AQ_STATUS line and finish the remaining work.');
  }
  let parsed: { status?: unknown; nextStep?: unknown; next_step?: unknown; next?: unknown };
  try {
    parsed = JSON.parse(inBlock[0].slice('AQ_STATUS:'.length).trim()) as typeof parsed;
  } catch {
    return invalid('Restate your status with exactly one AQ_STATUS line and finish the remaining work.');
  }
  const word = typeof parsed.status === 'string' ? parsed.status.trim().toLowerCase() : '';
  const rawNext = parsed.nextStep ?? parsed.next_step ?? parsed.next;
  const nextStep = typeof rawNext === 'string' ? rawNext.trim().slice(0, 2000) : '';
  if (COMPLETE_WORDS.has(word)) {
    return { status: 'complete', nextStep: '', markerFound: true, invalid: false, cleaned };
  }
  if (INCOMPLETE_WORDS.has(word)) {
    return { status: 'incomplete', nextStep, markerFound: true, invalid: false, cleaned };
  }
  return invalid(
    nextStep || 'Restate your status with exactly one AQ_STATUS line and finish the remaining work.',
  );
}

/**
 * Policy main sends with a dispatch. quarterd enforces it
 * mechanically (refuses a round past the cap, counts rounds run,
 * honors cancel for cancelKey) but never invents or raises it.
 */
export interface ContinuationPolicy {
  /** 1-based round this dispatch runs. */
  round: number;
  /** Round cap from main policy (per task / company default). */
  maxRounds: number;
  /**
   * Stable key for cancel/counting across rounds (the office task
   * id; per-run wire ids differ). Defaults to the wire taskId.
   */
  cancelKey?: string;
}

/** Mechanics verdict quarterd returns with a result. */
export interface ContinuationVerdict {
  round: number;
  maxRounds: number;
  status: 'complete' | 'incomplete';
  nextStep: string;
  markerFound: boolean;
  invalid: boolean;
  /** Rounds quarterd has executed for this task key (its own count). */
  roundsRun: number;
}

/** Validate untrusted continuation policy; null when malformed. */
export function parseContinuationPolicy(raw: unknown): ContinuationPolicy | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  if (!Number.isInteger(m.round) || (m.round as number) < 1 || (m.round as number) > 100) return null;
  if (!Number.isInteger(m.maxRounds) || (m.maxRounds as number) < 1 || (m.maxRounds as number) > 100)
    return null;
  if (m.cancelKey !== undefined && (typeof m.cancelKey !== 'string' || m.cancelKey.length > 200)) return null;
  return {
    round: m.round as number,
    maxRounds: m.maxRounds as number,
    ...(typeof m.cancelKey === 'string' ? { cancelKey: m.cancelKey } : {}),
  };
}
