#!/usr/bin/env node
// Issue #114 observed-baseline gate.
//
// The Node planner implementation stays the observed baseline while the
// first contracted Laravel + Vue pilot runs on the critical path. This
// gate keeps that claim honest over `tests/fixtures/pilot/observed-baseline/`:
//
//   1. the closed manifest shape (closed key sets, digest grammar, no
//      self-reference);
//   2. every pinned digest matches the live bytes — a baseline drift is
//      a loud refusal, never a silent re-pin;
//   3. the pinned behavior baseline is CURRENT, not historical: the gate
//      re-derives the semantic outcome rows from a fresh corpus run
//      (the committed node-typescript adapter generates every scenario,
//      the generated tests execute under the real `node --test` runner,
//      the durable run records normalize to step/outcome rows) and
//      compares them row by row;
//   4. the equivalence artifact the removal gate consumes stays pinned.
//
// Run from the staged Lekalo host. The port and adapter belong to this package.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateScenario, materializeNodeProject, plannerPort, runGeneratedTests } from "./lib/planner-scenarios.mjs";

const repoRoot = process.cwd();
const baselineDir = "tests/fixtures/pilot/observed-baseline";
const manifestPath = `${baselineDir}/node-planner.baseline.json`;
const scenarioHome = join(repoRoot, "tests", "fixtures", "orchestration", "project", "lekalo", "scenarios");
const irEvidence = join(repoRoot, "tests", "fixtures", "adapter-conformance", "inputs", "ir-minimal.json");
const RUN_RECORD_DIR = join(".lekalo", "import", "scenario-runs");
const DIGEST_GRAMMAR = /^sha256:[0-9a-f]{64}$/;

const sha256File = (path) =>
  "sha256:" + createHash("sha256").update(readFileSync(path)).digest("hex");

let failures = 0;
const step = (name, body) => {
  try {
    body();
    process.stdout.write(`ok - ${name}\n`);
  } catch (error) {
    failures += 1;
    process.stdout.write(`FAIL - ${name}\n${error?.stack ?? error}\n`);
  }
};

const scenarioFiles = readdirSync(scenarioHome).filter((name) => name.endsWith(".json")).sort();
const scenarioIds = scenarioFiles.map((name) => name.replace(/\.json$/, ""));
const manifest = JSON.parse(readFileSync(join(repoRoot, manifestPath), "utf8"));

step("the baseline manifest is closed, self-consistent, and never self-pinning", () => {
  assert.deepEqual(
    Object.keys(manifest).sort(),
    ["digests", "identity", "note", "pins", "role", "schema_version", "target"],
    "closed top-level key set",
  );
  assert.equal(manifest.schema_version, "lekalo/observed-baseline/v0.1.0");
  assert.equal(manifest.identity, "dev.lekalo.observed-baseline@0.1.0");
  assert.equal(manifest.role, "observed-baseline");
  assert.equal(manifest.target, "node-typescript");
  assert.equal(manifest.pins.length, 6, "all baseline artifacts pinned");
  const pinArtifacts = manifest.pins.map((pin) => pin.artifact).sort();
  assert.deepEqual(pinArtifacts, [...new Set(pinArtifacts)], "pin artifacts unique");
  for (const pin of manifest.pins) {
    assert.deepEqual(Object.keys(pin).sort(), ["artifact", "description", "path"], "closed pin shape");
    assert.ok(existsSync(join(repoRoot, ...pin.path.split("/"))), `pinned path exists: ${pin.path}`);
    assert.ok(manifest.digests[pin.path], `pin digest recorded: ${pin.path}`);
  }
  assert.deepEqual(
    Object.keys(manifest.digests).sort(),
    manifest.pins.map((pin) => pin.path).sort(),
    "digest map and pin list agree",
  );
  for (const [path, digest] of Object.entries(manifest.digests)) {
    assert.match(digest, DIGEST_GRAMMAR, `digest grammar: ${path}`);
  }
  assert.ok(!manifest.digests[manifestPath], "the manifest never pins itself");
  // No private naming: planner and target vocabulary only.
  const text = readFileSync(join(repoRoot, manifestPath), "utf8");
  assert.doesNotMatch(text, /taskhub/i, "no consumer-application naming");
});

step("every pinned digest matches the live bytes (drift is a refusal, never a re-pin)", () => {
  for (const [path, digest] of Object.entries(manifest.digests)) {
    const actual = sha256File(join(repoRoot, ...path.split("/")));
    assert.equal(actual, digest, `stale baseline pin: ${path}`);
  }
});

