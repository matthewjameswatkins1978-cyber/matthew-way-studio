/**
 * WRJI-002: bind a Studio review gate to a real Switchboard job and attempt.
 *
 * Studio is one half of a two-component system. It never performs the remote
 * work, so it must never take a remote message's word for progress. This module
 * is the whole bridge, and every rule is stated as one of two things: "this
 * message matches local truth, so it may advance state" or "it does not, so it
 * is refused with a reason".
 *
 * The central idea is that a message cannot *create* evidence. It can only
 * point at an evidence digest Studio already holds. A continuation whose digest
 * matches the ledger reopens the gate; one whose digest the ledger does not hold
 * is refused, and one whose digest matches what the gate already opened against
 * is deduped. That single rule kills fabricated progress, duplicated execution
 * and replayed approvals at once.
 *
 * Pure: no network, no clock beyond an injected `now`, no filesystem.
 */

import { applyTransition, terminalStatus, type BridgeBinding, type JobState } from "./schema.js";
import { applyReviewerReassignment, evidenceDigest } from "./mission.js";

export const BRIDGE_TRANSPORT = "switchboard.v1" as const;

/** Outcomes Studio may emit. Completion and approval are deliberately absent. */
export const EMITTABLE_KINDS = ["job/accepted.v1", "job/continuation.v1", "job/blocked.v1"] as const;
export type EmittableKind = (typeof EMITTABLE_KINDS)[number];

/** Kinds Studio will map on the way in. */
export type BridgeKind = EmittableKind | "job/complete.v1" | "job/failed.v1";

export interface BridgeMessage {
  kind: string;
  message_id?: string;
  payload: Record<string, unknown>;
}

export type BridgeAction = "reopened" | "recorded" | "deduped" | "refused" | "accepted";

export interface BridgeResult {
  job: JobState;
  action: BridgeAction;
  reason: string;
}

export interface BindInput {
  job_id: string;
  attempt_id: string;
  repo: string;
  reviewer: string;
  now?: string;
}

const ID = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;

function refuse(job: JobState, reason: string): BridgeResult {
  return { job, action: "refused", reason };
}

/**
 * Bind the open gate to a Switchboard job/attempt.
 *
 * Refuses when there is no open gate, when the binding would point at a
 * different gate than the one open, or when the caller's claimed revision is
 * not the mission's live revision. The digest is taken from the ledger itself,
 * never from the caller: the binding records what Studio can prove, not what it
 * was told.
 */
export function bindGate(job: JobState, input: BindInput): BridgeResult {
  if (terminalStatus(job.status)) return refuse(job, `mission is ${job.status}; a bridge cannot be bound to a closed mission`);
  if (!job.review_gate || job.status !== "WAITING_REVIEW") return refuse(job, "no open review gate to bind");
  if (!ID.test(input.job_id)) return refuse(job, "job_id is not a valid Switchboard id");
  if (!ID.test(input.attempt_id)) return refuse(job, "attempt_id is not a valid Switchboard id");
  if (!input.repo || !input.reviewer) return refuse(job, "binding needs the repository and the reviewer identity");

  const binding: BridgeBinding = {
    transport: BRIDGE_TRANSPORT,
    job_id: input.job_id,
    attempt_id: input.attempt_id,
    gate_id: job.review_gate.gate_id,
    evidence_digest: evidenceDigest(job),
    repo: input.repo,
    head_sha: job.repo.current_sha.toLowerCase(),
    reviewer: input.reviewer,
    bound_at: input.now ?? new Date().toISOString(),
  };
  if (!HEX40.test(binding.head_sha)) return refuse(job, "mission has no revision to bind");

  const existing = job.bridge;
  if (existing && existing.job_id === binding.job_id && existing.attempt_id === binding.attempt_id && existing.gate_id === binding.gate_id && existing.evidence_digest === binding.evidence_digest) {
    return { job, action: "deduped", reason: "this gate is already bound to that job and attempt" };
  }
  if (existing && existing.gate_id === binding.gate_id && (existing.job_id !== binding.job_id || existing.attempt_id !== binding.attempt_id)) {
    // Re-pointing an open gate at a different attempt is a new dispatch, which
    // must be a new gate: otherwise a stale attempt could drive this one.
    return refuse(job, "this gate is already bound to a different job or attempt; open a new gate for a new dispatch");
  }
  return { job: { ...job, bridge: binding, updated_at: binding.bound_at }, action: "recorded", reason: `gate bound to ${binding.job_id} attempt ${binding.attempt_id}` };
}

