#!/usr/bin/env node
// Run the Node half of the staged host comparison. stdout is a single JSON
// document. Read each record before the negative control replaces it.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateScenario, lieNodePort, materializeNodeProject, runGeneratedTests } from "./lib/planner-scenarios.mjs";

const fixtures = join(process.cwd(), "tests", "fixtures");
const scenarioHome = join(fixtures, "orchestration/project/lekalo/scenarios");
const irEvidence = join(fixtures, "adapter-conformance/inputs/ir-minimal.json");
const files = readdirSync(scenarioHome).filter((file) => file.endsWith(".json")).sort();
const root = realpathSync(mkdtempSync(join(tmpdir(), "lekalo-planner-node-")));
const records = join(root, ".lekalo/import/scenario-runs");
const record = (file) => JSON.parse(readFileSync(join(records, file), "utf8"));

function execute(mutated) {
  const result = runGeneratedTests(root, files);
  if (result.error) throw result.error;
  assert.ok(mutated ? result.status > 0 : result.status === 0,
    `unexpected node:test exit ${result.status}: ${(result.stdout + result.stderr).slice(0, 4000)}`);
}

try {
  const profile = materializeNodeProject(root, { scenarioHome, irEvidence, revision: "issue-56-parity-0001" });
  for (const path of [profile, join(root, "lekalo/test-port.json"), join(root, ".lekalo/cache/ir/planner.json")]) {
    assert.ok(existsSync(path), path);
  }
  for (const file of files) generateScenario(root, file, `node-dry-${file}`, `node-apply-${file}`);
  execute(false);
  const baseline = files.map(record);
  const happy = "planner.scenario.focus_happy.json";
  rmSync(join(records, happy));
  lieNodePort(root);
  execute(true);
  process.stdout.write(JSON.stringify({ baseline, mutation: record(happy) }) + "\n");
} finally {
  rmSync(root, { recursive: true, force: true });
}
