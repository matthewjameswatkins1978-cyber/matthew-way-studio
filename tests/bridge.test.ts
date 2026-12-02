/**
 * WRJI-002: one isolated deterministic replay of the complete recovery workflow.
 *
 * This is the cross-component proof, driven by the real Studio ledger code and
 * the real Switchboard v1 envelope shape: HOLD -> new evidence -> exactly one
 * resumed review -> an explicit acceptance that is NOT a Studio completion.
 *
 * Deterministic by construction: no network, no wall clock readings that affect
 * assertions, no model. Every refusal below is a case that used to be able to
 * look like progress.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LedgerLocation } from "../src/paths.js";
import type { RepoFacts } from "../src/git.js";
import { applyCheckpoint, applyReviewWait, evaluateCompletion, evidenceDigest, startMission } from "../src/mission.js";
import { applyBridgeMessage, applyReviewAcceptance, bindGate, bridgeEnvelope, handleReviewerUnavailable } from "../src/bridge.js";
import { JobParseError, canTransition, normalizeJob, type JobState } from "../src/schema.js";

const HEAD = "1".repeat(40);
const NOW = "2026-12-02T15:00:00.000Z";

function facts(): RepoFacts {
  return {
    root: "/repo",
    is_repo: true,
    remote: "git@github.com:acme/widget.git",
    branch: "main",
    head_sha: HEAD,
    dirty: false,
    dirty_paths: [],
    upstream: "origin/main",
    detached: false,
  };
}

function location(): LedgerLocation {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mws-bridge-"));
  return { dir, source: "fallback", repoRoot: dir };
}

const PACKET = `# MISSION
## OBJECTIVE
Ship the ledger.

## ACCEPTANCE
- tests pass
- pushed

## IMPLEMENTATION ORDER
1. Inspect current reality.
2. Implement durable job state.
`;

/** A mission pushed, with evidence recorded and a reviewer gate open. */
function gatedMission(): JobState {
  let job = startMission({ packet: PACKET, location: location(), facts: facts() });
  job = applyCheckpoint(job, {
    head_sha: HEAD,
    checks: [{ name: "npm test", status: "pass", accepts: [1], rev: HEAD }],
    commits: [HEAD],
    pushed_shas: [HEAD],
  });
  return applyReviewWait(job, {
    repository: "acme/widget",
    pull_request: 35,
    url: "https://github.com/acme/widget/pull/35",
    branch: "main",
    head_sha: HEAD,
    worker_session_id: "reviewer-1",
    requested_review: "general",
  });
}

/**
 * Build an inbound message for THIS job. The envelope is derived from the job's
 * own binding on purpose: an envelope built from any other mission carries a
 * different gate id and must be refused, which is how the cross-gate check is
 * exercised rather than bypassed by a convenient fixture.
 */
function message(job: JobState, kind: string, over: Record<string, string> = {}) {
  const bridge = job.bridge;
  return {
    kind,
    message_id: `msg-${kind}`,
    payload: {
      jobId: bridge?.job_id ?? "wrji-job-1",
      attemptId: bridge?.attempt_id ?? "attempt-1",
      gateId: job.review_gate?.gate_id ?? "",
      evidenceDigest: evidenceDigest(job),
      repo: "acme/widget",
      headSha: HEAD,
      reviewer: "reviewer-1",
      ...over,
    },
  };
}

