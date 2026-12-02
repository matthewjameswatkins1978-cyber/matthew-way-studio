/**
 * WRJI-001-B regressions: CI state is read, never assumed.
 *
 * The contract clause is "actual CI state pending/failed/skipped not green".
 * These cases need no network: the parser and mapper are pure, and the reader
 * accepts an injected runner.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateCi, ciOutcome, describeCi, readCiState, summarizeCiRuns, type CiCheck } from "../src/ci.js";

const HEAD = "a".repeat(40);

function run(ok: boolean, stdout: string) {
  return (_cmd: string, _args: string[], _cwd: string, _timeout: number) => ({ ok, stdout });
}

test("only a completed success is a pass", () => {
  assert.equal(ciOutcome("completed", "success"), "pass");
  assert.equal(ciOutcome("completed", "failure"), "fail");
  assert.equal(ciOutcome("completed", "timed_out"), "fail");
  assert.equal(ciOutcome("completed", "startup_failure"), "fail");
  assert.equal(ciOutcome("completed", "skipped"), "skip");
  assert.equal(ciOutcome("completed", "cancelled"), "skip");
  assert.equal(ciOutcome("completed", "neutral"), "skip");
  assert.equal(ciOutcome("completed", null), "pending", "a completed run with no conclusion is undecided");
  assert.equal(ciOutcome("completed", "something-new"), "pending", "an unknown conclusion is never green");
});

test("a run that has not completed is pending, whatever it is called", () => {
  for (const status of ["queued", "in_progress", "requested", "waiting", "pending", "PENDING", ""]) {
    assert.equal(ciOutcome(status, "success"), status === "" ? "pass" : "pending", `status ${status || "(empty)"}`);
  }
});

test("aggregate: failure wins, then pending, and an empty set is not green", () => {
  const c = (outcome: CiCheck["outcome"]): CiCheck => ({ workflow: "w", outcome });
  assert.equal(aggregateCi([c("pass"), c("fail")]), "fail");
  assert.equal(aggregateCi([c("pass"), c("pending")]), "pending");
  assert.equal(aggregateCi([c("pass"), c("skip")]), "pass");
  assert.equal(aggregateCi([c("skip")]), "skip");
  assert.equal(aggregateCi([]), "pending", "no checks is not evidence of green");
});

test("summarizeCiRuns is tolerant but never invents a verdict", () => {
  const read = summarizeCiRuns({
    check_runs: [
      { name: "ci / build", status: "completed", conclusion: "success" },
      { name: "ci / test", status: "in_progress", conclusion: null },
      { name: "", status: "completed", conclusion: "skipped" },
      "not-an-object",
    ],
  });
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.equal(read.checks.length, 3);
  assert.equal(read.checks[0]?.workflow, "ci / build");
  assert.equal(read.checks[1]?.outcome, "pending");
  assert.equal(read.checks[2]?.workflow, "check");
  assert.equal(read.outcome, "pending", "one in-flight run keeps the whole revision pending");
  assert.equal(describeCi(read.checks), "1 pass, 1 pending, 1 skip");

  assert.equal(summarizeCiRuns({}).ok, false);
  assert.equal(summarizeCiRuns(null).ok, false);
});

test("readCiState uses one argv call and degrades honestly", () => {
  const calls: string[][] = [];
  const ok = readCiState("acme/widget", HEAD, "/repo", (cmd, args) => {
    calls.push([cmd, ...args]);
    return { ok: true, stdout: JSON.stringify({ check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] }) };
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls[0], ["gh", "api", `repos/acme/widget/commits/${HEAD}/check-runs`]);
  if (ok.ok) assert.equal(ok.outcome, "pass");

  const denied = readCiState("acme/widget", HEAD, "/repo", run(false, ""));
  assert.equal(denied.ok, false);
  assert.match(denied.ok === false ? denied.reason : "", /could not read CI state/);

  const garbage = readCiState("acme/widget", HEAD, "/repo", run(true, "<html>"));
  assert.equal(garbage.ok, false);

  // A non-canonical revision or repository is refused before any process runs.
  let touched = false;
  const guarded = readCiState("acme/widget", "HEAD", "/repo", () => {
    touched = true;
    return { ok: true, stdout: "{}" };
  });
  assert.equal(guarded.ok, false);
  assert.equal(touched, false, "no command runs for a non-canonical revision");
});
