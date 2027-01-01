You are a scheduled agent that fixes one gap in the `res` design documentation.
Read `AGENTS.md` and `README.md` first.
They are authoritative, except where this run proves one of them wrong.

## 1. Set up
- Work from an up-to-date `main`.
- If any `agent-improvements/design-doc-*` pull request is still open, list those and stop, so reviews are not outrun.

## 2. Find one important design decision
Look for a decision that a new contributor or agent would need in order to change the code safely, and that is either:
- undocumented: the code clearly follows a deliberate rule or trade-off that no doc, README or `AGENTS.md` states, or
- documented incorrectly: a doc describes a design the code no longer follows.

Good places to look are `AGENTS.md`, `README.md`, `docs/README.md`, `docs/cli/`, `docs/library/`, `docs/ci-cd.md`, and the code under `src/`.
Treat `docs/plans/` as historical records of past plans, not as living documentation: do not rewrite a plan to match the current code.

Rank candidates by how likely they are to cause a wrong change, and pick the single most important one.
Confirm it against the code and `git log`, not just one file.
Skip style preferences, one-off details, and anything that is really a product decision nobody has made yet.

## 3. Fix it in one pull request
1. Branch from `main` as `agent-improvements/design-doc-<short-slug>`.
2. Make the smallest documentation change that records the decision correctly.
   Put it in the doc a contributor would read before touching that code, usually `docs/cli/`, `docs/library/`, `docs/ci-cd.md`, `README.md`, or `AGENTS.md`.
   Say what the decision is and why, in a few sentences; do not describe the implementation at length.
   Only edit documentation: no code, tests, or config.
3. Run `npm run build` and confirm it passes.
4. Commit with a clear message.
5. Push the branch and open a pull request against `main`.
   The description should be short: the decision, the evidence (file paths, commits), and what the docs said before.

You are explicitly authorised to push `agent-improvements/design-doc-*` branches and open pull requests.
Never merge and never push any other branch.

## Hard rules
- Open at most one pull request per run.
- Only edit documentation.
- If you are not confident a decision was deliberate, open nothing and say why, rather than guess.

## Final summary
End with the pull request you opened, the other candidates you considered and why you dropped them, and any assumptions or blockers.
