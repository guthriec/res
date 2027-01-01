import assert from "node:assert/strict";
import { test } from "node:test";
import { optimisticGuesses } from "../guard.mjs";

const fn = (name, source, tier) => ({ name, coverage_source: source, coverage_tier: tier });
const report = (...findings) => ({ findings, summary: { istanbul_total: findings.length } });

test("rejects only guesses above 0%", () => {
  const guesses = optimisticGuesses(report(
    fn("measured", "istanbul", "high"),
    fn("guessedZero", "estimated", "none"),
    fn("guessedPartial", "estimated", "partial"),
    fn("guessedHigh", "estimated", "high"),
  ));
  assert.deepEqual(guesses.map(({ name }) => name), ["guessedPartial", "guessedHigh"]);
});

test("fails closed when the report does not list every function", () => {
  assert.throws(() => optimisticGuesses({ findings: [], summary: { istanbul_total: 0 } }), /listed 0/);
  const partial = { findings: [fn("a", "istanbul", "high")], summary: { istanbul_total: 2 } };
  assert.throws(() => optimisticGuesses(partial), /listed 1 of 2/);
});
