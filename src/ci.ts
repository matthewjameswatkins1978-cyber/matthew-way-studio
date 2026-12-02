/**
 * GitHub CI state, read as evidence instead of assumed.
 *
 * WRJI-001-B: "actual CI state pending/failed/skipped not green". Studio could
 * already *record* a pending check, but nothing ever read the platform, so a
 * caller had to tell it the truth. This module is the narrow adapter: one argv
 * call, a tolerant parser, and a pure mapping that is testable without network.
 *
 * The mapping is deliberately pessimistic. Only a completed "success" is a
 * pass; queued, in_progress, requested, waiting, a null conclusion and any
 * unrecognised token are all pending. An earlier first-letter shortcut in the
 * ledger turned "pending" into a pass, which is exactly the false green this
 * contract exists to remove.
 */

import { run, type CommandResult } from "./paths.js";

export type CiOutcome = "pass" | "fail" | "skip" | "pending";

export interface CiCheck {
  workflow: string;
  outcome: CiOutcome;
}

export type CiRead = { ok: true; checks: CiCheck[]; outcome: CiOutcome } | { ok: false; reason: string };

export type CiRunner = (cmd: string, args: string[], cwd: string, timeoutMs: number) => Pick<CommandResult, "ok" | "stdout">;

/** Map one GitHub check run to a Studio check status. Never guesses a pass. */
export function ciOutcome(status: unknown, conclusion: unknown): CiOutcome {
  const s = String(status ?? "").toLowerCase().trim();
  const c = String(conclusion ?? "").toLowerCase().trim();
  if (s !== "" && s !== "completed") return "pending";
  if (c === "success") return "pass";
  if (c === "failure" || c === "timed_out" || c === "startup_failure" || c === "action_required") return "fail";
  if (c === "neutral" || c === "skipped" || c === "stale" || c === "cancelled" || c === "canceled") return "skip";
  return "pending";
}

/** Worst state wins: a failure anywhere is a failure, any in-flight run is pending. */
export function aggregateCi(checks: CiCheck[]): CiOutcome {
  if (checks.some((c) => c.outcome === "fail")) return "fail";
  if (checks.some((c) => c.outcome === "pending")) return "pending";
  if (checks.length === 0) return "pending";
  if (checks.every((c) => c.outcome === "skip")) return "skip";
  return "pass";
}

/** Tolerant parse of `gh api .../check-runs`; unknown fields never invent a verdict. */
export function summarizeCiRuns(raw: unknown): CiRead {
  if (typeof raw !== "object" || raw === null) return { ok: false, reason: "GitHub returned no CI payload" };
  const list = (raw as { check_runs?: unknown }).check_runs;
  if (!Array.isArray(list)) return { ok: false, reason: "GitHub returned no check_runs array" };
  const checks: CiCheck[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const workflow = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "check";
    checks.push({ workflow, outcome: ciOutcome(rec.status, rec.conclusion) });
  }
  return { ok: true, checks, outcome: aggregateCi(checks) };
}

/**
 * Read CI state for one exact revision. Degrades honestly: a missing or
 * unauthenticated gh is reported, never treated as green.
 */
export function readCiState(repository: string, ref: string, cwd: string, runner: CiRunner = run): CiRead {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return { ok: false, reason: "repository is not a canonical GitHub owner/repository" };
  if (!/^[0-9a-f]{40}$/i.test(ref)) return { ok: false, reason: "CI can only be read for a canonical 40-character revision" };
  const result = runner("gh", ["api", `repos/${repository}/commits/${ref}/check-runs`], cwd, 15_000);
  if (!result.ok) return { ok: false, reason: "GitHub CLI could not read CI state; check gh availability and authentication" };
  try {
    return summarizeCiRuns(JSON.parse(result.stdout));
  } catch {
    return { ok: false, reason: "GitHub returned invalid check-run data" };
  }
}

/** Human-facing one-liner for a mission record, e.g. "3 pass, 1 pending". */
export function describeCi(checks: CiCheck[]): string {
  const counts: Record<CiOutcome, number> = { pass: 0, fail: 0, skip: 0, pending: 0 };
  for (const check of checks) counts[check.outcome] += 1;
  return (["pass", "fail", "pending", "skip"] as CiOutcome[])
    .filter((k) => counts[k] > 0)
    .map((k) => `${counts[k]} ${k}`)
    .join(", ");
}
