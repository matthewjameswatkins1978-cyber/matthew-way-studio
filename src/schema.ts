/**
 * Durable job schema, status machine and version handling.
 *
 * Pure: no Pi, no filesystem, no git. Everything here is deterministic and
 * unit-testable, because the runtime's value comes from state that survives
 * compaction, restart and model replacement.
 *
 * Lifecycle vocabulary follows the MCP Tasks pattern (WORKING /
 * INPUT_REQUIRED / COMPLETE / FAILED) renamed to Matthew-facing terms:
 * NEEDS_HUMAN is a first-class resumable state, not a failure.
 */

import { currentRuleSnapshot, legacyRuleSnapshot, parseRuleSnapshot, type RuleSnapshot } from "./rules.js";

export const SCHEMA_VERSION = 3;

export const STATUSES = ["WORKING", "WAITING_REVIEW", "WAITING_HANDOFF", "NEEDS_HUMAN", "COMPLETE", "PARTIAL", "FAILED"] as const;
export type JobStatus = (typeof STATUSES)[number];

export type BlockerKind =
  | "credential"
  | "authentication"
  | "access"
  | "account-action"
  | "external-service"
  | "physical-interaction"
  | "judgement"
  | "irreversible-choice"
  | "external-approval"
  | "stalled"
  | "other";

export const BLOCKER_KINDS: readonly BlockerKind[] = [
  "credential",
  "authentication",
  "access",
  "account-action",
  "external-service",
  "physical-interaction",
  "judgement",
  "irreversible-choice",
  "external-approval",
  "stalled",
  "other",
];

export interface CheckEvidence {
  name: string;
  /** "pending" means undecided (queued/running/unknown) and never covers acceptance. */
  status: "pass" | "fail" | "skip" | "pending";
  detail?: string;
  at: string;
  /** Revision the check was actually observed against. Stale evidence never covers a newer tree. */
  rev?: string;
  /** Whether the working tree was dirty when the check ran. */
  dirty?: boolean;
  /** Who produced the observation: the harness ("machine") or the model's own report ("model"). */
  observed_by?: "machine" | "model";
  /**
   * 1-based acceptance items this check evidences. COMPLETE requires every
   * acceptance item to be covered by at least one passing check.
   */
  accepts?: number[];
}

export interface JobContract {
  objective: string;
  scope: string[];
  authority: string[];
  constraints: string[];
  acceptance: string[];
  attention: string[];
}

export interface JobRepo {
  root: string;
  remote: string;
  branch: string;
  base_sha: string;
  current_sha: string;
  dirty_at_start: boolean;
}

export interface JobReconciliation {
  at: string;
  note: string;
}

export interface JobProgress {
  milestone: string;
  next_action: string;
  attempts: number;
  child_work: string;
  /** Small corrected assumptions/crossed wires. They preserve history without restarting the mission. */
  reconciliations: JobReconciliation[];
}

export interface JobEvidence {
  checks: CheckEvidence[];
  commits: string[];
  pushed_shas: string[];
  artifacts: string[];
  /**
   * 1-based acceptance items a human explicitly confirmed. Recorded ONLY on
   * the NEEDS_HUMAN resume edge (after a real human turn), never claimed
   * mid-flight: agent-supplied assertions without that provenance are refused.
   */
  human_confirmed: number[];
}

export interface JobMemory {
  /** used | not-needed | unavailable — how Lantern actually featured in this mission. */
  lantern: "used" | "not-needed" | "unavailable";
  lantern_refs: string[];
  decisions_loaded: string[];
}

export interface JobBlocker {
  kind: BlockerKind;
  reason: string;
  exact_human_need: string;
  state_preserved: string;
  resume_condition: string;
  /** Stable digest of the need, so the same missing thing is never asked twice. */
  signature: string;
  times_raised: number;
}

export interface JobDogfood {
  status: "none" | "pending" | "done";
  checks: string[];
}

export interface JobContinuation {
  allowed: boolean;
  runs: number;
  /** Consecutive auto-continuations that produced no progress signature change. */
  unchanged_streak: number;
  /** Consecutive provider/agent errors. */
  error_streak: number;
  last_signature: string;
  reason: string;
}