test("the replay: HOLD -> new evidence -> one resumed review -> explicit acceptance", () => {
  // 1. Studio pushed, opened a reviewer gate and bound it to a real job attempt.
  let job = gatedMission();
  const bound = bindGate(job, { job_id: "wrji-job-1", attempt_id: "attempt-1", repo: "acme/widget", reviewer: "reviewer-1", now: NOW });
  assert.equal(bound.action, "recorded");
  job = bound.job;
  assert.equal(job.bridge?.gate_id, job.review_gate?.gate_id, "the two halves of the gate agree");
  assert.equal(job.bridge?.evidence_digest, evidenceDigest(job), "the binding records the digest the ledger can prove");

  // Rebinding identically is a no-op, so a retried dispatch cannot duplicate work.
  assert.equal(bindGate(job, { job_id: "wrji-job-1", attempt_id: "attempt-1", repo: "acme/widget", reviewer: "reviewer-1" }).action, "deduped");

  // 2. The remote half reports a HOLD. That is not a failure and not progress.
  const hold = message(job, "job/blocked.v1");
  const held = applyBridgeMessage(job, hold, NOW);
  assert.equal(held.action, "recorded");
  assert.equal(held.job.status, "WAITING_REVIEW", "a HOLD does not move the gate");
  assert.equal(held.job.continuation.allowed, false);
  job = held.job;

  // Replaying the same HOLD changes nothing.
  assert.equal(applyBridgeMessage(job, hold, NOW).action, "recorded");
  assert.equal(applyBridgeMessage(job, hold, NOW).job.status, "WAITING_REVIEW");

  // 3. A late outcome from a superseded attempt is refused, not softened.
  const late = applyBridgeMessage(job, message(job, "job/continuation.v1", { attemptId: "attempt-0" }), NOW);
  assert.equal(late.action, "refused");
  assert.match(late.reason, /stale or superseded/);

  // 4. A message for another job cannot drive this one.
  assert.equal(applyBridgeMessage(job, message(job, "job/continuation.v1", { jobId: "someone-else" }), NOW).action, "refused");

  // 5. A continuation claiming evidence the ledger does not hold is fabricated progress.
  const invented = applyBridgeMessage(job, message(job, "job/continuation.v1", { evidenceDigest: "f".repeat(64) }), NOW);
  assert.equal(invented.action, "refused");
  assert.match(invented.reason, /does not hold/);

  // 6. A remote completion claim is never acceptance here.
  const remoteComplete = applyBridgeMessage(job, message(job, "job/complete.v1"), NOW);
  assert.equal(remoteComplete.action, "refused");
  assert.match(remoteComplete.reason, /not acceptance here/);
  assert.equal(remoteComplete.job.status, "WAITING_REVIEW");

  // 7. Real new evidence lands in the ledger: the digest moves.
  const beforeReopen = evidenceDigest(job);
  job = applyCheckpoint(job, {
    head_sha: HEAD,
    checks: [{ name: "review response", status: "pass", accepts: [2], rev: HEAD }],
  });
  const withEvidence = evidenceDigest(job);
  assert.notEqual(withEvidence, beforeReopen, "the ledger moved"); // sanity
  assert.equal(job.status, "WAITING_REVIEW", "a bound gate does not resume on local evidence alone");

  // 8. Exactly one resume, and only because the claim matches local truth.
  const resumed = applyBridgeMessage(job, message(job, "job/continuation.v1", { evidenceDigest: withEvidence }), NOW);
  assert.equal(resumed.action, "reopened");
  assert.equal(resumed.job.status, "WORKING");
  assert.equal(resumed.job.continuation.allowed, true);
  job = resumed.job;

  // 9. Replaying the same continuation is deduped: no second resume.
  const replay = applyBridgeMessage(job, message(job, "job/continuation.v1", { evidenceDigest: withEvidence }), NOW);
  assert.equal(replay.action, "deduped");
  assert.equal(replay.job.status, "WORKING");

  // 10. The reviewer disappears. Without a replacement the gate is held, not
  //     silently looped; with one it is reassigned and is still not approval.
  let reviewable = applyReviewWait(job, {
    repository: "acme/widget",
    pull_request: 35,
    url: "https://github.com/acme/widget/pull/35",
    branch: "main",
    head_sha: HEAD,
    worker_session_id: "reviewer-1",
    requested_review: "approval",
  });
  const stranded = handleReviewerUnavailable(reviewable, { reason: "reviewer-1 endpoint parked", now: NOW });
  assert.equal(stranded.job.status, "WAITING_REVIEW", "an unavailable reviewer does not release the gate");
  assert.match(stranded.job.progress.reconciliations.at(-1)?.note ?? "", /reviewer unavailable/);

  const reassigned = handleReviewerUnavailable(reviewable, { reason: "reviewer-1 endpoint parked", replacement: "reviewer-2", now: NOW });
  assert.equal(reassigned.job.review_wait?.worker_session_id, "reviewer-2");
  assert.equal(reassigned.job.status, "WAITING_REVIEW", "reassignment is not approval");
  reviewable = reassigned.job;

  // 11. Explicit acceptance still cannot come from the bridge.
  assert.equal(applyBridgeMessage(reviewable, message(reviewable, "job/complete.v1"), NOW).action, "refused");

  // 12. Acceptance arrives as a reviewer decision bound to head + evidence, and
  //     only through that door. A pending gate also cannot be jumped to COMPLETE.
  assert.equal(canTransition("WAITING_REVIEW", "COMPLETE"), false, "a reviewer gate cannot be leapfrogged into completion");
  const wrongReviewer = applyReviewAcceptance(reviewable, { decision: "approve", reviewer: "someone-else", head_sha: HEAD, evidence_digest: evidenceDigest(reviewable), now: NOW });
  assert.equal(wrongReviewer.action, "refused");
  assert.match(wrongReviewer.reason, /assigned reviewer/);
  const wrongRevision = applyReviewAcceptance(reviewable, { decision: "approve", reviewer: "reviewer-2", head_sha: "2".repeat(40), evidence_digest: evidenceDigest(reviewable), now: NOW });
  assert.equal(wrongRevision.action, "refused");
  const staleEvidence = applyReviewAcceptance(reviewable, { decision: "approve", reviewer: "reviewer-2", head_sha: HEAD, evidence_digest: "e".repeat(64), now: NOW });
  assert.equal(staleEvidence.action, "refused");

  const accepted = applyReviewAcceptance(reviewable, { decision: "approve", reviewer: "reviewer-2", head_sha: HEAD, evidence_digest: evidenceDigest(reviewable), now: NOW });
  assert.equal(accepted.action, "accepted");
  assert.equal(accepted.job.status, "WORKING", "acceptance resumes work; it does not complete the mission");
  assert.equal(accepted.job.review_gate?.approval_consumed_at, NOW);
  assert.equal(accepted.job.result, undefined, "nothing was completed by the approval");

  // 13. One approval is consumed once: reopening the same gate does not launder it.
  const reopened = applyReviewWait(accepted.job, {
    repository: "acme/widget",
    pull_request: 35,
    url: "https://github.com/acme/widget/pull/35",
    branch: "main",
    head_sha: HEAD,
    worker_session_id: "reviewer-2",
    requested_review: "approval",
  });
  assert.equal(reopened.status, "WAITING_REVIEW");
  const replayed = applyReviewAcceptance(reopened, { decision: "approve", reviewer: "reviewer-2", head_sha: HEAD, evidence_digest: evidenceDigest(reopened), now: NOW });
  assert.equal(replayed.action, "deduped", "the consumed approval cannot be replayed");
  assert.equal(replayed.job.status, "WAITING_REVIEW");
});

