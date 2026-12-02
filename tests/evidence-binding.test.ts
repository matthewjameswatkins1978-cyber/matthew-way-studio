/**
 * WRJI-001-B regressions: evidence binding and bounded stop-loss.
 *
 * These pin the two failure modes that made Studio report success it had not
 * observed, and the one that made its stop-loss unreachable. Every case is
 * deterministic: no model, no network, no wall clock.
 *
 *  1. A passing check ran against revision A. Completion is claimed at B. The
 *     gate must refuse and name the stale checks instead of carrying a green
 *     result across a tree change.
 *  2. Re-running the affected check at the final revision clears it.
 *  3. Evidence binds only to a revision the caller actually declared. The
 *     ledger's cached revision is never guessed, because it lags the real tree
 *     and guessing produced false staleness.
 *  4. Legacy unbound checks stay acceptable (conservative compatibility) but are
 *     surfaced as a warning, never as silent proof.
 *  5. Turns that only reword prose cannot reset the stop-loss; a real evidence
 *     transition still can.
 *  6. The continuation instruction lists open acceptance items by the same
 *     index rule the gate uses, never by substring of the acceptance prose.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LedgerLocation } from "../src/paths.js";
import type { RepoFacts } from "../src/git.js";
import { applyCheckpoint, evaluateCompletion, startMission } from "../src/mission.js";
import { decideContinuation } from "../src/continuation.js";
import { coerceCheckStatus, normalizeJob, type JobState } from "../src/schema.js";

function facts(over: Partial<RepoFacts> = {}): RepoFacts {
  return {
    root: "/repo",
    is_repo: true,
    remote: "git@github.com:acme/widget.git",
    branch: "main",
    head_sha: "1".repeat(40),
    dirty: false,
    dirty_paths: [],
    upstream: "origin/main",
    detached: false,
    ...over,
  };
}

function location(): LedgerLocation {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mws-wrji-"));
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

const TESTED = "a".repeat(40);
const MOVED = "b".repeat(40);

function mission(): JobState {
  return startMission({ packet: PACKET, location: location(), facts: facts() });
}

test("a passing check bound to an older revision refuses COMPLETE", () => {
  const job = applyCheckpoint(mission(), {
    head_sha: TESTED,
    checks: [{ name: "npm test", status: "pass", accepts: [1, 2] }],
    commits: [TESTED],
    pushed_shas: [TESTED],
  });

  // Something landed after the check ran. The green result no longer describes
  // the bytes that would be accepted.
  const gate = evaluateCompletion(job, {
    outcome: "COMPLETE",
    summary: "shipped",
    head_sha: MOVED,
    pushed_sha: MOVED,
    push_verified: true,
  });
  assert.equal(gate.ok, false);
  assert.ok(
    gate.problems.some((p) => /evidence recorded at a different revision/.test(p) && p.includes("npm test")),
    gate.problems.join(" | "),
  );
});

test("re-running the check at the final revision clears the stale refusal", () => {
  let job = applyCheckpoint(mission(), {
    head_sha: TESTED,
    checks: [{ name: "npm test", status: "pass", accepts: [1, 2] }],
    commits: [TESTED],
    pushed_shas: [TESTED, MOVED],
  });

  const gated = evaluateCompletion(job, {
    outcome: "COMPLETE",
    summary: "shipped",
    head_sha: MOVED,
    pushed_sha: MOVED,
    push_verified: true,
  });
  assert.equal(gated.ok, false, "stale evidence must not complete");

  // The agent re-runs the affected check against the final tree.
  job = applyCheckpoint(job, {
    head_sha: MOVED,
    checks: [{ name: "npm test", status: "pass", accepts: [1, 2] }],
  });
  const cleared = evaluateCompletion(job, {
    outcome: "COMPLETE",
    summary: "shipped",
    head_sha: MOVED,
    pushed_sha: MOVED,
    push_verified: true,
  });
  assert.equal(cleared.ok, true, cleared.problems.join(" | "));
});

test("evidence binds to the declared revision, and an explicit per-check rev wins", () => {
  const job = applyCheckpoint(mission(), {
    head_sha: TESTED,
    checks: [
      { name: "npm test", status: "pass", accepts: [1] },
      { name: "manual probe", status: "pass", rev: MOVED },
    ],
  });
  const byName = new Map(job.evidence.checks.map((c) => [c.name, c]));
  assert.equal(byName.get("npm test")?.rev, TESTED, "checkpoint revision is bound");
  assert.equal(byName.get("manual probe")?.rev, MOVED, "explicit per-check revision is respected");
});

test("the ledger's cached revision is never guessed into evidence", () => {
  // No head_sha declared with the checks: the ledger's repo.current_sha lags the
  // real tree whenever commits happen between checkpoints, so binding to it
  // would manufacture false staleness. The check stays unbound.
  const job = applyCheckpoint(mission(), {
    checks: [{ name: "npm test", status: "pass", accepts: [1, 2] }],
  });
  assert.equal(job.evidence.checks[0]?.rev, undefined);
  assert.equal(job.repo.current_sha, "1".repeat(40), "cached revision was not silently advanced");

  // Unbound legacy evidence still completes, but is reported honestly.
  const gate = evaluateCompletion(
    { ...job, evidence: { ...job.evidence, pushed_shas: [TESTED] } },
    { outcome: "COMPLETE", summary: "shipped", head_sha: TESTED, pushed_sha: TESTED, push_verified: true },
  );
  assert.equal(gate.ok, true, gate.problems.join(" | "));
  assert.equal(gate.warnings.length, 1);
  assert.match(gate.warnings[0] ?? "", /carry no revision binding/);
});

test("observed_by is recorded when declared and absent when it is not", () => {
  const job = applyCheckpoint(mission(), {
    head_sha: TESTED,
    checks: [
      { name: "npm test", status: "pass", observed_by: "machine" },
      { name: "looks right", status: "pass", observed_by: "model" },
      { name: "legacy", status: "pass" },
    ],
  });
  const byName = new Map(job.evidence.checks.map((c) => [c.name, c]));
  assert.equal(byName.get("npm test")?.observed_by, "machine");
  assert.equal(byName.get("looks right")?.observed_by, "model");
  assert.equal(byName.get("legacy")?.observed_by, undefined);
});

test("normalizeJob keeps binding fields and refuses a malformed revision", () => {
  const job = applyCheckpoint(mission(), {
    head_sha: TESTED,
    checks: [{ name: "npm test", status: "pass", rev: TESTED, dirty: true, observed_by: "machine" }],
  });
  const round = normalizeJob(JSON.parse(JSON.stringify(job)));
  assert.equal(round.evidence.checks[0]?.rev, TESTED);
  assert.equal(round.evidence.checks[0]?.dirty, true);
  assert.equal(round.evidence.checks[0]?.observed_by, "machine");

  const malformed = normalizeJob({
    ...JSON.parse(JSON.stringify(job)),
    evidence: {
      ...job.evidence,
      checks: [{ name: "npm test", status: "pass", rev: "not-a-sha", dirty: "yes", observed_by: "guess" }],
    },
  });
  assert.equal(malformed.evidence.checks[0]?.rev, undefined, "a non-SHA binding is refused, not coerced");
  assert.equal(malformed.evidence.checks[0]?.dirty, undefined);
  assert.equal(malformed.evidence.checks[0]?.observed_by, undefined);
});

test("turns that only reword prose cannot reset the bounded stop-loss", () => {
  let job = mission();
  const observe = { turnCompleted: true, errored: false, aborted: false };
  const actions: string[] = [];
  for (let turn = 1; turn <= 4; turn++) {
    // The only change is the agent's own wording: no check, commit, push,
    // artifact or reconciliation landed.
    job = applyCheckpoint(job, { milestone: `attempt ${turn}`, next_action: `reword step ${turn}` });
    const decision = decideContinuation(job, observe);
    actions.push(decision.action);
    job = { ...job, continuation: decision.continuation };
  }
  assert.deepEqual(actions.slice(0, 3), ["continue", "continue", "continue"], "the loop is not stalled prematurely");
  assert.equal(actions[3], "stall", "prose-only work hits the stop-loss instead of running to the turn ceiling");
  assert.match(job.continuation.reason, /without measurable progress/);
});

test("a real evidence transition still resets the unchanged streak", () => {
  let job = mission();
  const observe = { turnCompleted: true, errored: false, aborted: false };
  for (let turn = 1; turn <= 3; turn++) {
    job = applyCheckpoint(job, { next_action: `reword ${turn}` });
    job = { ...job, continuation: decideContinuation(job, observe).continuation };
  }
  assert.equal(job.continuation.unchanged_streak, 2, "two prose-only turns accumulated");

  job = applyCheckpoint(job, { checks: [{ name: "npm test", status: "pass", accepts: [1] }] });
  const decision = decideContinuation(job, observe);
  assert.equal(decision.action, "continue");
  assert.equal(decision.continuation.unchanged_streak, 0, "a recorded check is measurable progress");
});

test("continuation lists open acceptance by index, not by prose substring", () => {
  let job = mission();
  job = applyCheckpoint(job, {
    head_sha: TESTED,
    checks: [{ name: "npm test", status: "pass", accepts: [2], observed_by: "machine" }],
  });
  const decision = decideContinuation(job, { turnCompleted: true, errored: false, aborted: false });
  assert.equal(decision.action, "continue");
  if (decision.action !== "continue") return;
  // accepts:[2] covers "pushed". The old name-text heuristic missed that and
  // told the agent to prove work the gate already accepted.
  assert.match(decision.instruction, /ACCEPTANCE STILL OPEN: tests pass/);
  assert.doesNotMatch(decision.instruction, /ACCEPTANCE STILL OPEN:.*pushed/);
});

test("live dirty state is recorded on checks instead of left unknown", () => {
  const dirty = applyCheckpoint(
    mission(),
    { head_sha: TESTED, checks: [{ name: "npm test", status: "pass", accepts: [1] }] },
    { liveDirty: true },
  );
  assert.equal(dirty.evidence.checks[0]?.dirty, true, "an uncommitted tree is recorded, not guessed clean");

  const clean = applyCheckpoint(
    mission(),
    { head_sha: TESTED, checks: [{ name: "npm test", status: "pass", accepts: [1] }] },
    { liveDirty: false },
  );
  assert.equal(clean.evidence.checks[0]?.dirty, false);

  const declared = applyCheckpoint(
    mission(),
    { head_sha: TESTED, checks: [{ name: "npm test", status: "pass", dirty: false }] },
    { liveDirty: true },
  );
  assert.equal(declared.evidence.checks[0]?.dirty, false, "an explicit per-check declaration wins over the live default");
});

test("evidence from an uncommitted tree is surfaced rather than silently trusted", () => {
  const job = applyCheckpoint(
    mission(),
    { head_sha: TESTED, checks: [{ name: "npm test", status: "pass", accepts: [1, 2] }], pushed_shas: [TESTED] },
    { liveDirty: true },
  );
  const gate = evaluateCompletion(job, {
    outcome: "COMPLETE",
    summary: "shipped",
    head_sha: TESTED,
    pushed_sha: TESTED,
    push_verified: true,
  });
  assert.equal(gate.ok, true, "a dirty-tree check is honest evidence, not a false success on its own");
  assert.ok(
    gate.warnings.some((w) => /uncommitted tree/.test(w) && w.includes("npm test")),
    gate.warnings.join(" | "),
  );
});

test("a pending or unknown check status is never recorded as a pass", () => {
  // The first-letter shortcut mapped "pending"/"queued"/"running" to pass and
  // "success" to skip, so a queued CI job looked green and a real green run
  // covered nothing.
  assert.equal(coerceCheckStatus("pending"), "pending");
  assert.equal(coerceCheckStatus("queued"), "pending");
  assert.equal(coerceCheckStatus("in progress"), "pending");
  assert.equal(coerceCheckStatus("running"), "pending");
  assert.equal(coerceCheckStatus("whatever"), "pending", "unknown is undecided, never green");
  assert.equal(coerceCheckStatus("success"), "pass");
  assert.equal(coerceCheckStatus("SUCCESS"), "pass");
  assert.equal(coerceCheckStatus("green"), "pass");
  assert.equal(coerceCheckStatus("ok"), "pass");
  assert.equal(coerceCheckStatus("skipped"), "skip");
  assert.equal(coerceCheckStatus("cancelled"), "skip");
  assert.equal(coerceCheckStatus("failed"), "fail");
  assert.equal(coerceCheckStatus(undefined), "pass", "an omitted status keeps the explicit default");
});

test("a pending check blocks COMPLETE instead of looking green", () => {
  const job = applyCheckpoint(mission(), {
    head_sha: TESTED,
    checks: [{ name: "ci run 46821819944", status: "pending", accepts: [1, 2] }],
    pushed_shas: [TESTED],
  });
  assert.equal(job.evidence.checks[0]?.status, "pending");
  const gate = evaluateCompletion(job, {
    outcome: "COMPLETE",
    summary: "shipped",
    head_sha: TESTED,
    pushed_sha: TESTED,
    push_verified: true,
  });
  assert.equal(gate.ok, false, "a running CI job is not a finished one");
  assert.ok(gate.problems.some((p) => /checks still pending: ci run 46821819944/.test(p)), gate.problems.join(" | "));
});