step("the event envelope pins the observed ledger shape and the run-record contract", () => {
  const envelope = JSON.parse(readFileSync(join(repoRoot, baselineDir, "event-envelope.json"), "utf8"));
  assert.deepEqual(Object.keys(envelope).sort(), [
    "binding", "envelope_members", "events", "identity", "note", "role", "schema_version", "target",
  ]);
  assert.deepEqual(envelope.envelope_members, ["id", "kind", "operation"]);
  assert.equal(envelope.binding.record_contract.identity, "dev.lekalo.scenario-run@0.4.0");
  // The pinned observed envelope is the shape the committed port ledger
  // actually emits: {kind, id, operation} per emission.
  const port = readFileSync(plannerPort, "utf8");
  assert.match(port, /capture log entries/);
  assert.match(port, /event: \{ kind: "event", id: "planner\.task_focused" \}/);
  assert.match(port, /emissions\.push\(\{ \.\.\.outcome\.event, operation: operationId \}\)/);
});

step("the pinned behavior baseline is current: a fresh corpus run reproduces every row", () => {
  const baseline = JSON.parse(readFileSync(
    join(repoRoot, baselineDir, "behavior", "node.scenario-rows.json"),
    "utf8",
  ));
  assert.equal(baseline.schema_version, "lekalo/observed-behavior-baseline/v0.1.0");
  assert.equal(baseline.runner, "node:test");
  assert.equal(scenarioFiles.length, 6, "planner corpus size");
  assert.equal(scenarioFiles.length, baseline.corpus.scenario_count, "corpus size");
  assert.deepEqual(Object.keys(baseline.scenarios).sort(), scenarioIds, "baseline covers the corpus");
  assert.equal(baseline.corpus.scenarios.length, scenarioFiles.length, "one pin per scenario");
  for (const file of scenarioFiles) {
    const digest = sha256File(join(scenarioHome, file));
    const pinned = baseline.corpus.scenarios.find((entry) => entry.id === file.replace(/\.json$/, ""));
    assert.ok(pinned, `corpus pin: ${file}`);
    assert.equal(pinned.digest, digest, `corpus pin current: ${file}`);
  }

  // --- the fresh node corpus run -----------------------------------------
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lekalo-observed-baseline-")));
  try {
    materializeNodeProject(root, { scenarioHome, irEvidence, revision: "issue-114-observed-baseline" });
    for (const [index, file] of scenarioFiles.entries()) {
      generateScenario(root, file, `dry-${index + 1}`, `apply-${index + 1}`);
    }
    const run = runGeneratedTests(root, scenarioFiles);
    assert.equal(run.status, 0, `node suite failed:\n${`${run.stdout}${run.stderr}`.slice(0, 4000)}`);

    const semanticRows = (record) => record.assertions.map((row) => ({
      step_id: row.step_id,
      observes: row.observes,
      kind: row.kind,
      outcome: row.outcome,
    }));
    for (const id of scenarioIds) {
      const recordPath = join(root, ...RUN_RECORD_DIR.split("/"), `${id}.json`);
      assert.ok(existsSync(recordPath), `run record: ${id}`);
      assert.deepEqual(
        semanticRows(JSON.parse(readFileSync(recordPath, "utf8"))),
        baseline.scenarios[id],
        `${id}: the observed rows moved - re-pin the baseline consciously, never silently`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

step("the equivalence artifact stays pinned for the removal gate", () => {
  const cmp = JSON.parse(readFileSync(
    join(repoRoot, "tests/fixtures/pilot/equivalence/node-laravel.scenario-comparison.json"), "utf8",
  ));
  assert.equal(cmp.identity, "dev.lekalo.scenario-comparison@0.1.0");
  assert.deepEqual(Object.keys(cmp.scenarios).sort(), scenarioIds, "comparison covers the corpus");
  for (const [id, rows] of Object.entries(cmp.scenarios)) {
    assert.deepEqual(rows.node, rows.php, `${id}: comparison rows disagree`);
    assert.equal(rows.equal, true, `${id}: the comparison artifact must stay all-equal`);
  }
});

if (failures > 0) {
  process.stderr.write(`${failures} observed-baseline gate step(s) failed\n`);
  process.exit(1);
}
process.stdout.write(`${JSON.stringify({ ok: true, gate: "observed-baseline", target: "node-typescript" })}\n`);