/** The exact payload Studio emits for one kind, or a refusal. */
export function bridgeEnvelope(job: JobState, kind: string): { ok: true; envelope: { kind: string; payload: Record<string, string> } } | { ok: false; reason: string } {
  const bridge = job.bridge;
  if (!bridge) return { ok: false, reason: "mission has no Switchboard binding" };
  if (!(EMITTABLE_KINDS as readonly string[]).includes(kind)) {
    return { ok: false, reason: `${kind} is not something Studio may emit: Studio does not claim completion or approval` };
  }
  return {
    ok: true,
    envelope: {
      kind,
      payload: {
        jobId: bridge.job_id,
        attemptId: bridge.attempt_id,
        gateId: bridge.gate_id,
        evidenceDigest: evidenceDigest(job),
        repo: bridge.repo,
        headSha: job.repo.current_sha.toLowerCase(),
        reviewer: bridge.reviewer,
      },
    },
  };
}

/**
 * Fold one inbound typed outcome.
 *
 * Order matters: identity first (is this my job, my attempt?), then evidence
 * (does the claim match what I hold?), then the kind's meaning. An identity
 * mismatch is never softened into a progress note, because that is how a late
 * result from a superseded attempt would otherwise look like news.
 */
export function applyBridgeMessage(job: JobState, msg: BridgeMessage, now?: string): BridgeResult {
  const bridge = job.bridge;
  if (!bridge) return refuse(job, "mission has no Switchboard binding; ignoring unbound message");
  if (!job.review_gate) return refuse(job, "no gate on record for this binding");

  const payload = msg.payload ?? {};
  const jobId = typeof payload.jobId === "string" ? payload.jobId : "";
  const attemptId = typeof payload.attemptId === "string" ? payload.attemptId : "";
  const claimedDigest = typeof payload.evidenceDigest === "string" ? payload.evidenceDigest.toLowerCase() : "";
  const gateId = typeof payload.gateId === "string" ? payload.gateId.toLowerCase() : "";

  if (jobId !== bridge.job_id) return refuse(job, `message is for job ${jobId || "(none)"}, this mission is bound to ${bridge.job_id}`);
  // Attempt identity: informational kinds must cite the bound attempt exactly,
  // because a stale attempt must never report progress for a resumed run. A
  // continuation is the one kind that MAY advance it, and only when its evidence
  // is corroborated below - that is the evidenced re-dispatch, and the binding
  // follows it so both components keep one counter.
  const attemptIsCurrent = attemptId === bridge.attempt_id;
  // A continuation may declare the dispatch it is about to create (current + 1),
  // which is the value the client's beginAttempt lands on. Anything further
  // ahead is not a resume, it is a claim about a future this mission cannot see.
  const attemptIsNext = /^\d+$/.test(attemptId) && /^\d+$/.test(bridge.attempt_id) && Number(attemptId) === Number(bridge.attempt_id) + 1;
  const attemptMayAdvance = attemptIsCurrent || (msg.kind === "job/continuation.v1" && attemptIsNext);
  if (!attemptMayAdvance) {
    return refuse(job, `message is for attempt ${attemptId || "(none)"}; attempt ${bridge.attempt_id} is current, so this is stale or superseded`);
  }
  if (gateId && gateId !== bridge.gate_id) return refuse(job, "message names a different gate than the one open");
  const addressedTo = typeof payload.reviewer === "string" ? payload.reviewer : "";
  if (addressedTo && addressedTo !== bridge.reviewer) {
    // Bounded routing: evidence addressed to another reviewer is not this
    // mission's evidence, even when the job and attempt happen to match.
    return refuse(job, `evidence is addressed to ${addressedTo}; this gate is assigned to ${bridge.reviewer}`);
  }

  const kind = msg.kind;
  const known: BridgeKind[] = [...EMITTABLE_KINDS, "job/complete.v1", "job/failed.v1"];
  if (!known.includes(kind as BridgeKind)) return refuse(job, `${kind} is not a typed outcome; ordinary traffic is not job progress`);

  if (kind === "job/complete.v1") {
    return refuse(job, "a remote completion claim is not acceptance here: Studio closes only on its own machine gate against the final revision");
  }
  if (kind === "job/failed.v1") {
    return {
      job: {
        ...job,
        progress: { ...job.progress, reconciliations: [...job.progress.reconciliations, { at: now ?? new Date().toISOString(), note: `remote job reported failed at attempt ${attemptId}; gate held for a human decision rather than terminated by a message` }].slice(-20) },
        updated_at: now ?? new Date().toISOString(),
      },
      action: "recorded",
      reason: "remote failure recorded; a message does not terminate this mission",
    };
  }
  if (kind === "job/accepted.v1") {
    return { job, action: "recorded", reason: "acknowledgement is not progress" };
  }
  if (kind === "job/blocked.v1") {
    return { job, action: "recorded", reason: "remote HOLD recorded; blocking is not failure and does not move this gate" };
  }

  // job/continuation.v1 — the only kind that may resume work.
  if (!HEX64.test(claimedDigest)) return refuse(job, "continuation carries no usable evidence digest");
  const held = evidenceDigest(job);
  if (!attemptIsCurrent) {
    // Only an attempt bringing genuinely new, corroborated evidence may advance
    // the binding. An older attempt carrying nothing new is stale, and saying so
    // is more useful than absorbing it as a duplicate.
    if (claimedDigest !== held || claimedDigest === job.review_gate.evidence_digest) {
      return refuse(job, `message is for attempt ${attemptId || "(none)"}; attempt ${bridge.attempt_id} is current, so this is stale or superseded`);
    }
  } else {
    if (claimedDigest === job.review_gate.evidence_digest) return { job, action: "deduped", reason: "this evidence already opened the gate; nothing new" };
    if (claimedDigest !== held) return refuse(job, "continuation claims evidence this ledger does not hold; refusing fabricated progress");
  }
  if (job.status !== "WAITING_REVIEW") return refuse(job, `gate is not open (mission is ${job.status}); continuation has nothing to reopen`);

  const reopened = applyTransition(job, "WORKING");
  const at = now ?? new Date().toISOString();
  return {
    job: {
      ...reopened,
      status: reopened.status,
      review_gate: { ...job.review_gate, evidence_digest: held },
      // One counter across both halves: the corroborated resume IS the new
      // dispatch, so the binding follows it. Without this the client's attempt 2
      // would look stale to Studio forever after a resume.
      bridge: { ...bridge, attempt_id: attemptId, evidence_digest: held },
      continuation: { ...job.continuation, allowed: true, runs: 0, unchanged_streak: 0, error_streak: 0, reason: `new material evidence from ${bridge.job_id} attempt ${attemptId} reopened gate ${bridge.gate_id.slice(0, 8)}` },
      progress: { ...job.progress, next_action: `re-enter the ${job.review_gate.dependency_key} gate with the corroborated evidence` },
      updated_at: at,
    },
    action: "reopened",
    reason: "corroborated evidence reopened exactly this gate",
  };
}

