# CRAP check

This check scores every function as `complexity² × (1 − coverage)³ + complexity`.
A function fails at `MAX_CRAP` or more, currently 30, set in `check.mjs`.

Scoring is done by [fallow](https://fallow.tools/docs/), pinned to an exact version.

## Running it

Install dependencies with `npm ci`, then run from the repository root:

- `npm run crap` runs the Vitest suite with coverage and checks the scores.
- `npm run crap:coverage` only collects coverage into `coverage/`.
- `npm run crap:check` only checks the collected coverage.
- `npm run crap:update` rewrites the baseline from the collected coverage.
- `npm run test:crap` runs the unit tests for `scripts/crap/guard.mjs`.

## Scope

fallow scans TypeScript/JavaScript source under `src/`.
`.fallowrc.json` excludes `coverage/`, `dist/`, `examples/`, tests, and `scripts/crap/`.

Coverage comes from Vitest (`@vitest/coverage-v8`), writing `coverage/coverage-final.json` with `all: true` for `src/**/*.ts`.
Code that runs only in a spawned process is not recorded by Vitest's in-process coverage.

## Guessed coverage

When fallow has no coverage data for a function, it guesses 85%, 40%, or 0% from how tests import the file.
Because `.fallowrc.json` hides test files from fallow, it currently sees no test imports and guesses 0%.
`guard.mjs` is the safety net: it fails the check on any guess above 0%, so a function cannot pass because of a guess.
It can still fail because of one: a tested function that fallow cannot match to coverage counts as untested.
If the guard fails, get coverage recorded for the named function.

## Baseline

`baseline.json` lists the functions that were already at `MAX_CRAP` or more.
The check fails on a function that is not listed.
A listed function can get worse without failing while it stays in the same fallow severity band.
Entries are keyed by file and function name, so renaming or moving a listed function makes it count as new.

Fix a failure by adding tests or splitting the function.
When you improve a listed function, run `npm run crap:update` and commit the smaller baseline.
Do not update the baseline just to get a new violation through.

## Lowering the threshold

The baseline holds every function at or above `MAX_CRAP`, so it is empty exactly when the highest score in the repository is below `MAX_CRAP`.
Only then lower `MAX_CRAP`, to the smallest multiple of 5 strictly above the highest current score, and update this README.
Run `npm run crap:update` afterwards; the baseline should stay empty.
Do not lower it while the baseline still has entries.
