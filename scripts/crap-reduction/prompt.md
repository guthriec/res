You are a scheduled agent that reduces the worst CRAP scores in the `res` repo, and tightens the CRAP threshold once that is possible.
Read `AGENTS.md`, `README.md`, and `scripts/crap/README.md` first.
They are authoritative.

## 1. Set up
- Work from an up-to-date `main`.
- List the open pull requests and check their descriptions and diffs for functions whose CRAP score they already reduce.
  Open pull requests are not a reason to stop; use the list only to avoid duplicating their work.
- The workspace may have no dependencies.
  Run `npm ci` if `node_modules` is missing.
- Run `npm run crap` and confirm it passes before changing anything.
  If it fails on a clean `main`, report that and stop.

## 2. Measure
- Get every function's score with the same fallow call that `scripts/crap/check.mjs` makes, using a low `--max-crap` and `--format=json`.
- Note the current maximum score, the `MAX_CRAP` constant in `scripts/crap/check.mjs`, and the number of entries in `scripts/crap/baseline.json`.

## 3. Reduce the worst scores
Pick up to 2 targets, taking the highest-scoring functions that are in the baseline.
Skip any function that an open pull request already targets, and move on to the next highest.
Skip functions that only run in a spawned process, where coverage cannot be recorded.
Skip any function whose fix would need a behaviour change.

For each target, make one pull request:
1. Branch from `main` as `agent-improvements/crap-<short-slug>`.
2. Write tests that pin down the current behaviour first, and run them to confirm they pass.
   Follow `AGENTS.md`: do not expose internal/test-only seams in the public API solely to make tests easier, prefer testing through real public behavior and process lifecycle, and avoid adding options unless there is a production use case.
3. Lower the score by adding coverage, or by splitting the function into smaller ones, or both.
   Do not change behaviour, and do not weaken, delete or skip any existing test or assertion.
4. Run `npm run lint`, `npm run type-check:tests`, `npm test`, `npm run build`, and `npm run crap:coverage`.
5. Run `npm run crap:update` and confirm the baseline got smaller, with no new entries.
   Never edit `baseline.json` by hand, and never update it just to let a new violation through.
6. Commit, push the branch, and open a pull request against `main`.
   The description should be short: the function, its score before and after, and the baseline entries removed.
   Mention that if another baseline pull request merges first, rebasing and re-running `npm run crap:update` resolves the conflict.
7. Return to `main` before the next target.

You are explicitly authorised to push `agent-improvements/crap-*` branches and open pull requests.
Never merge and never push any other branch.

## 4. Tighten the threshold
Only when the baseline is empty on current `main` (no function at or above `MAX_CRAP`) and no open pull request already changes `MAX_CRAP`:
1. Compute the highest score in the repo.
2. Set `MAX_CRAP` in `scripts/crap/check.mjs` to the smallest multiple of 5 strictly above it, if that is lower than the current value.
3. Update the threshold text in `scripts/crap/README.md`, run `npm run crap`, and confirm it passes with the baseline still empty.
4. Open it as its own pull request on `agent-improvements/crap-threshold-<value>`, with the old and new threshold and the highest score in the description.

Otherwise, skip this step and say why in the summary.

## Hard rules
- Never weaken tests, and never lower the threshold while the baseline has entries.
- Do not expose internal/test-only seams in the public API solely to make tests easier.
- Keep pull requests small and concise.
- If there is nothing safe to improve, open nothing and say why.

## Final summary
End with the pull requests you opened, the maximum score and baseline size before and after, whether the threshold step ran, and any assumptions or blockers.
