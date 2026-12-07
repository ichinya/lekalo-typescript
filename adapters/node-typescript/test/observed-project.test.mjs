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
    "app/shared-options.json": JSON.stringify({compilerOptions: {strict: true, target: "ES2022", types: []}}),
    "app/tsconfig.base.json": JSON.stringify({extends: "./shared-options.json", compilerOptions: {jsx: "react-jsx"}}),
    "app/core/package.json": JSON.stringify({name: "@public/core"}),
    "app/core/tsconfig.json": JSON.stringify({extends: "../tsconfig.base.json", include: ["src"]}),
    "app/core/src/clientPcs.ts": "export const clientPcs = 2;\n",
    "app/web/package.json": JSON.stringify({name: "@public/web", dependencies: {react: "^19"}, devDependencies: {vite: "^7"}}),
    "app/web/tsconfig.json": JSON.stringify({extends: "../tsconfig.base.json", include: ["src"], compilerOptions: {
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
    });
  }
  const readView = kernel.createReadView(root, profile.readRoots, profile);
  const bytes = Object.values(sources).reduce((sum, content) => sum + Buffer.byteLength(content), 0);
  const index = scanner.runScan({profile, readView, permittedProjectRoot: root, limits: {bytes, files: Object.keys(sources).length}});
  assert.deepEqual(index.diagnostics.filter(row => row.severity === "error"), []);
  assert.deepEqual(readView.counters(), {filesRead: Object.keys(sources).length, bytesRead: bytes});
  assert.deepEqual(index.projects.map(project => project.extendsChain.map(link => link.resolved)), [
    ["app/tsconfig.base.json", "app/shared-options.json"], ["app/tsconfig.base.json", "app/shared-options.json"],
  ]);
  assert.deepEqual(index.symbols.filter(row => row.module === "app/web/src/App.tsx").map(row => row.qualifiedName).sort(),
    ["App", "Props", "Props.label", "useLabel"]);
  assert.ok(index.symbols.some(row => row.module === "app/core/src/clientPcs.ts" && row.qualifiedName === "clientPcs"));
  const smaller = kernel.createReadView(root, profile.readRoots, profile);
  smaller.permittedProjectRoot = root;
  const refused = scanner.scanOperation({operation:"scan", profile, readView:smaller, limits:{bytes:bytes - 1}});
  assert.deepEqual(refused.diagnostics[0].bound, {found:bytes, limit:bytes - 1});
});
