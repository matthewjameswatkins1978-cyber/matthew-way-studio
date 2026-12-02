# WRJI-002 install and rollback plan (Studio side)

Status: prepared, **not executed**. Installation and merge remain Lucy's authority.
Prepared against `feat/wrji-002-integration`, base `af043dc` (phase-1 Studio merge).

## What changed, and why it is safe to install

Additive only, no migration:

| Surface | Change | Compatibility |
| --- | --- | --- |
| `JobState.bridge` | optional cross-component binding record | absent in every existing ledger; `normalizeJob` tolerates absence |
| `ReviewGate.approval_consumed_at` | optional one-shot approval marker | absent means "no approval consumed" |
| `JobState.review_gate` | unchanged shape otherwise | phase-1 ledgers load unchanged |
| schema version | stays `3` | no reader/writer split is introduced |

`normalizeBridge` rejects a malformed binding and a bridge pointing at a
different gate than the open one. That is deliberate: a bad binding is a crossed
wire, and the honest failure is a parse error, not silent wrong-job behaviour.

## Pins (as at handover)

- Studio installed pin: `633f4be6f5a56164b828ae797bbd74ef75998711` (Lucy's, unchanged by this work).
- Studio development base: feature/sleep-wake, merge `af043dc3`.
- This branch: `feat/wrji-002-integration` @ the SHA in the mission receipt.
- Client (pi-bits) installed path: `724dead`; client phase-2 work rides Lucy's pin, not this document.

## Install

1. **Never edit the active install in place.** Stop the Pi session that loads Studio.
2. Build a clean copy from the pinned SHA:
   - `git worktree add <staging> <sha>`
   - `npm ci` (use `--prefer-offline` if the offline cache misses) and `npm run build`
   - `npm test` and `npm run typecheck` in that copy; record the counts.
3. Preserve the current install as the rollback target, e.g. rename
   `<install>` to `<install>.rollback-<date>` — do not delete it.
4. Swap the built copy into `<install>`.
5. Restart Pi and verify (below).

## Rollback

1. Stop Pi.
2. Restore the preserved directory: `<install>.rollback-<date>` back to `<install>`.
3. Restart and verify.

### Rollback data consequence (verified against the 633f4be source, not assumed)

`normalizeJob` in 633f4be constructs the job from an explicit field list, so an
older build does **not** merely ignore the new fields: it **drops them on the
next write**. Verified by reading `633f4be:src/schema.ts`, and by round-tripping
a job carrying both fields through the current build (they survive here).

What that means if you roll back after this branch has been used:

- `bridge` is lost permanently on the first mutation under the old build. The
  mission keeps its evidence and gate, but the cross-component binding must be
  re-established with `bindGate` after re-installing.
- `approval_consumed_at` is lost too, so a consumed approval could be replayed
  after a rollback. Treat rollback after any approval has been consumed as a
  decision that needs re-authorisation rather than a routine undo; re-verify the
  approval state before trusting the gate again.

Schema version stays 3, so a *newer* build reading an old record is fine. The
asymmetry is only old-reads-new. That is the one-way door in this plan and it is
called out here rather than discovered later.

Rollback triggers, any one of them:
- `studio_status` fails to load an existing ledger, or reports a parse error.
- A gate cannot be opened or bound (`bindGate` refuses with an identity reason).
- Tests below do not reproduce their stated counts on the installed copy.

## Verify after install

1. `studio_status` on an existing project loads without a parse error.
2. Open a gate, `bindGate`, then replay an identical bind: it must answer
   `deduped`, not create a second binding.
3. A `job/continuation.v1` naming a digest the ledger does not hold must be
   refused, not applied.
4. `applyReviewAcceptance` twice with the same approval: second call must answer
   `deduped`, and neither call may complete a mission.
5. `npm test` reproduces the receipt count on the installed copy.

## Known limitations carried into this install

- Studio reads CI only when `gh` is available and authenticated; otherwise it
  reports "CI not read" rather than assuming green.
- `observed_by` is a caller label except where CI supplies it.
- The cross-component replay is deterministic and transport-real on the client
  side; Studio's side is proven against the real envelope shape, not a live
  network hop it does not own.
- One intermittent full-suite flake was observed during this work:
  `ownership-atomic.test.ts` "a mutation after recovery never writes back the
  abandoned claim" failed twice under parallel load and passed in isolation
  (12/12) and in a subsequent full run (263/263). It is pre-existing code on a
  path this branch does not touch, and it is recorded rather than smoothed over.
