/**
 * WRJI-001-B regressions: reviewer gates.
 *
 * The LK-023 stall happened because a HOLD awaiting preview, a STORED preview
 * receipt and a green candidate were all in flight at once and nothing in the
 * ledger said which dependency was still open, against which evidence, or
 * whether that evidence was already seen. These cases pin the repaired contract:
 *
 *  - a gate has stable identity (job + attempt + dependency + revision),
 *  - it records what evidence it opened against,
 *  - identical evidence is deduped and changes nothing,
 *  - only material evidence reopens it, carrying unaffected checks forward,
 *  - prose reopens nothing, HOLD is not failure, and a reviewer can be
 *    reassigned without that counting as approval,
 *  - the projection names the real next actor instead of reporting "complete".
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LedgerLocation } from "../src/paths.js";
import type { RepoFacts } from "../src/git.js";
import {
  applyBlock,
  applyCheckpoint,
  applyReviewWait,
  applyReviewerReassignment,
  evidenceDigest,
  projectJobPhase,
  reviewGateId,
  startMission,
} from "../src/mission.js";
import { JobParseError, normalizeJob, type JobState } from "../src/schema.js";

const HEAD = "1".repeat(40);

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mws-gate-"));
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

function mission(): JobState {
  return startMission({ packet: PACKET, location: location(), facts: facts() });
}

function waiting(job: JobState, over: Partial<Parameters<typeof applyReviewWait>[1]> = {}): JobState {
  return applyReviewWait(job, {
    repository: "acme/widget",
    pull_request: 35,
    url: "https://github.com/acme/widget/pull/35",
    branch: "main",
    head_sha: HEAD,
    worker_session_id: "reviewer-1",
    requested_review: "general",
    ...over,
  });
}

test("evidenceDigest covers material evidence only", () => {
  const job = applyCheckpoint(mission(), {
    head_sha: HEAD,
    checks: [{ name: "npm test", status: "pass", accepts: [1] }],
  });
  const reworded: JobState = { ...job, progress: { ...job.progress, milestone: "new words", next_action: "other words" } };
  assert.equal(evidenceDigest(job), evidenceDigest(reworded), "prose is not evidence");
  const relabelled: JobState = { ...job, status: "NEEDS_HUMAN" };
  assert.equal(evidenceDigest(job), evidenceDigest(relabelled), "lifecycle status is not evidence");

  const verdict = applyCheckpoint(job, { checks: [{ name: "npm test", status: "fail", accepts: [1] }] });
  assert.notEqual(evidenceDigest(job), evidenceDigest(verdict), "a verdict change is material");
  const pushed = applyCheckpoint(job, { pushed_shas: ["2".repeat(40)] });
  assert.notEqual(evidenceDigest(job), evidenceDigest(pushed), "a new push is material");
});

test("gate identity is stable for one job, attempt, dependency and revision", () => {
  const job = mission();
  assert.equal(reviewGateId(job, "review", HEAD), reviewGateId(job, "review", HEAD));
  assert.notEqual(reviewGateId(job, "review", HEAD), reviewGateId(job, "release-approval", HEAD));
  const nextAttempt: JobState = { ...job, progress: { ...job.progress, attempts: job.progress.attempts + 1 } };
  assert.notEqual(reviewGateId(job, "review", HEAD), reviewGateId(nextAttempt, "review", HEAD), "a new attempt is a new gate");
});

test("opening a gate records its dependency and the evidence it opened against", () => {
  const base = mission();
  const opened = waiting(base, {
    dependency_key: "release-approval",
    required_evidence: ["ci green", "  ", "ci green", "owner readback"],
  });
  assert.equal(opened.status, "WAITING_REVIEW");
  assert.equal(opened.review_gate?.dependency_key, "release-approval");
  assert.deepEqual(opened.review_gate?.required_evidence, ["ci green", "owner readback"], "blank and duplicate requirements are dropped");
  assert.equal(opened.review_gate?.evidence_digest, evidenceDigest(base), "the gate records the evidence it opened against");
  assert.match(opened.review_gate?.gate_id ?? "", /^[0-9a-f]{32}$/);
  assert.equal(opened.continuation.allowed, false, "a gate pauses automatic continuation");
});

test("replaying the same gate with identical evidence is deduped", () => {
  const opened = waiting(mission());
  const replay = waiting(opened);
  assert.equal(replay, opened, "the same gate and the same evidence change nothing");
});

test("prose while waiting does not reopen the gate", () => {
  const opened = waiting(mission());
  const reworded = applyCheckpoint(opened, { milestone: "still waiting", next_action: "reword something" });
  assert.equal(reworded.status, "WAITING_REVIEW", "HOLD is not failure and prose is not evidence");
  assert.equal(reworded.review_gate?.evidence_digest, opened.review_gate?.evidence_digest);
  assert.equal(reworded.continuation.allowed, false);
});

test("material evidence reopens only the gate and carries unaffected checks forward", () => {
  // Open the gate against the evidence that already exists, then add another
  // check: only the second one is new material evidence.
  const base = applyCheckpoint(mission(), {
    head_sha: HEAD,
    checks: [{ name: "npm test", status: "pass", accepts: [1] }],
  });
  const opened = waiting(base);
  assert.equal(opened.status, "WAITING_REVIEW");

  const reopened = applyCheckpoint(opened, {
    head_sha: HEAD,
    checks: [{ name: "preview receipt", status: "pass", accepts: [2] }],
  });
  assert.equal(reopened.status, "WORKING", "new material evidence reopens the gate");
  assert.match(reopened.continuation.reason, /material evidence reopened gate review/);
  assert.equal(reopened.continuation.allowed, true);
  const names = reopened.evidence.checks.map((c) => c.name).sort();
  assert.deepEqual(names, ["npm test", "preview receipt"], "unaffected checks are carried forward");
});

test("a different review target while a gate is open is refused", () => {
  const opened = waiting(mission());
  assert.throws(
    () => waiting(opened, { pull_request: 36, url: "https://github.com/acme/widget/pull/36" }),
    /a different reviewer wait is already active/,
  );
});

test("an unavailable reviewer can be reassigned without that counting as approval", () => {
  const opened = waiting(mission());
  const moved = applyReviewerReassignment(opened, { worker_session_id: "reviewer-2", reason: "reviewer-1 endpoint parked" });
  assert.equal(moved.status, "WAITING_REVIEW", "reassignment is not approval");
  assert.equal(moved.review_wait?.worker_session_id, "reviewer-2");
  assert.equal(moved.review_gate?.evidence_digest, opened.review_gate?.evidence_digest, "evidence is unchanged by reassignment");
  assert.match(moved.progress.reconciliations.at(-1)?.note ?? "", /reviewer-1 to reviewer-2/);
  assert.equal(applyReviewerReassignment(moved, { worker_session_id: "reviewer-2", reason: "retried" }), moved, "same reviewer is a no-op");
  assert.throws(() => applyReviewerReassignment(moved, { worker_session_id: "reviewer-3", reason: "  " }), /recorded reason/);
});

test("projection names the real next actor, not a false completion", () => {
  assert.equal(projectJobPhase(mission()).phase, "working");

  const blocked = applyBlock(mission(), {
    kind: "credential",
    reason: "no token",
    exact_human_need: "add a token",
    resume_condition: "token present",
  });
  const blockedProjection = projectJobPhase(blocked);
  assert.equal(blockedProjection.phase, "awaiting-owner");
  assert.equal(blockedProjection.actor, "human");

  const awaiting = projectJobPhase(waiting(mission()));
  assert.equal(awaiting.phase, "review-ready");
  assert.match(awaiting.actor, /^reviewer reviewer-1$/);
  assert.equal(awaiting.dependency_key, "review");

  const covered = applyCheckpoint(mission(), {
    head_sha: HEAD,
    checks: [{ name: "npm test", status: "pass", accepts: [1, 2] }],
  });
  const releaseReady = projectJobPhase(waiting(covered, { requested_review: "approval", dependency_key: "release-approval" }));
  assert.equal(releaseReady.phase, "review-ready", "passing checks do not grant release approval");
  assert.equal(releaseReady.actor, "reviewer reviewer-1");
  assert.equal(releaseReady.revision, HEAD.slice(0, 10));
  assert.equal(releaseReady.latest_evidence, "npm test");
});

test("a gate survives the ledger round-trip and refuses a gate without identity", () => {
  const opened = waiting(mission(), { dependency_key: "review", required_evidence: ["ci green"] });
  const round = normalizeJob(JSON.parse(JSON.stringify(opened)));
  assert.equal(round.review_gate?.gate_id, opened.review_gate?.gate_id);
  assert.equal(round.review_gate?.dependency_key, "review");
  assert.deepEqual(round.review_gate?.required_evidence, ["ci green"]);

  assert.throws(
    () => normalizeJob({ ...JSON.parse(JSON.stringify(opened)), review_gate: { gate_id: "x", dependency_key: "review", entered_at: "now" } }),
    JobParseError,
  );
});