test("Studio may emit only non-approval kinds", () => {
  const job = bindGate(gatedMission(), { job_id: "wrji-job-1", attempt_id: "attempt-1", repo: "acme/widget", reviewer: "reviewer-1", now: NOW }).job;
  for (const kind of ["job/accepted.v1", "job/continuation.v1", "job/blocked.v1"]) {
    const out = bridgeEnvelope(job, kind);
    assert.equal(out.ok, true, kind);
    if (!out.ok) continue;
    assert.equal(out.envelope.payload.jobId, "wrji-job-1");
    assert.equal(out.envelope.payload.attemptId, "attempt-1");
    assert.equal(out.envelope.payload.gateId, job.review_gate?.gate_id);
    assert.match(out.envelope.payload.evidenceDigest ?? "", /^[0-9a-f]{64}$/);
  }
  const forbidden = bridgeEnvelope(job, "job/complete.v1");
  assert.equal(forbidden.ok, false);
  assert.match(forbidden.ok === false ? forbidden.reason : "", /does not claim completion or approval/);
});

test("routing identity follows a reviewer reassignment", () => {
  // Peer replay defect: reassignment updated the assignment but not the routing
  // identity, so every message for the NEW reviewer was refused while the
  // unavailable reviewer still matched.
  let job = bindGate(gatedMission(), { job_id: "wrji-job-1", attempt_id: "attempt-1", repo: "acme/widget", reviewer: "reviewer-1", now: NOW }).job;
  job = applyCheckpoint(job, { head_sha: HEAD, checks: [{ name: "review response", status: "pass", accepts: [2], rev: HEAD }] });

  const moved = handleReviewerUnavailable(job, { reason: "reviewer-1 endpoint parked", replacement: "reviewer-2", now: NOW });
  assert.equal(moved.job.review_wait?.worker_session_id, "reviewer-2");
  assert.equal(moved.job.bridge?.reviewer, "reviewer-2", "routing identity advanced with the assignment");
  const out = bridgeEnvelope(moved.job, "job/continuation.v1");
  assert.equal(out.ok && out.envelope.payload.reviewer, "reviewer-2", "emitted envelopes name the current reviewer");

  // Evidence for the new reviewer advances the gate; the old one no longer does.
  const toNew = applyBridgeMessage(moved.job, message(moved.job, "job/continuation.v1", { reviewer: "reviewer-2" }), NOW);
  assert.equal(toNew.action, "reopened", toNew.reason);
  const toOld = applyBridgeMessage(moved.job, message(moved.job, "job/continuation.v1", { reviewer: "reviewer-1" }), NOW);
  assert.equal(toOld.action, "refused");
  assert.match(toOld.reason, /addressed to reviewer-1/);

  // Approval authority is still the assignment, not the routing identity.
  const approval = applyReviewAcceptance(moved.job, { decision: "approve", reviewer: "reviewer-2", head_sha: HEAD, evidence_digest: evidenceDigest(moved.job), now: NOW });
  assert.equal(approval.action, "accepted");
});

