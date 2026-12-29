// The TypeScript package supplies the adapter and the test port. Host integrations
// supply the same scenario corpus and IR evidence to both backends.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const adapter = join(packageRoot, "adapters", "node-typescript", "adapter.mjs");
const project = join(packageRoot, "tests", "fixtures", "orchestration", "project");
const generated = "src/generated/node-typescript/scenario-tests";
export const plannerPort = join(project, "src", "testing", "port.mjs");

export function materializeNodeProject(root, { scenarioHome, irEvidence, revision }) {
  mkdirSync(join(root, "lekalo"), { recursive: true });
  cpSync(join(project, "lekalo", "test-port.json"), join(root, "lekalo", "test-port.json"));
  cpSync(scenarioHome, join(root, "lekalo", "scenarios"), { recursive: true });
  mkdirSync(join(root, ".lekalo", "cache", "ir"), { recursive: true });
  cpSync(irEvidence, join(root, ".lekalo", "cache", "ir", "planner.json"));
  mkdirSync(join(root, "src", "testing"), { recursive: true });
  cpSync(plannerPort, join(root, "src", "testing", "port.mjs"));
  cpSync(join(project, "src", "testing", "port.selftest.mjs"), join(root, "src", "testing", "port.selftest.mjs"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", private: true }));
  const profile = {
    id: "scenario-fixture",
    mode: "observed",
    target: "node-typescript",
    readRoots: [
      { path: "lekalo", kind: "tree" },
      { path: ".lekalo", kind: "tree" },
      { path: "src", kind: "tree" },
    ],
    exclusions: [],
    provenance: { origin: "declared", revision, disposition: "public-fixture" },
  };
  const path = join(root, "scenario.profile.json");
  writeFileSync(path, JSON.stringify(profile));
  return path;
}

function exchange(root, operation, scenario, seed, options = {}) {
  const request = {
    protocol: "lekalo.target/v1",
    protocol_version: "0.3.2",
    project_root: ".",
    operation,
    ir_path: `lekalo/scenarios/${scenario}`,
    target: "node-typescript",
    profile: "scenario-fixture",
    request_id: "req-" + createHash("sha256").update(String(seed)).digest("hex"),
    ...options,
  };
  const profile = readFileSync(join(root, "scenario.profile.json"), "utf8");
  const result = spawnSync(process.execPath, [adapter, "--lekalo-project-profile-json", profile], {
    cwd: root, input: JSON.stringify(request), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `adapter exited ${result.status}: ${result.stderr.slice(0, 2000)}`);
  const lines = result.stdout.split("\n").filter((line) => line.trim().startsWith("{"));
  const envelope = JSON.parse(lines.at(-1));
  assert.equal(envelope.status, "ok", `adapter refused ${operation}: ${JSON.stringify(envelope.error)}`);
  return envelope;
}

export function generateScenario(root, scenario, drySeed, applySeed) {
  const dry = exchange(root, "generate", scenario, drySeed, { dry_run: true });
  // Three support files, one test and one sidecar per scenario.
  assert.equal(dry.writes.length, 5, `${scenario}: ${JSON.stringify(dry.writes.map((w) => w.path))}`);
  assert.match(dry.evidence.plan_id, /^plan-[0-9a-f]{64}$/);
  for (const entry of dry.writes) {
    assert.ok(entry.path.startsWith(`${generated}/`), entry.path);
  }
  const apply = exchange(root, "generate", scenario, applySeed, { dry_run: false, plan_id: dry.evidence.plan_id });
  assert.deepEqual(apply.writes, dry.writes, `${scenario}: apply echo`);
  for (const entry of dry.writes) {
    const bytes = readFileSync(join(root, ...entry.path.split("/")));
    assert.equal("sha256:" + createHash("sha256").update(bytes).digest("hex"), entry.sha256, entry.path);
  }
}

export function verifyScenario(root, scenario, seed) {
  return exchange(root, "verify", scenario, seed);
}

export function runGeneratedTests(root, scenarios) {
  const home = join(root, generated);
  const files = readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => relative(home, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
  // An empty argument list would let node --test discover a different suite.
  assert.ok(files.length > 0, "missing generated tests");
  assert.deepEqual(files, scenarios.map((file) => "planner/" + file.replace(/\.json$/, ".test.ts")).sort(),
    "generated tests must cover exactly the planner corpus");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_RUNNER;
  return spawnSync(process.execPath, ["--test", ...files], { cwd: home, encoding: "utf8", timeout: 180_000, env });
}

// Negative control for the cross-backend comparison. Only mutate the temporary port.
export function lieNodePort(root) {
  const portFile = join(root, "src", "testing", "port.mjs");
  const original = readFileSync(portFile, "utf8");
  const mutated = original.replace(
    "emissions() {\n    return emissions.map((entry) => ({ ...entry }));\n  }",
    "emissions() {\n    return [];\n  }",
  );
  assert.notEqual(mutated, original, "the node mutation applies");
  writeFileSync(portFile, mutated);
}
