#!/usr/bin/env node
// Issue #47 end-to-end scenario-test gate (plans S7/S11).
//
// Drives the COMMITTED single-file adapter artifact exactly like CI does:
// the bundled adapter is spawned with a launch profile, a generate
// dry-run/apply exchange materializes the scenario tests, the project
// harness runs them under `node --test` with type stripping, and the
// durable run records are asserted against the closed evidence contract.
// Re-run cleanliness (byte-identical records over a second full run) and
// the never-pass rule for the concurrency scenario are asserted
// literally.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { generateScenario, materializeNodeProject, runGeneratedTests, verifyScenario } from "./lib/planner-scenarios.mjs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const projectFixture = join(repoRoot, "tests", "fixtures", "orchestration", "project");
const scenarioHome = join(projectFixture, "lekalo", "scenarios");
const irEvidence = join(
  repoRoot, "tests", "fixtures", "adapter-conformance", "inputs", "ir-minimal.json",
);
const RUN_RECORD_DIR = join(".lekalo", "import", "scenario-runs");

const scenarioIds = readdirSync(scenarioHome)
  .filter((name) => name.endsWith(".json"))
  .sort();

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

// A dot in a parent directory must not hide the generated planner tests.
const root = realpathSync(mkdtempSync(join(tmpdir(), "lekalo-scenario.e2e-")));
try {
  step("fixture project materializes with the port and the IR evidence", () => {
    materializeNodeProject(root, { scenarioHome, irEvidence, revision: "issue-47-scenario-e2e-0001" });
    assert.ok(existsSync(join(root, "lekalo", "test-port.json")));
    assert.ok(existsSync(join(root, ".lekalo", "cache", "ir", "planner.json")));
    assert.equal(scenarioIds.length, 6);
  });

  step("the bundled adapter generates every scenario (dry-run then apply)", () => {
    for (const [index, scenario] of scenarioIds.entries()) {
      generateScenario(root, scenario, index + 1, `apply-${index + 1}`);
    }
  });

  step("the port self-test passes against the generated project copy", () => {
    const result = spawnSync(
      process.execPath,
      [join("src", "testing", "port.selftest.mjs")],
      { cwd: root, encoding: "utf8", timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stderr);
  });

  step("the generated tests run green and the concurrency case skips", () => {
    assert.throws(() => runGeneratedTests(root, scenarioIds.slice(1)), /generated tests must cover/);
    const result = runGeneratedTests(root, scenarioIds);
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 0, `generated suite failed:\n${output.slice(0, 4000)}`);
    assert.match(output, /skipped 1/, "the concurrency scenario skips");
    assert.doesNotMatch(output, /lekalo:planner\.scenario\.focus_concurrent \(\d+\.?\d*ms\)\n✖/);
  });

  step("run records satisfy the closed evidence contract", () => {
    for (const scenarioId of [
      "planner.scenario.focus_happy",
      "planner.scenario.focus_error",
      "planner.scenario.focus_idempotent",
      "planner.scenario.focus_concurrent",
      "planner.scenario.focus_denied",
      "planner.scenario.focus_rollback",
    ]) {
      const path = join(root, ...RUN_RECORD_DIR.split("/"), `${scenarioId}.json`);
      assert.ok(existsSync(path), `run record for ${scenarioId}`);
      const record = JSON.parse(readFileSync(path, "utf8"));
      assert.equal(record.schema_version, "lekalo/scenario-run/v0.4.0");
      assert.equal(record.identity, "dev.lekalo.scenario-run@0.4.0");
      assert.equal(record.scenario.id, scenarioId);
      assert.equal(record.binding_mode, "generated");
      assert.equal(record.runner.id, "node:test");
      assert.match(record.test.fingerprint, /^sha256:[0-9a-f]{64}$/);
      assert.ok(record.assertions.length >= 1);
      const outcomes = new Set(record.assertions.map((row) => row.outcome));
      for (const row of record.assertions) {
        assert.ok(
          ["pass", "fail", "unsupported", "infrastructure", "degraded"].includes(row.outcome),
          `closed outcome: ${row.outcome}`,
        );
      }
      if (scenarioId === "planner.scenario.focus_concurrent") {
        assert.ok(
          record.assertions.every((row) => row.outcome === "unsupported"),
          "the race case records unsupported rows only",
        );
      } else {
        assert.ok(!outcomes.has("unsupported"), `${scenarioId}: no silent unsupported rows`);
        assert.ok(outcomes.has("pass"), `${scenarioId}: the assertions passed`);
      }
      // Redaction: no host paths inside the record content.
      const content = readFileSync(path, "utf8");
      assert.doesNotMatch(content, /[/\\]Users[/\\]|[/\\]Temp[/\\]|tmpdir/);
    }
  });

  step("reruns are clean: the second full run reproduces identical records", () => {
    const before = new Map();
    for (const name of readdirSync(join(root, ...RUN_RECORD_DIR.split("/")))) {
      before.set(name, readFileSync(join(root, ...RUN_RECORD_DIR.split("/"), name), "utf8"));
    }
    const result = runGeneratedTests(root, scenarioIds);
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`.slice(0, 2000));
    for (const [name, bytes] of before) {
      assert.equal(
        readFileSync(join(root, ...RUN_RECORD_DIR.split("/"), name), "utf8"),
        bytes,
        `${name} is byte-identical over reruns`,
      );
    }
  });

  step("verify over the generated project reports no drift", () => {
    const envelope = verifyScenario(root, "planner.scenario.focus_happy.json", 3);
    assert.deepEqual(envelope.result?.findings ?? [], []);
  });

  if (failures > 0) {
    process.stderr.write(`${failures} gate step(s) failed\n`);
    process.exit(1);
  }
  process.stdout.write(`scenario e2e gate: ok (${scenarioIds.length} scenarios)\n`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
