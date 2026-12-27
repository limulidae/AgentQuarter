/**
 * Verification policy: who checks finished work before it counts as
 * done. This is MAIN-program policy (the office decides task tiers,
 * evidence rules, and reviewer assignment in Organization settings);
 * quarterd stays thin — it only executes the runs main hands it and
 * gatekeeps the host. See docs/verification.md and the division
 * table in docs/cloud-quarterd.md.
 *
 * The rule this exists for: an employee reporting "complete"
 * (AQ_STATUS) is a claim, not proof — especially from a weaker
 * model. For tiers that require it, the result must carry an
 * Evidence section and a reviewer employee must approve it before
 * the task can finish, whatever the author's brain reported.
 */

export type TaskTier = 'routine' | 'important' | 'critical';
export const TASK_TIERS: readonly TaskTier[] = ['routine', 'important', 'critical'];

export function isTaskTier(value: unknown): value is TaskTier {
  return value === 'routine' || value === 'important' || value === 'critical';
}

/** How the reviewer employee is picked for a tier. */
export type ReviewerMode =
  /** Author's manager, else their department lead, else any lead. */
  | 'auto'
  /** Author's manager (department lead acts when there is none). */
  | 'manager'
  /** One named employee for every task in this tier. */
  | 'employee';

export interface TierPolicy {
  /** Result must include a substantive Evidence section. */
  evidenceRequired: boolean;
  /** A reviewer employee must approve before the task finishes. */
  reviewerRequired: boolean;
  reviewerMode: ReviewerMode;
  /** Named reviewer when reviewerMode is 'employee'; else null. */
  reviewerEmployeeId: string | null;
  /**
   * Continuation round cap for tasks in this tier. Null = the
   * company default (OfficeState.defaultMaxRounds). A per-task cap
   * picked in the dispatch form still wins over both.
   */
  maxRounds: number | null;
}

export interface VerificationPolicy {
  /**
   * Master switch. Off = the old behavior exactly: the author's
   * complete report finishes the task, no evidence/reviewer gate,
   * even for important/critical tiers and limited brains.
   */
  enabled: boolean;
  tiers: Record<TaskTier, TierPolicy>;
}

/**
 * Defaults: routine work is ungated (today's behavior), important
 * and critical work must show evidence and pass a reviewer. Turning
 * the policy on therefore changes nothing until the boss actually
 * dispatches an important/critical task (or marks a brain limited).
 */
export const DEFAULT_VERIFICATION_POLICY: VerificationPolicy = {
  enabled: true,
  tiers: {
    routine: {
      evidenceRequired: false,
      reviewerRequired: false,
      reviewerMode: 'auto',
      reviewerEmployeeId: null,
      maxRounds: null,
    },
    important: {
      evidenceRequired: true,
      reviewerRequired: true,
      reviewerMode: 'auto',
      reviewerEmployeeId: null,
      maxRounds: null,
    },
    critical: {
      evidenceRequired: true,
      reviewerRequired: true,
      reviewerMode: 'auto',
      reviewerEmployeeId: null,
      maxRounds: 8,
    },
  },
};

function boolOr(value: unknown, fallback: boolean): boolean {
  // Only real booleans count: a hand-edited "false" string must not
  // silently flip a gate (the string is truthy), and a missing field
  // falls back to the tier default rather than to "off".
  return value === true ? true : value === false ? false : fallback;
}

function tierOr(raw: unknown, fallback: TierPolicy): TierPolicy {
  const record =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const mode = record.reviewerMode;
  const rounds = record.maxRounds;
  return {
    evidenceRequired: boolOr(record.evidenceRequired, fallback.evidenceRequired),
    reviewerRequired: boolOr(record.reviewerRequired, fallback.reviewerRequired),
    reviewerMode: mode === 'manager' || mode === 'employee' || mode === 'auto' ? mode : fallback.reviewerMode,
    reviewerEmployeeId:
      typeof record.reviewerEmployeeId === 'string' && record.reviewerEmployeeId.trim()
        ? record.reviewerEmployeeId.trim().slice(0, 100)
        : null,
    maxRounds:
      rounds === null
        ? null
        : typeof rounds === 'number' && Number.isInteger(rounds) && rounds >= 1
          ? Math.min(rounds, 20)
          : fallback.maxRounds,
  };
}

/**
 * A stored/imported policy, repaired field by field. Absent policy
 * (older state files, old backups) means the defaults above — which
 * leave routine work exactly as before.
 */
export function normalizeVerificationPolicy(raw: unknown): VerificationPolicy {
  const record =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const tiers =
    record.tiers && typeof record.tiers === 'object' && !Array.isArray(record.tiers)
      ? (record.tiers as Record<string, unknown>)
      : {};
  return {
    // Fail safe: only an explicit boolean false turns the gate off.
    enabled: record.enabled === false ? false : true,
    tiers: {
      routine: tierOr(tiers.routine, DEFAULT_VERIFICATION_POLICY.tiers.routine),
      important: tierOr(tiers.important, DEFAULT_VERIFICATION_POLICY.tiers.important),
      critical: tierOr(tiers.critical, DEFAULT_VERIFICATION_POLICY.tiers.critical),
    },
  };
}

/** The policy in force for a state that may predate the field. */
export function verificationPolicyOf(state: { verificationPolicy?: unknown }): VerificationPolicy {
  return normalizeVerificationPolicy(state.verificationPolicy);
}

