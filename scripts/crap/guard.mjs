/**
 * When fallow has no coverage data for a function, it guesses from test imports.
 * A 0% guess can only make a score harsher.
 * A higher guess could let untested code pass, so those are returned for rejection.
 *
 * `report` must come from a run with `--max-crap 1`, which lists every function.
 */
export function optimisticGuesses(report) {
  const { findings, summary } = report;
  if (findings.length === 0 || findings.length < summary.istanbul_total) {
    throw new Error(`fallow listed ${findings.length} of ${summary.istanbul_total} functions`);
  }
  return findings.filter(
    ({ coverage_source: source, coverage_tier: tier }) => source !== "istanbul" && tier !== "none",
  );
}