export interface ReviewWaitTarget {
  repository: string;
  pull_request: number;
  url: string;
  branch: string;
  head_sha: string;
  job_id: string;
  worker_session_id: string;
  requested_review: "general" | "approval" | "correction";
  requested_at: string;
}
/**
 * WRJI-001 gate identity. A reviewer wait is a gate on a named dependency, not
 * a terminal state and not an approval: it records exactly what evidence the
 * wait was opened against so duplicate evidence is deduped and only new
 * material evidence reopens the gate.
 */
export interface ReviewGate {
  /** Stable job + attempt + dependency + revision identity. */
  gate_id: string;
  /** What this gate actually waits on, e.g. "review" or "release-approval". */
  dependency_key: string;
  /** Evidence that must exist before the gate can pass. */
  required_evidence: string[];
  /** Digest of the material evidence recorded when the gate opened. */
  evidence_digest: string;
  entered_at: string;
  /**
   * Set once when an authorised reviewer approval is consumed. Approval is
   * one-shot: replaying it must never approve a second time.
   */
  approval_consumed_at?: string;
}
/**
 * WRJI-002 cross-component binding: the Switchboard job and attempt this
 * Studio gate belongs to. Studio never performs the remote work, so this record
 * is what lets an inbound typed outcome be matched against local truth instead
 * of trusted on its own word.
 */
export interface BridgeBinding {
  transport: "switchboard.v1";
  /** Switchboard logical job id (stable across attempts). */
  job_id: string;
  /** Dispatch attempt this gate is bound to. */
  attempt_id: string;
  /** Studio gate identity, so the two halves cannot drift apart. */
  gate_id: string;
  /** Material-evidence digest at binding time. */
  evidence_digest: string;
  repo: string;
  head_sha: string;
  reviewer: string;
  bound_at: string;
}
/**
 * Durable handoff-wait target for WAITING_HANDOFF (peer handoffs, not reviews).
 *
 * Mirrors ReviewWaitTarget discipline: exact run/worker/branch/head identity so a
 * wake can only fire for the intended worker on the recorded checkout.
 */
export interface HandoffWaitTarget {
  run_id: string;
  role: string;
  repository: string;
  issue: number;
  /** Highest GitHub comment id already observed; the poll cursor. */
  cursor: string;
  /** Peer role expected to hand off, when known. */
  expected_from?: string;
  /** Handoff message type required, when known. */
  required_type?: string;
  branch: string;
  head_sha: string;
  job_id: string;
  worker_session_id: string;
  entered_at: string;
}
export interface JobState extends JobContract {
  schema_version: number;
  job_id: string;
  /** The Pi session that owns this mission; prevents shared-worktree state bleed. */
  worker_session_id?: string;
  status: JobStatus;
  repo: JobRepo;
  progress: JobProgress;
  evidence: JobEvidence;
  memory: JobMemory;
  blocker?: JobBlocker;
  review_wait?: ReviewWaitTarget;
  /** Present while a reviewer gate is open; kept after reopen for provenance. */
  review_gate?: ReviewGate;
  /** Cross-component identity for this gate, when it belongs to a Switchboard job. */
  bridge?: BridgeBinding;
  handoff_wait?: HandoffWaitTarget;
  human_dogfood: JobDogfood;
  continuation: JobContinuation;
  /** Exact operating rules pinned when the mission began. */
  rules: RuleSnapshot;
  packet: { sha256: string; bytes: number; path: string };
  result?: { outcome: "COMPLETE" | "PARTIAL" | "FAILED"; summary: string; receipt?: string };
  created_at: string;
  updated_at: string;
}

/**
 * Edges of the status machine. Self-edges are legal so re-affirming the same
 * state is idempotent instead of throwing at a tool boundary.
 */
const TRANSITIONS: Record<JobStatus, readonly JobStatus[]> = {
  WORKING: ["WORKING", "WAITING_REVIEW", "WAITING_HANDOFF", "NEEDS_HUMAN", "COMPLETE", "PARTIAL", "FAILED"],
  WAITING_REVIEW: ["WAITING_REVIEW", "WORKING", "NEEDS_HUMAN", "FAILED"],
  WAITING_HANDOFF: ["WAITING_HANDOFF", "WORKING", "NEEDS_HUMAN", "FAILED"],
  NEEDS_HUMAN: ["NEEDS_HUMAN", "WORKING", "FAILED"],
  COMPLETE: ["COMPLETE", "WORKING"],
  PARTIAL: ["PARTIAL", "WORKING"],
  FAILED: ["FAILED", "WORKING", "NEEDS_HUMAN"],
};