/**
 * A reviewer that has gone away. With a replacement, the gate is reassigned and
 * stays open (never approval). Without one, the gate is kept and the miss is
 * recorded, so a caller can hand it to a human instead of looping.
 */
export function handleReviewerUnavailable(job: JobState, input: { reason: string; replacement?: string; now?: string }): BridgeResult {
  if (!input.reason.trim()) return refuse(job, "reviewer unavailability needs a recorded reason");
  if (job.status !== "WAITING_REVIEW") return refuse(job, `no open review gate (mission is ${job.status})`);
  if (input.replacement) {
    const moved = applyReviewerReassignment(job, { worker_session_id: input.replacement, reason: input.reason, now: input.now });
    // Routing identity must follow the assignment. Leaving bridge.reviewer on the
    // unavailable reviewer made reassignment and bounded routing mutually
    // exclusive: every message for the NEW reviewer was refused while messages
    // for the reviewer who had gone away still matched. Approval authority stays
    // in review_wait.worker_session_id (applyReviewAcceptance checks that), so
    // this advances where evidence is addressed, not who may approve.
    const rerouted = moved.bridge && moved.bridge.reviewer !== input.replacement
      ? { ...moved, bridge: { ...moved.bridge, reviewer: input.replacement }, updated_at: input.now ?? new Date().toISOString() }
      : moved;
    return { job: rerouted, action: "recorded", reason: `gate reassigned to ${input.replacement}; routing follows it and this is not approval` };
  }
  const at = input.now ?? new Date().toISOString();
  return {
    job: {
      ...job,
      progress: { ...job.progress, reconciliations: [...job.progress.reconciliations, { at, note: `reviewer unavailable, gate held: ${input.reason.trim()}` }].slice(-20) },
      updated_at: at,
    },
    action: "recorded",
    reason: "reviewer unavailable and no replacement supplied; gate held for a human decision",
  };
}