test("one attempt counter: a continuation may declare the dispatch it creates", () => {
  // Client-side attempts are numeric strings (record.attempt). A continuation
  // may carry current+1 - the dispatch the resume creates - because that is the
  // value the client's beginAttempt lands on. That is how one counter serves
  // both halves without either side guessing.
  let job = bindGate(gatedMission(), { job_id: "wrji-job-1", attempt_id: "1", repo: "acme/widget", reviewer: "reviewer-1", now: NOW }).job;
  job = applyCheckpoint(job, { head_sha: HEAD, checks: [{ name: "review response", status: "pass", accepts: [2], rev: HEAD }] });
  const digest = evidenceDigest(job);

  const resumed = applyBridgeMessage(job, message(job, "job/continuation.v1", { attemptId: "2", evidenceDigest: digest }), NOW);
  assert.equal(resumed.action, "reopened", resumed.reason);
  assert.equal(resumed.job.bridge?.attempt_id, "2", "binding and client land on the same attempt");
  job = resumed.job;

  // Replay at the now-current attempt dedupes rather than reopening again.
  assert.equal(applyBridgeMessage(job, message(job, "job/continuation.v1", { attemptId: "2", evidenceDigest: digest }), NOW).action, "deduped");

  // Leaping further ahead is not a resume; the future is not evidence.
  const leap = applyBridgeMessage(job, message(job, "job/continuation.v1", { attemptId: "4", evidenceDigest: digest }), NOW);
  assert.equal(leap.action, "refused");
  assert.equal(leap.job.bridge?.attempt_id, "2", "a refusal never advances the binding");

  // The old attempt is stale even when it carries the right digest.
  assert.match(applyBridgeMessage(job, message(job, "job/continuation.v1", { attemptId: "1", evidenceDigest: digest }), NOW).reason, /stale or superseded/);

  // Informational kinds at the advanced attempt are accepted...
  assert.equal(applyBridgeMessage(job, message(job, "job/accepted.v1", { attemptId: "2" }), NOW).action, "recorded");
  // ...and at the old attempt are not.
  const staleAck = applyBridgeMessage(job, message(job, "job/accepted.v1", { attemptId: "1" }), NOW);
  assert.equal(staleAck.action, "refused");
  assert.match(staleAck.reason, /stale or superseded/);
});

test("misaddressed evidence and reordered messages do not move the gate", () => {
  const bound = bindGate(gatedMission(), { job_id: "wrji-job-1", attempt_id: "attempt-1", repo: "acme/widget", reviewer: "reviewer-1", now: NOW });
  let job = applyCheckpoint(bound.job, {
    head_sha: HEAD,
    checks: [{ name: "review response", status: "pass", accepts: [2], rev: HEAD }],
  });

  // Evidence addressed to a different reviewer is refused even though job,
  // attempt and digest all match.
  const misrouted = applyBridgeMessage(job, message(job, "job/continuation.v1", { reviewer: "reviewer-9" }), NOW);
  assert.equal(misrouted.action, "refused");
  assert.match(misrouted.reason, /addressed to reviewer-9/);
  assert.equal(misrouted.job.status, "WAITING_REVIEW");

  // Ordering: a HOLD arriving after the continuation does not re-block work that
  // has legitimately resumed, and it is recorded rather than replayed.
  const resumed = applyBridgeMessage(job, message(job, "job/continuation.v1"), NOW);
  assert.equal(resumed.action, "reopened");
  job = resumed.job;
  const lateHold = applyBridgeMessage(job, message(job, "job/blocked.v1"), NOW);
  assert.equal(lateHold.action, "recorded");
  assert.equal(lateHold.job.status, "WORKING", "a late HOLD cannot undo a corroborated resume");
});