export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function terminalStatus(status: JobStatus): boolean {
  return status === "COMPLETE" || status === "PARTIAL" || status === "FAILED";
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * Coerce sloppy status spellings instead of inventing a verdict.
 *
 * The first-letter shortcut this replaced was wrong in both directions:
 * "success" starts with s and was recorded as SKIPPED, while "pending",
 * "queued" and "running" fell through to PASS. A pending CI job was therefore
 * a green check. Undecided and unknown values are now "pending", which can
 * never cover acceptance.
 */
export function coerceCheckStatus(value: unknown): CheckEvidence["status"] {
  const raw = String(value ?? "pass").toLowerCase().replace(/[_-]+/g, " ").trim();
  if (raw === "ok" || raw === "green" || raw.startsWith("pass") || raw.startsWith("success") || raw === "succeeded") return "pass";
  if (raw === "red" || raw === "error" || raw.startsWith("fail") || raw.startsWith("errored")) return "fail";
  if (raw.startsWith("skip") || raw === "ignored" || raw === "neutral" || raw.startsWith("cancel")) return "skip";
  return "pending";
}
function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
}

function clampAccepts(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: number[] = [];
  for (const entry of value) {
    if (typeof entry === "number" && Number.isInteger(entry) && entry >= 1 && !out.includes(entry)) out.push(entry);
    if (out.length >= 32) break;
  }
  return out.length ? out : undefined;
}

function clampInt(value: unknown, min: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.trunc(value)) : fallback;
}

export class JobParseError extends Error {}

/**
 * Accept an unknown blob from disk and return a valid v1 job.
 *
 * Unknown-but-newer schema versions are rejected rather than guessed at; the
 * caller preserves the file and starts clean. Missing/older versions are
 * migrated forward with defaults.
 */
function normalizeReviewWait(value: unknown): ReviewWaitTarget | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) throw new JobParseError("review_wait is not an object");
  const raw = value as Record<string, unknown>;
  const requestedReview = str(raw.requested_review);
  if (requestedReview !== "general" && requestedReview !== "approval" && requestedReview !== "correction") throw new JobParseError("review_wait has an unknown requested_review");
  const target: ReviewWaitTarget = {
    repository: str(raw.repository),
    pull_request: clampInt(raw.pull_request, 0, 0),
    url: str(raw.url),
    branch: str(raw.branch),
    head_sha: str(raw.head_sha),
    job_id: str(raw.job_id),
    worker_session_id: str(raw.worker_session_id),
    requested_review: requestedReview === "approval" || requestedReview === "correction" ? requestedReview : "general",
    requested_at: str(raw.requested_at),
  };
  if (!target.repository || !target.pull_request || !target.url || !target.branch || !/^[0-9a-f]{40}$/i.test(target.head_sha) || !target.job_id || !target.worker_session_id || !target.requested_at) {
    throw new JobParseError("review_wait is missing its exact PR, head, job or worker identity");
  }
  return target;
}
/** Accept an unknown handoff-wait blob or reject it; same strictness as review waits. */
function normalizeHandoffWait(value: unknown): HandoffWaitTarget | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) throw new JobParseError("handoff_wait is not an object");
  const raw = value as Record<string, unknown>;
  const target: HandoffWaitTarget = {
    run_id: str(raw.run_id),
    role: str(raw.role),
    repository: str(raw.repository),
    issue: clampInt(raw.issue, 0, 0),
    cursor: str(raw.cursor),
    branch: str(raw.branch),
    head_sha: str(raw.head_sha),
    job_id: str(raw.job_id),
    worker_session_id: str(raw.worker_session_id),
    entered_at: str(raw.entered_at),
  };
  const expectedFrom = str(raw.expected_from);
  if (expectedFrom) target.expected_from = expectedFrom;
  const requiredType = str(raw.required_type);
  if (requiredType) target.required_type = requiredType;
  if (!target.run_id || !target.role || !target.repository || !target.issue || !target.cursor || !target.branch || !/^[0-9a-f]{40}$/i.test(target.head_sha) || !target.job_id || !target.worker_session_id || !target.entered_at) {
    throw new JobParseError("handoff_wait is missing its exact run, role, inbox, branch, head, job or worker identity");
  }
  return target;
}
const BRIDGE_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX32 = /^[0-9a-f]{32}$/;

