import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

import {loadAdapter} from "./scanner-helpers.mjs";

test("scan nested workspace roots with inherited JSX options and mixed-case sources above 1 MiB", async t => {
  const root = mkdtempSync(join(tmpdir(), "lekalo-observed-project-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const sources = {
    "app/package.json": JSON.stringify({private: true, workspaces: ["core", "web"]}),
    "app/node_modules/shared-config/base.json": JSON.stringify({compilerOptions: {strict: true, target: "ES2022", types: []}}),
    "app/tsconfig.base.json": JSON.stringify({extends: "shared-config/base.json", compilerOptions: {jsx: "react-jsx"}}),
    "app/core/package.json": JSON.stringify({name: "@public/core"}),
    "app/core/tsconfig.json": JSON.stringify({extends: "../tsconfig.base.json", include: ["src"]}),
    "app/core/src/clientPcs.ts": "export const clientPcs = 2;\n",
    "app/web/package.json": JSON.stringify({name: "@public/web", dependencies: {react: "^19"}, devDependencies: {vite: "^7"}}),
    "app/web/tsconfig.json": JSON.stringify({files: [], references: [{path:"./tsconfig.app.json"}]}),
    "app/web/tsconfig.app.json": JSON.stringify({extends: "../tsconfig.base.json", include: ["src"], compilerOptions: {
      paths: {"react/jsx-runtime": ["./src/jsx-runtime.d.ts"]},
    }}),
    "app/web/src/jsx-runtime.d.ts": "export namespace JSX { interface Element {} interface IntrinsicElements { button: { children?: string } } }",
    "app/web/src/App.tsx": "export interface Props { label: string }\nexport function useLabel(p: Props) { return p.label; }\nexport function App(p: Props) { return <button>{useLabel(p)}</button>; }",
  };
  for (let i = 0; i < 57; i++) {
    sources[`app/core/src/feature${i}.ts`] = `export const feature${i} = ${i};\n/*` + "x".repeat(31_579) + "*/";
  }
  for (const [path, content] of Object.entries(sources)) {
    mkdirSync(dirname(join(root, path)), {recursive: true});
    writeFileSync(join(root, path), content);
  }
  const {__lekaloKernel: kernel, __lekaloScanner: scanner} = await loadAdapter();
  const readRoots = Object.keys(sources).filter(path => !path.includes("/src/")).map(path => ({kind: "file", path}));
  readRoots.push({kind: "tree", path: "app/core/src"}, {kind: "tree", path: "app/web/src"});
  const profile = kernel.validateResolvedProjectProfile({id: "standalone", target: "node-typescript", mode: "observed",
    readRoots, exclusions: [], provenance: {origin: "declared", revision: "fixture", disposition: "public-fixture"}});
  if (process.env.LEKALO_OBSERVED_TEST_BIN) {
    await t.test("public CLI returns observed declarations and explains refusals", () => {
      const cli = (args, expected = 0) => {
        const run = spawnSync(process.env.LEKALO_OBSERVED_TEST_BIN, ["--json", ...args], {cwd:root, encoding:"utf8", timeout:120_000});
        assert.equal(run.status, expected, run.stderr || run.stdout);
        return JSON.parse(run.stdout || run.stderr);
      };
      cli(["init", "--adopt", "--project-id", "public_workspace", "--project", "."]);
      for (const id of ["public_core", "public_web"]) cli(["module", "new", id, "--project", "."]);
      const scan = (launch, expected) => cli(["scan", "--target", "node-typescript", "--profile", "standalone", "--project", ".",
        process.execPath, fileURLToPath(new URL("../adapter.mjs", import.meta.url)), "--lekalo-project-profile-json", JSON.stringify(launch)], expected);
      const launch = {id:profile.id, mode:profile.mode, target:profile.target, readRoots, exclusions:[], provenance:profile.provenance};
      mkdirSync(join(root, "src/routes"), {recursive: true});
      writeFileSync(join(root, "src/routes/Outside.tsx"), "export const Outside = 1;");
      const indexPath = join(root, ".lekalo/import/observed/index.json");
      const receipt = scan(launch, 0);
      assert.equal(receipt.mode, "observed");
      const accepted = readFileSync(indexPath, "utf8");
      const index = JSON.parse(accepted);
      assert.equal(index.schema_version, "lekalo/observed-index/v1.3.1");
      assert.ok(index.native_symbols.every(row => row.path.startsWith("app/")));
      assert.deepEqual(index.native_symbols.filter(row => row.path === "app/web/src/App.tsx").map(row=>row.qualified_name).sort(),
        ["App", "Props", "Props.label", "useLabel"]);
      assert.ok(index.symbols.some(row => row.location?.path === "app/web/src/App.tsx"));
      assert.ok(index.symbols.every(row => row.status === "inferred" && row.provenance.origin === "observed" && row.promoted === false));
      const invalid = scan({...launch, provenance:{...profile.provenance, disposition:"pilot"}}, 1).diagnostics[0];
      assert.equal(invalid.data.code,"profile-provenance-disposition");
      assert.match(JSON.stringify(invalid.causes), /public-fixture.*user-confirmed.*unconfirmed/);
      const extra = "app/core/src/bulk";
      mkdirSync(join(root, extra));
      try {
        for (let i = 0; i < 5; i++) writeFileSync(join(root, extra, `part${i}.ts`), " ".repeat(3_200_000));
        const exceeded = scan(launch, 1).diagnostics[0];
        assert.equal(exceeded.data.code, "scan-source-budget");
        const budget = exceeded.causes.find(cause => cause.id === "observed.scan-limit").data;
        assert.equal(budget.limit, 16 * 1024 * 1024);
        assert.equal(budget.found, 5 * 3_200_000 + Object.values(sources).reduce((sum, text) => sum + Buffer.byteLength(text), 0));
        assert.equal(readFileSync(indexPath, "utf8"), accepted);
      } finally { rmSync(join(root, extra), {recursive: true, force: true}); }
      const path = "app/web/src/App.tsx";
      writeFileSync(join(root, path), sources[path] + '\n/* 🎵 */ import "missing-dependency";\n');
      try {
        const unresolved = scan(launch, 1).diagnostics[0];
        assert.equal(unresolved.data.code, "scan-unresolved-import");
        assert.equal(unresolved.source.path, path);
        const {start, end} = unresolved.source.range;
        assert.equal(readFileSync(join(root, path)).subarray(start.byte, end.byte).toString(), "missing-dependency");
        assert.equal(readFileSync(indexPath,"utf8"), accepted);
      } finally { writeFileSync(join(root, path), sources[path]); }
      const oversized = "app/core/src/Large.ts";
      const fileLimit = 4 * 1024 * 1024;
      writeFileSync(join(root, oversized), " ".repeat(fileLimit + 17));
      try {
        const refused = scan(launch, 1).diagnostics[0];
        assert.equal(refused.data.code, "scan-source-budget");
        assert.equal(refused.source.path, oversized);
        const limit = refused.causes.find(cause => cause.id === "observed.scan-limit");
        assert.deepEqual(limit.data, {found: fileLimit + 17, limit: fileLimit});
        assert.equal(readFileSync(indexPath, "utf8"), accepted);
        assert.equal(scan({...launch, exclusions: [oversized]}, 0).mode, "observed");
        const rescanned = JSON.parse(readFileSync(indexPath, "utf8"));
        assert.deepEqual(rescanned.native_symbols.map(row => row.path), index.native_symbols.map(row => row.path));
      } finally { rmSync(join(root, oversized)); }

    });
  }
  const readView = kernel.createReadView(root, profile.readRoots, profile);
  const bytes = Object.values(sources).reduce((sum, content) => sum + Buffer.byteLength(content), 0);
  const index = scanner.runScan({profile, readView, permittedProjectRoot: root, limits: {bytes, files: Object.keys(sources).length}});
  assert.deepEqual(index.diagnostics.filter(row => row.severity === "error"), []);
  assert.deepEqual(readView.counters(), {filesRead: Object.keys(sources).length, bytesRead: bytes});
  assert.deepEqual(index.projects.map(project => project.extendsChain.map(link => link.resolved)), [
    ["app/tsconfig.base.json", "app/node_modules/shared-config/base.json"], ["app/tsconfig.base.json", "app/node_modules/shared-config/base.json"], [],
  ]);
  assert.deepEqual(index.symbols.filter(row => row.module === "app/web/src/App.tsx").map(row => row.qualifiedName).sort(),
    ["App", "Props", "Props.label", "useLabel"]);
  assert.ok(index.symbols.some(row => row.module === "app/core/src/clientPcs.ts" && row.qualifiedName === "clientPcs"));
  const smaller = kernel.createReadView(root, profile.readRoots, profile);
  smaller.permittedProjectRoot = root;
  const refused = scanner.scanOperation({operation:"scan", profile, readView:smaller, limits:{bytes:bytes - 1}});
  assert.deepEqual(refused.diagnostics[0].bound, {found:bytes, limit:bytes - 1});
});

test("scan keeps compiler diagnostics and framework evidence from both configured projects", async t => {
  const root = mkdtempSync(join(tmpdir(), "lekalo-project-options-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const readRoots = [];
  for (const [name, strictNullChecks] of [["core", true], ["web", false]]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "tsconfig.json"), JSON.stringify({
      compilerOptions: {strictNullChecks, paths: {hono: ["./hono.d.ts"]}, types: []},
      include: ["*.ts"],
    }));
    writeFileSync(join(root, name, "hono.d.ts"), "export declare class Hono { get(path: string, handler: () => void): void; route(path: string, child: Hono): void }");
    writeFileSync(join(root, name, "app.ts"), [
      'import {Hono} from "hono";',
      ...(name === 'web' ? ['import {app as fromCore} from "../core/app";'] : []),
      'export const value: string = null;',
      'export const app = new Hono();',
      `app.get("/${name}", () => {});`,
      ...(name === "web" ? ['app.route("/mount", fromCore);'] : []),
    ].join("\n"));
    readRoots.push({kind: "tree", path: name});
  }
  const {__lekaloKernel: kernel, __lekaloScanner: scanner} = await loadAdapter();
  const profile = kernel.validateResolvedProjectProfile({id: "standalone", target: "node-typescript", mode: "observed",
    readRoots, exclusions: [], provenance: {origin: "declared", revision: "fixture", disposition: "public-fixture"}});
  const index = scanner.runScan({profile, readView: kernel.createReadView(root, profile.readRoots, profile),
    permittedProjectRoot: root, frameworks: ["hono"]});
  assert.deepEqual(index.diagnostics.filter(row => row.severity === "error").map(row => [row.path, row.code]),
    [["core/app.ts", "2322"]]);
  assert.equal(index.frameworks.hono.provider.counts.apps, 2);
  assert.equal(index.frameworks.hono.provider.counts.routes, 2);
  assert.ok(index.frameworks.hono.records.some(row => row.path === "/mount/core"));
  assert.ok(index.frameworks.hono.records.some(row => row.path === "/web"));
  assert.deepEqual(index.symbols.filter(row => row.qualifiedName === "value").map(row => row.module).sort(),
    ["core/app.ts", "web/app.ts"]);
});

test("lint preserves mixed-case sources in negotiated evidence and keeps lowercase evidence compatible", async t => {
  const root = mkdtempSync(join(tmpdir(), "lekalo-lint-case-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(join(root, "src"));
  const kernel = (await loadAdapter()).__lekaloKernel;
  const revision = {state: "unknown"}, digest = {state: "known", value: "sha256:" + "0".repeat(64)};
  function request(path, version) {
    return kernel.validateRequestObject({protocol:"lekalo.target/v1", protocol_version: version, request_id:"req-" + "0".repeat(64),
      operation:"lint", target:"node-typescript", project_root:".", lint_request:{scope:["example"], files:[path], bindings:[],
        pins:{revision, ir:digest, model:digest, capabilities:revision, observed:revision, profile:revision}}});
  }
  for (const [path, protocol, evidenceVersion] of [
    ["src/Service.ts", "1.3.1", "1.3.2"], ["src/service.ts", "1.3.1", "0.6.4"], ["src/service.ts", "1.1.0", "0.6.4"],
  ]) {
    writeFileSync(join(root, path), "export const service = 1;");
    const {response} = kernel.createKernel().dispatch(request(path, protocol), {permittedProjectRoot: root});
    const evidence = response.result.lint_evidence;
    assert.equal(evidence.schemaVersion, "lekalo/ai-lint-evidence/v" + evidenceVersion);
    assert.equal(evidence.identity, "dev.lekalo.ai-lint-evidence@" + evidenceVersion);
    assert.deepEqual(evidence.sources.map(source => source.path), [path]);
    rmSync(join(root, path));
  }
  assert.throws(() => request("src/Service.ts", "1.1.0"), /lint-request-order-path/);
});

test("issue #32: subtree exceeding 256 native declarations emits scan-inventory-bound with file location and found/limit", async t => {
  const root = mkdtempSync(join(tmpdir(), "lekalo-inventory-bound-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(join(root, "src"));
  const mkIface = (n) => [
    "// header comment",
    "",
    "export interface BigIface {",
    ...Array.from({length: n}, (_, i) => `  p${i}: number;`),
    "}",
  ].join("\n");
  const {__lekaloKernel: kernel, __lekaloScanner: scanner} = await loadAdapter();
  const profile = kernel.validateResolvedProjectProfile({
    id: "standalone",
    target: "node-typescript",
    mode: "observed",
    readRoots: [{kind: "tree", path: "src"}],
    exclusions: [],
    provenance: {origin: "declared", revision: "fixture", disposition: "public-fixture"},
  });
  const req = kernel.validateRequestObject({
    protocol: "lekalo.target/v1",
    protocol_version: "1.3.1",
    request_id: "req-" + "1".repeat(64),
    operation: "scan",
    target: "node-typescript",
    profile: "standalone",
    project_root: ".",
  });

  // N = 255 -> 256 nodes (root + 255 properties): within bound, succeeds.
  writeFileSync(join(root, "src/big.ts"), mkIface(255));
  const okOutcome = scanner.scanOperation({
    operation: "scan",
    request: req,
    profile,
    readView: Object.assign(kernel.createReadView(root, profile.readRoots, profile), {permittedProjectRoot: root}),
    limits: {},
  });
  assert.equal(okOutcome.state, "complete");
  assert.equal(okOutcome.data.entries.length, 1);

  // N = 256 -> 257 nodes (root + 256 properties): refuses with native-inventory-bound + location + bound.
  writeFileSync(join(root, "src/big.ts"), mkIface(256));
  const overOutcome = scanner.scanOperation({
    operation: "scan",
    request: req,
    profile,
    readView: Object.assign(kernel.createReadView(root, profile.readRoots, profile), {permittedProjectRoot: root}),
    limits: {},
  });
  assert.equal(overOutcome.state, "partial");
  assert.equal(overOutcome.diagnostics[0].reason, "native-inventory-bound");
  assert.equal(overOutcome.diagnostics[0].path, "src/big.ts");
  assert.equal(overOutcome.diagnostics[0].line, 3);
  assert.deepEqual(overOutcome.diagnostics[1].bound, {kind: "bound", found: 257, limit: 256});

  // Wire projection carries outcome-partial-native-inventory-bound + hashed path:line + bound:257:256.
  const {response} = kernel.createKernel({
    resolvedProjectProfile: profile,
    extensionRegistry: [{
      id: "typescript-symbol-scanner",
      version: "0.3.1",
      operations: ["scan"],
      namedCapabilities: {"scan.symbols": "full"},
      acceptedIrVersions: ["0.2.16", "0.8.0", "1.3.6"],
      invoke: (context) => scanner.scanOperation(context),
    }],
  }).dispatch(req, {permittedProjectRoot: root});
  assert.equal(response.status, "error");
  assert.equal(response.error.code, "outcome-partial-native-inventory-bound");
  assert.equal(response.error.partial, true);
  assert.ok(Array.isArray(response.error.detail));
  assert.ok(response.error.detail.includes("bound:257:256"), String(response.error.detail));
  assert.ok(response.error.detail.some(row => row.startsWith("native-inventory-bound:") && row.endsWith(":3")), String(response.error.detail));

  // If the real host CLI binary is present, verify end-to-end LEK-TGT-009 code is scan-inventory-bound.
  const bin = process.env.LEKALO_OBSERVED_TEST_BIN;
  if (bin) {
    const cli = (args, expected = 0) => {
      const run = spawnSync(bin, ["--json", ...args], {cwd: root, encoding: "utf8", env: {...process.env, LEKALO_PROJECT: undefined}});
      assert.equal(run.status, expected, run.stderr || run.stdout);
      return JSON.parse(run.stdout || run.stderr);
    };
    cli(["init", "--adopt", "--project-id", "probe", "--project", "."]);
    cli(["module", "new", "probe", "--project", "."]);
    const launch = {id: "standalone", mode: "observed", target: "node-typescript", readRoots: [{kind: "tree", path: "src"}], exclusions: [], provenance: profile.provenance};
    const res = cli(["scan", "--target", "node-typescript", "--profile", "standalone", "--project", ".",
      process.execPath, fileURLToPath(new URL("../adapter.mjs", import.meta.url)),
      "--lekalo-project-profile-json", JSON.stringify(launch)], 1);
    assert.equal(res.diagnostics[0].code, "LEK-TGT-009");
    assert.equal(res.diagnostics[0].data.code, "scan-inventory-bound");
    if (res.diagnostics[0].source) {
      assert.equal(res.diagnostics[0].source.path, "src/big.ts");
      const limitCause = res.diagnostics[0].causes.find(c => c.id === "observed.scan-limit");
      assert.deepEqual(limitCause?.data, {found: 257, limit: 256});
    }
  }
});
