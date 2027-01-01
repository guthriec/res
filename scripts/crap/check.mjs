#!/usr/bin/env node
/**
 * Gate on CRAP scores with fallow, using the Vitest coverage at coverage/coverage-final.json.
 * Pass `--update-baseline` to rewrite scripts/crap/baseline.json.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { optimisticGuesses } from "./guard.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const coverage = join(root, "coverage/coverage-final.json");
const baseline = join(root, "scripts/crap/baseline.json");
const fallow = join(dirname(createRequire(import.meta.url).resolve("fallow/package.json")), "bin/fallow");
const args = process.argv.slice(2);
// A function fails at this score or higher. Lower it once no function reaches it, see README.md.
const MAX_CRAP = 30;

if (args.some((arg) => arg !== "--update-baseline")) {
  console.error(`Unknown argument(s): ${args.join(" ")}`);
  process.exit(2);
}
if (!existsSync(coverage)) {
  console.error(`No coverage at ${coverage}; run \`npm run crap:coverage\` first.`);
  process.exit(2);
}

function health(maxCrap, extraArgs, stdio = "inherit") {
  // The other thresholds are out of reach so that only CRAP gates.
  const flags = ["health", "--complexity", `--max-crap=${maxCrap}`, "--max-cyclomatic=9999",
    "--max-cognitive=9999", `--coverage=${coverage}`, "--no-cache", ...extraArgs];
  const result = spawnSync(process.execPath, [fallow, ...flags], {
    cwd: root,
    stdio,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, FALLOW_TELEMETRY_DISABLED: "1" },
  });
  if (result.error) throw result.error;
  return result;
}

const baselineArgs = ["--baseline-mode=identity"];

if (args.includes("--update-baseline")) {
  process.exit(health(MAX_CRAP, [...baselineArgs, `--save-baseline=${baseline}`, "--report-only"]).status ?? 1);
}

const everything = health(1, ["--format=json", "--quiet", "--report-only"], "pipe");
if (everything.status !== 0) {
  console.error(everything.stderr || everything.stdout);
  process.exit(everything.status ?? 1);
}
const guesses = optimisticGuesses(JSON.parse(everything.stdout));
for (const { path, line, name, coverage_tier: tier } of guesses) {
  console.error(`- ${path}:${line} ${name}: no coverage data, and fallow guessed above 0% (${tier})`);
}

const gate = health(MAX_CRAP, [...baselineArgs, `--baseline=${baseline}`]);

if (guesses.length > 0) {
  console.error(`CRAP check failed: ${guesses.length} function(s) would be scored on guessed coverage.`);
  process.exit(1);
}
process.exit(gate.status ?? 1);