/**
 * Accept a stored bridge binding or reject it. A binding with a broken identity
 * would let a wrong job or attempt drive this mission, so every part is checked.
 */
function normalizeBridge(value: unknown): BridgeBinding | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) throw new JobParseError("bridge is not an object");
  const raw = value as Record<string, unknown>;
  const bridge: BridgeBinding = {
    transport: "switchboard.v1",
    job_id: str(raw.job_id),
    attempt_id: str(raw.attempt_id),
    gate_id: str(raw.gate_id).toLowerCase(),
    evidence_digest: str(raw.evidence_digest).toLowerCase(),
    repo: str(raw.repo),
    head_sha: str(raw.head_sha).toLowerCase(),
    reviewer: str(raw.reviewer),
    bound_at: str(raw.bound_at),
  };
  if (!BRIDGE_ID.test(bridge.job_id) || !BRIDGE_ID.test(bridge.attempt_id)) throw new JobParseError("bridge has an invalid job or attempt id");
  if (!HEX32.test(bridge.gate_id)) throw new JobParseError("bridge gate_id is not a studio gate identity");
  if (!HEX64.test(bridge.evidence_digest)) throw new JobParseError("bridge evidence_digest is not a sha256 digest");
  if (!HEX40.test(bridge.head_sha)) throw new JobParseError("bridge head_sha is not a revision");
  if (!bridge.repo || !bridge.reviewer || !bridge.bound_at) throw new JobParseError("bridge is missing repository, reviewer or binding time");
  return bridge;
}
/** Accept a stored gate blob or reject it; a gate without identity is not a gate. */
function normalizeReviewGate(value: unknown): ReviewGate | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) throw new JobParseError("review_gate is not an object");
  const raw = value as Record<string, unknown>;
  const gate: ReviewGate = {
    gate_id: str(raw.gate_id),
    dependency_key: str(raw.dependency_key) || "review",
    required_evidence: strList(raw.required_evidence),
    evidence_digest: str(raw.evidence_digest),
    entered_at: str(raw.entered_at),
  };
  if (typeof raw.approval_consumed_at === "string" && raw.approval_consumed_at) gate.approval_consumed_at = raw.approval_consumed_at;
  if (!gate.gate_id || !gate.evidence_digest || !gate.entered_at) throw new JobParseError("review_gate is missing its identity or evidence digest");
  return gate;
}
export function normalizeJob(raw: unknown): JobState {
  if (typeof raw !== "object" || raw === null) throw new JobParseError("job state is not an object");
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.schema_version === "number" ? obj.schema_version : 0;
  if (version > SCHEMA_VERSION) {
    throw new JobParseError(`job state schema_version ${version} is newer than runtime ${SCHEMA_VERSION}`);
  }
  const status = (str(obj.status) as JobStatus) || "WORKING";
  if (!STATUSES.includes(status)) throw new JobParseError(`unknown job status: ${status}`);

  const repo = (obj.repo ?? {}) as Record<string, unknown>;
  const progress = (obj.progress ?? {}) as Record<string, unknown>;
  const evidence = (obj.evidence ?? {}) as Record<string, unknown>;
  const memory = (obj.memory ?? {}) as Record<string, unknown>;
  const blocker = obj.blocker as Record<string, unknown> | undefined;
  const dogfood = (obj.human_dogfood ?? {}) as Record<string, unknown>;
  const cont = (obj.continuation ?? {}) as Record<string, unknown>;
  const packet = (obj.packet ?? {}) as Record<string, unknown>;
  const result = obj.result as Record<string, unknown> | undefined;
  const now = new Date().toISOString();

  const lanternMemory = str(memory.lantern);
  let rules: RuleSnapshot;
  if (obj.rules === undefined) {
    if (version >= 2) throw new JobParseError("job state v2 has no rules snapshot");
    // v0/v1 missions predate explicit rules. Pin their original behaviour
    // rather than silently upgrading an in-flight mission to today's rules.
    rules = legacyRuleSnapshot();
  } else {
    try {
      rules = parseRuleSnapshot(obj.rules);
    } catch (error) {
      throw new JobParseError(`invalid rules snapshot: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const job: JobState = {
    schema_version: SCHEMA_VERSION,
    job_id: str(obj.job_id) || `job-${Date.now().toString(36)}`,
    ...(typeof obj.worker_session_id === "string" && obj.worker_session_id ? { worker_session_id: obj.worker_session_id } : {}),
    status,
    ...(obj.review_wait === undefined ? {} : { review_wait: normalizeReviewWait(obj.review_wait) }),
    ...(obj.review_gate === undefined ? {} : { review_gate: normalizeReviewGate(obj.review_gate) }),
    ...(obj.bridge === undefined ? {} : { bridge: normalizeBridge(obj.bridge) }),
    ...(obj.handoff_wait === undefined ? {} : { handoff_wait: normalizeHandoffWait(obj.handoff_wait) }),
    objective: str(obj.objective),
    scope: strList(obj.scope),
    authority: strList(obj.authority),
    constraints: strList(obj.constraints),
    acceptance: strList(obj.acceptance),
    attention: strList(obj.attention),
    repo: {
      root: str(repo.root),
      remote: str(repo.remote),
      branch: str(repo.branch),
      base_sha: str(repo.base_sha),
      current_sha: str(repo.current_sha),
      dirty_at_start: repo.dirty_at_start === true,
    },
    progress: {
      milestone: str(progress.milestone),
      next_action: str(progress.next_action),
      attempts: clampInt(progress.attempts, 0, 0),
      child_work: str(progress.child_work),
      reconciliations: Array.isArray(progress.reconciliations)
        ? progress.reconciliations
            .map((r) => r as Record<string, unknown>)
            .filter((r) => typeof r?.note === "string" && r.note.trim().length > 0)
            .map((r) => ({ at: typeof r.at === "string" ? r.at : now, note: String(r.note).trim() }))
            .slice(-20)
        : [],
    },
    evidence: {
      checks: Array.isArray(evidence.checks)
        ? evidence.checks
            .map((c) => c as Record<string, unknown>)
            .filter((c) => typeof c?.name === "string")
            .map((c) => ({
              name: String(c.name),
              status: coerceCheckStatus(c.status),
              detail: typeof c.detail === "string" ? c.detail : undefined,
              at: typeof c.at === "string" ? c.at : now,
              accepts: clampAccepts(c.accepts),
              rev: typeof c.rev === "string" && /^[0-9a-f]{7,40}$/i.test(c.rev) ? c.rev.toLowerCase() : undefined,
              dirty: typeof c.dirty === "boolean" ? c.dirty : undefined,
              observed_by: c.observed_by === "machine" ? "machine" : c.observed_by === "model" ? "model" : undefined,
            }))
        : [],
      commits: strList(evidence.commits),
      pushed_shas: strList(evidence.pushed_shas),
      artifacts: strList(evidence.artifacts),
      human_confirmed: Array.isArray(evidence.human_confirmed)
        ? evidence.human_confirmed.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1).slice(0, 32)
        : [],
    },
    memory: {
      lantern: lanternMemory === "used" || lanternMemory === "unavailable" ? (lanternMemory as JobMemory["lantern"]) : "not-needed",
      lantern_refs: strList(memory.lantern_refs),
      decisions_loaded: strList(memory.decisions_loaded),
    },
    human_dogfood: {
      status: dogfood.status === "pending" || dogfood.status === "done" ? (dogfood.status as JobDogfood["status"]) : "none",
      checks: strList(dogfood.checks),
    },
    continuation: {
      allowed: cont.allowed === false ? false : true,
      runs: clampInt(cont.runs, 0, 0),
      unchanged_streak: clampInt(cont.unchanged_streak, 0, 0),
      error_streak: clampInt(cont.error_streak, 0, 0),
      last_signature: str(cont.last_signature),
      reason: str(cont.reason),
    },
    rules,
    packet: {
      sha256: str(packet.sha256),
      bytes: clampInt(packet.bytes, 0, 0),
      path: str(packet.path),
    },
    created_at: str(obj.created_at) || now,
    updated_at: str(obj.updated_at) || now,
  };

  if (blocker && typeof blocker === "object") {
    const kind = str(blocker.kind) as BlockerKind;
    job.blocker = {
      kind: BLOCKER_KINDS.includes(kind) ? kind : "other",
      reason: str(blocker.reason),
      exact_human_need: str(blocker.exact_human_need),
      state_preserved: str(blocker.state_preserved),
      resume_condition: str(blocker.resume_condition),
      signature: str(blocker.signature),
      times_raised: clampInt(blocker.times_raised, 1, 1),
    };
  }

  if (result && typeof result.outcome === "string") {
    job.result = {
      outcome: result.outcome === "PARTIAL" || result.outcome === "FAILED" ? result.outcome : "COMPLETE",
      summary: str(result.summary),
      receipt: typeof result.receipt === "string" ? result.receipt : undefined,
    };
  }

  if (job.review_wait && (job.review_wait.job_id !== job.job_id || job.review_wait.branch !== job.repo.branch || job.review_wait.head_sha.toLowerCase() !== job.repo.current_sha.toLowerCase())) {
    throw new JobParseError("review_wait identity does not match its job, branch and current head SHA");
  }
  if (job.handoff_wait && (job.handoff_wait.job_id !== job.job_id || job.handoff_wait.branch !== job.repo.branch || job.handoff_wait.head_sha.toLowerCase() !== job.repo.current_sha.toLowerCase())) {
    throw new JobParseError("handoff_wait identity does not match its job, branch and current head SHA");
  }
  // The two halves of one gate must agree: a bridge pointing at a different
  // gate than the open one is a crossed wire, not a recoverable detail.
  if (job.bridge && job.review_gate && job.bridge.gate_id !== job.review_gate.gate_id) {
    throw new JobParseError("bridge gate_id does not match the active review gate");
  }
  if (job.status === "WAITING_REVIEW" && !job.review_wait) throw new JobParseError("WAITING_REVIEW has no exact review target");
  if (job.status === "WAITING_HANDOFF" && !job.handoff_wait) throw new JobParseError("WAITING_HANDOFF has no exact handoff target");
  if (!job.objective) throw new JobParseError("job state has no objective");
  return job;
}

export function newJob(input: {
  jobId: string;
  contract: JobContract;
  repo: JobRepo;
  packet: { sha256: string; bytes: number; path: string };
  nextAction: string;
  now?: string;
}): JobState {
  const now = input.now ?? new Date().toISOString();
  return {
    schema_version: SCHEMA_VERSION,
    job_id: input.jobId,
    status: "WORKING",
    ...input.contract,
    repo: input.repo,
    progress: { milestone: "", next_action: input.nextAction, attempts: 0, child_work: "", reconciliations: [] },
    evidence: { checks: [], commits: [], pushed_shas: [], artifacts: [], human_confirmed: [] },
    memory: { lantern: "not-needed", lantern_refs: [], decisions_loaded: [] },
    human_dogfood: { status: "none", checks: [] },
    continuation: {
      allowed: true,
      runs: 0,
      unchanged_streak: 0,
      error_streak: 0,
      last_signature: "",
      reason: "mission seeded",
    },
    rules: currentRuleSnapshot(),
    packet: input.packet,
    created_at: now,
    updated_at: now,
  };
}

/**
 * Progress signature: what the runtime uses to decide whether the last
 * continuation actually moved the mission. Deterministic and cheap.
 */
export function progressSignature(job: JobState): string {
  // Evidence transition only: prose is not progress. Two defects made this
  // signature lie. Counting checks.length meant re-running the same named check
  // and changing fail -> pass left it unchanged, so real progress looked like a
  // stall. Including milestone/next_action wording meant an agent that merely
  // reworded its own prose counted as measurable progress, so the bounded
  // stop-loss in continuation.ts could never fire. The identity of recorded
  // evidence is the only part the runtime can actually observe.
  const checks = job.evidence.checks
    .map((c) => `${c.name}:${c.status}:${(c.accepts ?? []).join(",")}:@${c.rev ?? ""}`)
    .sort()
    .join(";");
  return [
    job.status,
    job.repo.current_sha,
    checks,
    job.evidence.commits.join(","),
    job.evidence.pushed_shas.join(","),
    job.evidence.artifacts.length,
    job.progress.reconciliations.length,
  ].join("|");
}

export function applyTransition(job: JobState, to: JobStatus): JobState {
  if (!canTransition(job.status, to)) {
    throw new JobParseError(`illegal job transition ${job.status} -> ${to}`);
  }
  return { ...job, status: to, updated_at: new Date().toISOString() };
}