/**
 * Consume an authorised reviewer decision on an open gate.
 *
 * This is the ONLY door an approval may enter through, and it deliberately does
 * not come from the transport: a remote message can be refused, forged or
 * replayed, so acceptance must arrive as a reviewer decision bound to the exact
 * revision and evidence Studio already holds. Approval is consumed once and it
 * never completes a mission - Studio's own machine gate still has to close it.
 */
export function applyReviewAcceptance(
  job: JobState,
  input: { decision: "approve" | "changes_requested"; reviewer: string; head_sha: string; evidence_digest: string; now?: string },
): BridgeResult {
  const at = input.now ?? new Date().toISOString();
  if (!job.review_gate) return refuse(job, "no review gate on record; nothing to accept");
  if (job.status !== "WAITING_REVIEW") return refuse(job, `no open gate to accept (mission is ${job.status})`);
  if (input.decision !== "approve" && input.decision !== "changes_requested") return refuse(job, "decision must be approve or changes_requested");
  if (!input.reviewer.trim()) return refuse(job, "acceptance needs the reviewer identity");
  const assigned = job.review_wait?.worker_session_id ?? "";
  if (assigned && input.reviewer !== assigned) return refuse(job, `decision comes from ${input.reviewer}, but ${assigned} is the assigned reviewer`);
  if (input.head_sha.toLowerCase() !== job.repo.current_sha.toLowerCase()) return refuse(job, "decision was made on a different revision than the mission's current head");
  if (!HEX64.test(input.evidence_digest.toLowerCase())) return refuse(job, "decision carries no usable evidence digest");
  if (input.evidence_digest.toLowerCase() !== evidenceDigest(job)) return refuse(job, "decision refers to evidence this ledger does not hold");

  if (input.decision === "approve" && job.review_gate.approval_consumed_at) {
    return { job, action: "deduped", reason: `approval was already consumed at ${job.review_gate.approval_consumed_at}; it cannot be replayed` };
  }

  const resumed = applyTransition(job, "WORKING");
  const consumed = input.decision === "approve" ? { ...job.review_gate, approval_consumed_at: at } : job.review_gate;
  return {
    job: {
      ...resumed,
      status: resumed.status,
      review_gate: consumed,
      continuation: {
        ...job.continuation,
        allowed: true,
        runs: 0,
        unchanged_streak: 0,
        error_streak: 0,
        reason: input.decision === "approve" ? `reviewer ${input.reviewer} approved exactly this revision and evidence; approval consumed` : `reviewer ${input.reviewer} requested changes`,
      },
      progress: {
        ...job.progress,
        next_action: input.decision === "approve" ? "run the completion gate against the approved revision" : "address the requested changes, then re-enter the gate with new evidence",
      },
      updated_at: at,
    },
    action: "accepted",
    reason: input.decision === "approve" ? "approval consumed once; the mission is not complete until its own gate passes" : "changes requested; work resumes",
  };
}

/** Deterministic digest of a message's identity, for logs and dedupe reports. */
export function messageFingerprint(msg: BridgeMessage): string {
  const canonical = [msg.kind, msg.message_id ?? "", msg.payload?.jobId ?? "", msg.payload?.attemptId ?? "", msg.payload?.evidenceDigest ?? ""].join("|");
  let hash = 0;
  for (let i = 0; i < canonical.length; i += 1) hash = (hash * 31 + canonical.charCodeAt(i)) >>> 0;
  return hash.toString(16).padStart(8, "0");
}