test("parses the exact envelope the client actually stamps on the wire", () => {
  // Shape verified against switchboard-pi 02db6d4 buildJobFields and
  // doorbell/runtime.ts payloadField: an OBJECT with camelCase identity fields
  // plus the ordinary text body. Extra fields must be tolerated, not rejected.
  const bound = bindGate(gatedMission(), { job_id: "wrji-job-1", attempt_id: "attempt-1", repo: "acme/widget", reviewer: "reviewer-1", now: NOW });
  const job = applyCheckpoint(bound.job, {
    head_sha: HEAD,
    checks: [{ name: "review response", status: "pass", accepts: [2], rev: HEAD }],
  });
  const wire = {
    kind: "job/continuation.v1",
    message_id: "sb-1234",
    payload: {
      text: "evidence attached for the reviewer gate",
      jobId: "wrji-job-1",
      attemptId: "attempt-1",
      evidenceDigest: evidenceDigest(job),
      gateId: job.review_gate!.gate_id,
      headSha: HEAD,
      repo: "acme/widget",
      reviewer: "reviewer-1",
      unknownFutureField: "ignored",
    },
  };
  const out = applyBridgeMessage(job, wire, NOW);
  assert.equal(out.action, "reopened", out.reason);

  // gateId is optional on the client side; an absent one is tolerated, a wrong
  // one is not, because a wrong gate id means a different gate.
  const withoutGate = { ...wire, payload: { ...wire.payload, gateId: undefined } };
  assert.equal(applyBridgeMessage(job, withoutGate as never, NOW).action, "reopened");
  const otherGate = { ...wire, payload: { ...wire.payload, gateId: "0".repeat(32) } };
  assert.equal(applyBridgeMessage(job, otherGate, NOW).action, "refused");
});

test("a payload that is not an object is refused rather than guessed", () => {
  const bound = bindGate(gatedMission(), { job_id: "wrji-job-1", attempt_id: "attempt-1", repo: "acme/widget", reviewer: "reviewer-1", now: NOW });
  const asString = { kind: "job/continuation.v1", payload: JSON.stringify({ jobId: "wrji-job-1", attemptId: "attempt-1" }) as unknown as Record<string, unknown> };
  const out = applyBridgeMessage(bound.job, asString, NOW);
  assert.equal(out.action, "refused");
  assert.match(out.reason, /is for job \(none\)/);
});

test("a gate cannot be re-pointed at another attempt, and identity survives reload", () => {
  const bound = bindGate(gatedMission(), { job_id: "wrji-job-1", attempt_id: "attempt-1", repo: "acme/widget", reviewer: "reviewer-1", now: NOW });
  const moved = bindGate(bound.job, { job_id: "wrji-job-1", attempt_id: "attempt-2", repo: "acme/widget", reviewer: "reviewer-1" });
  assert.equal(moved.action, "refused");
  assert.match(moved.reason, /different job or attempt/);
  assert.equal(bindGate(bound.job, { job_id: "bad id with spaces", attempt_id: "attempt-1", repo: "acme/widget", reviewer: "r" }).action, "refused");

  const round = normalizeJob(JSON.parse(JSON.stringify(bound.job)));
  assert.equal(round.bridge?.job_id, "wrji-job-1");
  assert.equal(round.bridge?.attempt_id, "attempt-1");
  assert.equal(round.bridge?.gate_id, bound.job.review_gate?.gate_id);

  // A bridge that disagrees with the open gate is a crossed wire, refused at load.
  const crossed = JSON.parse(JSON.stringify(bound.job));
  crossed.bridge.gate_id = "0".repeat(32);
  assert.throws(() => normalizeJob(crossed), JobParseError);
});