/**
 * Per-task verification record, snapshotted from the policy at
 * dispatch time: changing Organization settings mid-task never
 * weakens (or strengthens) a task already in flight. The task's
 * employeeId/departmentId point at whoever runs next (author, then
 * reviewer, then author again on rejection); the author snapshot
 * here is how the work finds its way back.
 */
export interface TaskVerification {
  tier: TaskTier;
  /** Policy master switch at dispatch; off means no gate at all. */
  policyEnabled: boolean;
  evidenceRequired: boolean;
  reviewerRequired: boolean;
  reviewerMode: ReviewerMode;
  /** Named reviewer from the tier policy ('employee' mode), if any. */
  policyReviewerEmployeeId: string | null;
  authorEmployeeId: string;
  authorName: string;
  authorDepartmentId: string;
  /** Reviewer actually assigned for the current/last review. */
  reviewerEmployeeId: string | null;
  reviewerName: string | null;
  state:
    | 'not_required'
    | 'awaiting_evidence'
    | 'awaiting_review'
    | 'approved'
    /** Gate stopped honestly (cap/budget/cancel/no reviewer); see resumeState. */
    | 'needs_attention';
  /** Where Continue resumes from after a needs_attention stop. */
  resumeState?: 'awaiting_evidence' | 'awaiting_review';
  /** Verification cycles started (evidence bounces + reviews). */
  attempts: number;
  /** Reviewer runs so far (invalid verdicts re-ask, bounded). */
  reviewAttempts: number;
  /** Plain reason last sent back to the author / shown to the boss. */
  lastReason?: string;
  /** Feedback the author's next round must address (prompt context). */
  feedback?: string;
  /** True when a limited brain upgraded this task's gate. */
  limitedBrainUpgrade?: boolean;
  /** Draft vs result under review, preserved across the review run. */
  submittedKind?: 'draft' | 'result';
  submittedText?: string;
  submittedIsMock?: boolean;
  /** Author's per-task brain override, stashed while the reviewer
   *  runs on their own brain (round 37) and restored afterwards. */
  authorModelOverrideId?: string | null;
  /** Handoff the author asked for; fires only after approval. */
  pendingHandoff?: { to: string; note: string };
}

const EVIDENCE_HEADING =
  /^\s{0,3}(?:#{1,6}\s*)?(?:\*\*)?(evidence(?:\s+checked)?|files?\s+checked|links?\s+checked|sources?\s+checked|證據|证据|查證|查证)(?:\*\*)?\s*[:：]?\s*(.*)$/i;
const PLACEHOLDER = /^(none|n\/?a|no evidence|todo|tbd|pending|無|没有|沒有|待補|待补|-|—|\.)[。.!！]?$/i;

/**
 * Does this result carry a substantive Evidence section? The prompt
 * teaches exactly that heading ("Evidence:" listing the links,
 * files, or commands actually checked), in English or Chinese.
 * A heading with nothing real under it — empty, "none", "待補" —
 * does not count; neither does a stray link with no section, since
 * the author was told where evidence belongs and a weak model
 * quoting a URL mid-answer has not shown its checking.
 */
export function hasEvidenceSection(text: string): boolean {
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = EVIDENCE_HEADING.exec(lines[i]);
    if (!match) continue;
    const body: string[] = [];
    if (match[2]?.trim()) body.push(match[2].trim());
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j].trim();
      if (/^#{1,6}\s/.test(line)) break;
      if (/^AQ_(STATUS|RESULT|HANDOFF|REVIEW):/.test(line)) break;
      if (line) body.push(line.replace(/^[-*•]\s*/, ''));
    }
    const joined = body.join(' ').trim();
    if (joined.length >= 8 && !PLACEHOLDER.test(joined) && /[\p{L}\p{N}]/u.test(joined)) {
      return true;
    }
  }
  return false;
}

/** Structural employee shape the reviewer picker needs. */
export interface ReviewerCandidate {
  id: string;
  name: string;
  departmentId: string;
  managerId: string | null;
  isLead: boolean;
}

/**
 * Reviewer candidates in preference order for the tier's mode,
 * never including the author (nobody verifies their own work).
 * Dispatch picks the first candidate who may actually receive the
 * work (confidential eligibility, limited-brain preference);
 * an empty list means nobody can review, which dispatch surfaces
 * honestly instead of marking the task done.
 */
export function reviewerCandidates(
  mode: ReviewerMode,
  policyReviewerEmployeeId: string | null,
  author: ReviewerCandidate,
  employees: readonly ReviewerCandidate[],
): ReviewerCandidate[] {
  const byId = new Map(employees.map((e) => [e.id, e]));
  const manager = author.managerId ? byId.get(author.managerId) : undefined;
  const departmentLead = employees.find(
    (e) => e.departmentId === author.departmentId && e.isLead && e.id !== author.id,
  );
  const anyLead = employees.find(
    (e) => e.isLead && e.id !== author.id && e.id !== manager?.id && e.id !== departmentLead?.id,
  );
  const named = policyReviewerEmployeeId ? byId.get(policyReviewerEmployeeId) : undefined;
  const ordered =
    mode === 'employee'
      ? [named]
      : mode === 'manager'
        ? [manager, departmentLead]
        : [manager, departmentLead, anyLead];
  const seen = new Set<string>();
  return ordered.filter((e): e is ReviewerCandidate => {
    if (!e || e.id === author.id || seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  });
}
