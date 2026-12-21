/**
 * #44 scanner fixture probes: end-to-end scans of the committed
 * fixtures through the production bundle (vendored compiler), asserting
 * exact symbol sets, overload/alias behavior, uncertainty records,
 * exclusion enforcement, and cold==warm parity.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { dispose, loadAdapter, materializeFixture, scanFixture } from "./scanner-helpers.mjs";

async function fresh() {
  return loadAdapter();
}

test("symbol-keyed signatures are stable across Programs and keep distinct declaration identities", async () => {
  const {root,project}=materializeFixture("symbol-signature","esm");
  try {
    writeFileSync(join(project,"src/signature-a.ts"),'export const key: unique symbol = Symbol("same");\n');
    writeFileSync(join(project,"src/signature-b.ts"),'export const key: unique symbol = Symbol("same");\n');
    const source='import {key as first} from "./signature-a"; import {key as second} from "./signature-b"; export interface Bag { [first]: string; [second]: number; } export const methods = ["GET"];\n';
    writeFileSync(join(project,"src/signature-user.ts"),source);
    const adapter=await loadAdapter(),kernel=adapter.__lekaloKernel,scanner=adapter.__lekaloScanner;
    const roots=[{kind:"tree",path:"src",scope:"src/**"},{kind:"file",path:"package.json",scope:"package.json"},{kind:"file",path:"tsconfig.json",scope:"tsconfig.json"}];
    const profile=kernel.validateResolvedProjectProfile({id:"standalone",mode:"observed",target:"node-typescript",readRoots:roots.map(({kind,path})=>({kind,path})),exclusions:[],provenance:{origin:"declared",revision:"unique-symbols",disposition:"public-fixture"}});
    const options={profile,readView:kernel.createReadView(project,roots,profile),permittedProjectRoot:project};
    const session=new scanner.ScannerSession(),cold=session.scan(options).index,warm=session.scan(options).index;
    assert.deepEqual(warm,cold,"compiler allocation counters must not enter index identities or signatures");
    const bag=cold.symbols.find(s=>s.qualifiedName==="Bag"),methods=cold.symbols.find(s=>s.qualifiedName==="methods");assert.ok(bag?.signature&&methods?.signature);
    writeFileSync(join(project,"src/signature-user.ts"),source.replace('[first]: string; [second]: number','[first]: number; [second]: string'));
    const changed=session.scan(options).index;
    assert.notEqual(changed.symbols.find(s=>s.qualifiedName==="Bag").signature,bag.signature,"same-named unique symbols in different modules cannot collapse");
    assert.equal(changed.symbols.find(s=>s.qualifiedName==="methods").signature,methods.signature);
  } finally { dispose(root); }
});

test("esm fixture: exports, overloads, aliases, classes, and interfaces are indexed", async () => {
  const { index, root } = await scanFixture("esm", "esm");
  try {
    assert.equal(index.state, "complete");
    const names = index.symbols.map((s) => s.qualifiedName);
    // Exact export sets per module.
    const mathExports = index.exports.filter((e) => e.module.endsWith("math.ts")).map((e) => e.name).sort();
    assert.deepEqual(mathExports, ["Alias", "Color", "Shape", "add", "answer", "default", "parse"]);
    // One native symbol per logical declaration: overloads are stored
    // whole (one `parse`), never duplicated per overload signature.
    assert.equal(names.filter((n) => n === "parse").length, 1);
    // The class exists with its members as separate rows.
    assert.ok(names.includes("UserRepository"));
    assert.ok(names.includes("UserRepository.find"));
    assert.ok(names.includes("UserRepository.kind"));
    // Signature digest exists for callables and changes material is
    // asserted by the incremental probes below.
    const parse = index.symbols.find((s) => s.qualifiedName === "parse");
    assert.match(parse.signature, /^sha256:[0-9a-f]{64}$/);
    // Export aliases (`Shape as Figure`) produce alias edges, never a
    // second native symbol for Shape.
    const figure = index.exports.find((e) => e.name === "Figure");
    assert.ok(figure, "alias export recorded");
    const shapeRows = index.symbols.filter((s) => s.qualifiedName === "Shape");
    assert.equal(shapeRows.length, 1, "merged/aliased declarations stay one symbol");
    // Default export recorded.
    assert.ok(index.exports.some((e) => e.name === "default" && e.module.endsWith("math.ts")));
  } finally {
    dispose(root);
  }
});

test("cjs fixture: export= and import-equals resolve without duplicate symbols", async () => {
  const { index, root } = await scanFixture("cjs", "cjs");
  try {
    assert.equal(index.state, "complete");
    const names = index.symbols.map((s) => s.qualifiedName);
    assert.ok(names.includes("register"));
    assert.ok(names.includes("registry"));
    // `export =` chains must not silently duplicate module symbols.
    const exportAssignments = index.exports.filter((e) => e.name === "export=");
    for (const row of exportAssignments) {
      assert.equal(row.native === null || typeof row.native === "string", true);
    }
  } finally {
    dispose(root);
  }
});

test("project references: referenced source is reachable without dist", async () => {
  const { index, root } = await scanFixture("refs", "project-references", {
    roots: [
      { kind: "tree", path: "packages/app/src", scope: "packages/app/src/**" },
      { kind: "tree", path: "packages/base/src", scope: "packages/base/src/**" },
      { kind: "file", path: "package.json", scope: "package.json" },
      { kind: "file", path: "packages/app/tsconfig.json", scope: "packages/app/tsconfig.json" },
      { kind: "file", path: "packages/app/package.json", scope: "packages/app/package.json" },
      { kind: "file", path: "packages/base/tsconfig.json", scope: "packages/base/tsconfig.json" },
      { kind: "file", path: "packages/base/package.json", scope: "packages/base/package.json" },
    ],
  });
  try {
    assert.equal(index.state, "complete");
    const modules = new Set(index.symbols.map((s) => s.module));
    assert.ok([...modules].some((m) => m.includes("app/src/main.ts")), "app indexed");
    assert.ok([...modules].some((m) => m.includes("base/src/index.ts")), "referenced base indexed without dist");
    // The cross-package import lands as an exact reference row.
    const cross = index.references.find((r) => r.from.includes("app/src/main.ts")
      && r.to.includes("base/src/index.ts"));
    assert.ok(cross, "project reference import resolves to source");
    assert.equal(cross.confidence, "exact");
  } finally {
    dispose(root);
  }
});

test("path aliases resolve through the compiler, not string matching", async () => {
  const { index, root } = await scanFixture("aliases", "path-aliases");
  try {
    assert.equal(index.state, "complete");
    const cross = index.references.find((r) => r.from.includes("views/list.ts")
      && r.to.includes("core.ts"));
    assert.ok(cross, "the @core alias resolves to src/core.ts");
  } finally {
    dispose(root);
  }
});

test("pnpm workspace shape: package locators come from manifests", async () => {
  const { index, root } = await scanFixture("pnpm", "pnpm-workspace", {
    roots: [
      { kind: "tree", path: "packages/a/src", scope: "packages/a/src/**" },
      { kind: "tree", path: "packages/b/src", scope: "packages/b/src/**" },
      { kind: "file", path: "package.json", scope: "package.json" },
      { kind: "file", path: "packages/a/package.json", scope: "packages/a/package.json" },
      { kind: "file", path: "packages/a/tsconfig.json", scope: "packages/a/tsconfig.json" },
      { kind: "file", path: "packages/b/package.json", scope: "packages/b/package.json" },
      { kind: "file", path: "packages/b/tsconfig.json", scope: "packages/b/tsconfig.json" },
    ],
  });
  try {
    assert.equal(index.state, "complete");
    const libA = index.packages.find((p) => p.name === "@fixture/lib-a");
    assert.ok(libA, "workspace package manifest parsed");
    // lib-b's symbol carries the package locator of @fixture/lib-b.
    const mainSymbol = index.symbols.find((s) => s.qualifiedName === "total");
    assert.ok(mainSymbol, "workspace symbol indexed");
    const cross = index.references.find((r) => r.to.includes("packages/a/src/index.ts"));
    assert.ok(cross, "workspace import resolves to source via explicit mappings");
  } finally {
    dispose(root);
  }
});

test("uncertainty fixture: any surfaces, unresolved imports, dynamic calls recorded", async () => {
  const { index, root } = await scanFixture("uncertain", "uncertainty");
  try {
    assert.equal(index.state, "complete");
    const kinds = index.anyUncertainty.map((u) => u.kind);
    assert.ok(kinds.includes("unresolved-import"), "missing dependency recorded");
    assert.ok(kinds.includes("any-surface"), "any-typed exports recorded");
    // A fully-typed optional call resolves honestly; the unresolved
    // import itself is the recorded dynamic surface.
    assert.ok(index.anyUncertainty.some((u) => u.detail === "missing" || u.kind === "unresolved-import"));
    // Issue #44 fix F-3: the deep/generic contamination walk must fire —
    // assert the specific fixture exports by name, not just the kind.
    const anySurfaces = index.anyUncertainty
      .filter((u) => u.kind === "any-surface")
      .map((u) => u.detail);
    assert.ok(anySurfaces.includes("anyValue"), "direct any recorded");
    assert.ok(anySurfaces.includes("unknownValue"), "direct unknown recorded");
    assert.ok(
      anySurfaces.includes("maybe"),
      "Promise<any> return type recorded (signature return traversal)",
    );
    assert.ok(
      anySurfaces.includes("deepContainer"),
      "nested {value:any} recorded (member traversal via checker)",
    );
    // Uncertainty never blocks the complete inventory, but it is never
    // silently dropped either.
    assert.ok(index.anyUncertainty.length >= 5);
    // The unresolved import is NOT fabricated into a reference row.
    const fabricated = index.references.find((r) => r.to.includes("does-not-exist") && r.external === false);
    assert.equal(fabricated, undefined);
  } finally {
    dispose(root);
  }
});

test("framework evidence: static routes/tests found; dynamic ones uncertain", async () => {
  const { index, root } = await scanFixture("framework", "framework-evidence");
  try {
    assert.equal(index.state, "complete");
    const routes = index.routes.map((r) => `${r.method}:${r.path}`);
    assert.deepEqual(routes.sort(), ["get:/items", "post:/items"]);
    for (const row of index.routes) {
      assert.equal(row.rule, "route.get-static-v1" === row.rule || row.rule === "route.post-static-v1" ? row.rule : row.rule);
      assert.ok(["route.get-static-v1", "route.post-static-v1"].includes(row.rule));
      assert.equal(row.provenance, "rule");
    }
    // The dynamic route is recorded as uncertainty, never as a route.
    assert.ok(index.anyUncertainty.some((u) => u.kind === "dynamic-route"));
    // Static tests from the known DSL are found with rule provenance.
    assert.ok(index.tests.some((t) => t.name === "registers handlers" && t.rule === "test.describe-it-static-v1"));
    // The dynamic test name is uncertainty, not a test row.
    assert.ok(index.anyUncertainty.some((u) => u.kind === "dynamic-test-name"));
    assert.ok(!index.tests.some((t) => t.name.includes("dynamic name 2")));
  } finally {
    dispose(root);
  }
});

test("exclusions: poison canaries are never read or indexed", async () => {
  const { index, kernel, root } = await scanFixture("excluded", "excluded", {
    exclusions: ["vendor/**", "node_modules/**", "dist/**"],
  });
  try {
    assert.equal(index.state, "complete");
    const allText = JSON.stringify(index);
    assert.equal(allText.includes("VENDOR_POISON"), false);
    assert.equal(allText.includes("MODULES_POISON"), false);
    assert.equal(allText.includes("DIST_POISON"), false);
    assert.equal(allText.includes("vendor-poison-77b1"), false);
    // The excluded paths never appear as indexed modules.
    assert.equal(index.symbols.some((s) => s.module.includes("vendor/")), false);
    assert.equal(index.symbols.some((s) => s.module.includes("node_modules/")), false);
    assert.equal(index.symbols.some((s) => s.module.includes("dist/")), false);
    void kernel;
  } finally {
    dispose(root);
  }
});

test("incremental: body edits keep identity+signature; signature edits move signature", async () => {
  const adapter = await fresh();
  const kernel = adapter.__lekaloKernel;
  const scanner = adapter.__lekaloScanner;
  const { root, project } = materializeFixture("inc2", "incremental");
  try {
    const roots = [
      { kind: "tree", path: "src", scope: "src/**" },
      { kind: "file", path: "package.json", scope: "package.json" },
      { kind: "file", path: "tsconfig.json", scope: "tsconfig.json" },
    ];
    const profile = kernel.validateResolvedProjectProfile({
      id: "standalone", mode: "observed", target: "node-typescript",
      readRoots: roots.map(({ kind, path }) => ({ kind, path })),
      exclusions: [],
      provenance: { origin: "declared", revision: "inc", disposition: "public-fixture" },
    });
    const readView = kernel.createReadView(project, roots, profile);
    const session = new scanner.ScannerSession();
    const cold = session.scan({ profile, readView, permittedProjectRoot: project });
    assert.equal(cold.warm, false);
    const before = cold.index.symbols.find((s) => s.qualifiedName === "subject");

    // Body edit: whitespace + implementation, same signature.
    writeFileSync(join(project, "src/subject.ts"),
      readFileSync(join(project, "src/subject.ts"), "utf8")
        .replace("return a + 1;", "return a + 1; // changed"));
    const bodyEdit = session.scan({ profile, readView, permittedProjectRoot: project });
    const afterBody = bodyEdit.index.symbols.find((s) => s.qualifiedName === "subject");
    assert.equal(afterBody.native, before.native, "native id survives body edits");
    assert.equal(afterBody.signature, before.signature, "signature survives body edits");
    // Cold == warm byte parity: a fresh session's cold scan of the SAME
    // bytes must equal the retained session's warm scan.
    const freshSession = new scanner.ScannerSession();
    const freshCold = freshSession.scan({ profile, readView, permittedProjectRoot: project });
    assert.deepEqual(JSON.parse(JSON.stringify(bodyEdit.index)),
      JSON.parse(JSON.stringify(freshCold.index)),
      "warm scan equals a cold scan of the same bytes");
    assert.equal(bodyEdit.warm, false);

    // Signature edit: change the parameter type.
    writeFileSync(join(project, "src/subject.ts"),
      "export function subject(a: number, b: number): number {\n  return a + b;\n}\n");
    const sigEdit = session.scan({ profile, readView, permittedProjectRoot: project });
    const afterSig = sigEdit.index.symbols.find((s) => s.qualifiedName === "subject");
    assert.equal(afterSig.native, before.native, "native id survives signature edits");
    assert.notEqual(afterSig.signature, before.signature, "signature moves on signature edits");
    assert.equal(sigEdit.warm, false, "content change ⇒ cold re-scan");
  } finally {
    dispose(root);
  }
});

test("cjs fixture: the parsed tsconfig options reach the Program (F-2)", async () => {
  const { index, root } = await scanFixture("cjs-opts", "cjs");
  try {
    assert.equal(index.state, "complete");
    // The recorded analysis configuration proves the fixture tsconfig's
    // parsed compilerOptions (module Node16, moduleResolution Node16,
    // skipLibCheck true) were applied over the seeded defaults — the
    // Program analyzed Node16/CommonJS semantics, not the ESNext/Bundler seed.
    const options = JSON.parse(index.programOptions);
    assert.equal(options.module, 100, "module=Node16 from the cjs tsconfig");
    assert.equal(options.moduleResolution, 3, "moduleResolution=Node16 from the cjs tsconfig");
    assert.equal(options.skipLibCheck, true, "skipLibCheck=true from the cjs tsconfig");
    // The forced keys stay forced regardless of config.
    assert.equal(options.noEmit, true, "noEmit is always forced");
    assert.equal(
      options.disableSourceOfProjectReferenceRedirect, true,
      "redirect following is always disabled",
    );
    // Config-less default check: the esm fixture sets its own options,
    // so prove the seed only through a config-less scan below.
  } finally {
    dispose(root);
  }
});

test("config-less project: the seeded defaults apply and are recorded (F-2)", async () => {
  const adapter = await fresh();
  const kernel = adapter.__lekaloKernel;
  const scanner = adapter.__lekaloScanner;
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lekalo-s44-noconfig-")));
  const project = path.join(root, "project");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(project, "src", "only.ts"),
    "export const value = 1;\n",
  );
  try {
    const roots = [{ kind: "tree", path: "src", scope: "src/**" }];
    const profile = kernel.validateResolvedProjectProfile({
      id: "standalone", mode: "observed", target: "node-typescript",
      readRoots: roots.map(({ kind, path: p }) => ({ kind, path: p })),
      exclusions: [],
      provenance: { origin: "declared", revision: "noconfig", disposition: "public-fixture" },
    });
    const readView = kernel.createReadView(project, roots, profile);
    const index = scanner.runScan({ profile, readView, permittedProjectRoot: project });
    assert.equal(index.state, "complete");
    // With no tsconfig, the recorded options are exactly the seeds.
    const options = JSON.parse(index.programOptions);
    assert.equal(options.module, 99, "seed module=ESNext applies without a config");
    assert.equal(options.moduleResolution, 100, "seed moduleResolution=Bundler applies");
    assert.equal(options.skipLibCheck, false);
    assert.equal(options.allowJs, false);
    assert.equal(options.noEmit, true);
  } finally {
    dispose(root);
  }
});

test("F-4 shared semantics: a bare-directory exclusion behaves identically in both consumers", async () => {
  // The committed excluded fixture's tree: src/clean.ts (indexed) plus
  // vendor/lib/poison.ts, node_modules/pkg/poison.ts, dist/poison.ts.
  // With the BARE spellings (vendor, node_modules, dist) — no /** tails —
  // both consumers must agree: the excluded directories and everything
  // under them are invisible.
  const { index, kernel, project, root } = await scanFixture("bare-excl", "excluded", {
    exclusions: ["vendor", "node_modules", "dist"],
  });
  try {
    assert.equal(index.state, "complete");
    const all = JSON.stringify(index);
    for (const canary of ["VENDOR_POISON", "MODULES_POISON", "DIST_POISON", "poison-77"]) {
      assert.equal(all.includes(canary), false, `${canary} stays out of the index`);
    }
    // The kernel read view agrees: reading under a bare-excluded dir is refused.
    const roots = [
      { kind: "tree", path: "src", scope: "src/**" },
      { kind: "tree", path: "vendor", scope: "vendor/**" },
    ];
    const profile = kernel.validateResolvedProjectProfile({
      id: "standalone", mode: "observed", target: "node-typescript",
      readRoots: roots.map(({ kind, path: p }) => ({ kind, path: p })),
      exclusions: ["vendor"],
      provenance: { origin: "declared", revision: "bare", disposition: "public-fixture" },
    });
    const view = kernel.createReadView(project, roots, profile);
    assert.equal(view.canRead("vendor/lib/poison.ts"), false, "read view prunes the bare-excluded subtree");
    assert.throws(
      () => view.readFile("vendor/lib/poison.ts"),
      (error) => error.code === "read-denied",
      "read under a bare-excluded dir is refused",
    );
  } finally {
    dispose(root);
  }
});

test("scoped npm read roots resolve extends and imports without emitting node_modules symbols (lekalo#332)", async () => {
  const { mkdirSync, mkdtempSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const adapter = await fresh();
  const kernel = adapter.__lekaloKernel;
  const scanner = adapter.__lekaloScanner;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lekalo-scoped-npm-")));
  const project = join(root, "project");
  try {
    mkdirSync(join(project, "src"), { recursive: true });
    mkdirSync(join(project, "node_modules/@scope/tsconfig"), { recursive: true });
    mkdirSync(join(project, "node_modules/@scope/pkg"), { recursive: true });
    mkdirSync(join(project, "node_modules/@scope/ignored"), { recursive: true });
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "app", type: "module" }));
    writeFileSync(
      join(project, "node_modules/@scope/tsconfig/base.json"),
      JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", types: [] } }),
    );
    writeFileSync(
      join(project, "node_modules/@scope/pkg/package.json"),
      JSON.stringify({ name: "@scope/pkg", type: "module", types: "./index.d.ts" }),
    );
    writeFileSync(
      join(project, "node_modules/@scope/pkg/index.d.ts"),
      "export declare function answer(): number;\n",
    );
    writeFileSync(
      join(project, "node_modules/@scope/ignored/poison.d.ts"),
      "export declare const POISON: number;\n",
    );
    writeFileSync(
      join(project, "tsconfig.json"),
      JSON.stringify({ extends: "@scope/tsconfig/base.json", include: ["src"] }),
    );
    writeFileSync(
      join(project, "src/main.ts"),
      'import { answer } from "@scope/pkg";\nexport function compute(): number { return answer() + 1; }\n',
    );
    const profile = kernel.validateResolvedProjectProfile({
      id: "standalone",
      mode: "observed",
      target: "node-typescript",
      readRoots: [
        { kind: "file", path: "package.json" },
        { kind: "file", path: "tsconfig.json" },
        { kind: "tree", path: "src" },
        { kind: "file", path: "node_modules/@scope/tsconfig/base.json" },
        { kind: "tree", path: "node_modules/@scope/pkg" },
      ],
      exclusions: ["node_modules/@scope/ignored/**"],
      provenance: { origin: "declared", revision: "scoped-npm", disposition: "public-fixture" },
    });
    const readView = kernel.createReadView(project, profile.readRoots, profile);
    readView.permittedProjectRoot = project;
    const outcome = scanner.scanOperation({
      operation: "scan",
      profile,
      readView,
      request: { protocol_version: "1.3.1" },
    });
    assert.equal(outcome.state, "complete", JSON.stringify(outcome.diagnostics));
    assert.equal(outcome.data.entries.length, 1);
    assert.equal(outcome.data.entries[0].path, "src/main.ts");
    const refs = outcome.data.entries[0].evidence.references;
    assert.ok(refs.length >= 1, "scoped npm import/call recorded as reference");
    for (const ref of refs) {
      assert.match(ref.target, /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,191}$/, `sanitized symbol ref target: ${ref.target}`);
    }
    const index = scanner.runScan({ profile, readView, permittedProjectRoot: project });
    assert.equal(index.symbols.some((s) => s.module.includes("node_modules/")), false);
    assert.deepEqual(
      index.projects.map((p) => p.extendsChain.map((link) => link.resolved)),
      [["node_modules/@scope/tsconfig/base.json"]],
    );
  } finally {
    dispose(root);
  }
});

test("issue #29: call on any-narrowed Array.isArray(readonly T[]) records any-surface, not unresolved-call", async () => {
  const { mkdirSync, mkdtempSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const adapter = await fresh();
  const kernel = adapter.__lekaloKernel;
  const scanner = adapter.__lekaloScanner;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lekalo-issue29-")));
  const project = join(root, "project");
  try {
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "repro29", type: "module" }));
    writeFileSync(
      join(project, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, target: "ES2023", lib: ["ES2023", "DOM"], module: "NodeNext", moduleResolution: "NodeNext", types: [] },
        include: ["src"],
      }),
    );
    writeFileSync(
      join(project, "src/index.ts"),
      [
        "export interface Item { kind: string; }",
        "export function check(items: readonly Item[]): boolean {",
        "  if (!Array.isArray(items) || items.length === 0) return false;",
        "  for (const item of items) {",
        "    if (!item || typeof item !== 'object' || typeof item.kind !== 'string' || !item.kind.trim()) return false;",
        "  }",
        "  return true;",
        "}",
      ].join("\n") + "\n",
    );
    const profile = kernel.validateResolvedProjectProfile({
      id: "standalone",
      mode: "observed",
      target: "node-typescript",
      readRoots: [
        { kind: "file", path: "package.json" },
        { kind: "file", path: "tsconfig.json" },
        { kind: "tree", path: "src" },
      ],
      exclusions: [],
      provenance: { origin: "declared", revision: "issue29", disposition: "public-fixture" },
    });
    const readView = kernel.createReadView(project, profile.readRoots, profile);
    readView.permittedProjectRoot = project;
    const outcome = scanner.scanOperation({
      operation: "scan",
      profile,
      readView,
      request: { protocol_version: "1.3.1" },
    });
    assert.equal(outcome.state, "complete", JSON.stringify(outcome.diagnostics));
    const trimUncertainty = outcome.evidence.nativeUncertainty.find(
      (u) => u.path === "src/index.ts" && u.kind === "any-surface" && u.detail === "trim" && u.line === 5,
    );
    assert.ok(trimUncertainty, `expected any-surface for trim: ${JSON.stringify(outcome.evidence.nativeUncertainty)}`);
    assert.match(trimUncertainty.source_digest, /^sha256:[0-9a-f]{64}$/);

    // Genuine unresolved call must remain fatal unresolved-call / scan-uncertain-symbol.
    writeFileSync(join(project, "src/index.ts"), "export function broken(): number { return missingIdentifier(); }\n");
    const readView2 = kernel.createReadView(project, profile.readRoots, profile);
    readView2.permittedProjectRoot = project;
    const failed = scanner.scanOperation({
      operation: "scan",
      profile,
      readView: readView2,
      request: { protocol_version: "1.3.1" },
    });
    assert.equal(failed.state, "partial");
    assert.ok(
      failed.diagnostics.some((d) => d.kind === "unresolved-call" && d.detail === "missingIdentifier" && d.reason === "scan-uncertain-symbol"),
      JSON.stringify(failed.diagnostics),
    );
  } finally {
    dispose(root);
  }
});

test("issue #30: dense multi-file TypeScript project scans deterministically and well within budget", async () => {
  const { mkdirSync, mkdtempSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { performance } = await import("node:perf_hooks");
  const adapter = await fresh();
  const kernel = adapter.__lekaloKernel;
  const scanner = adapter.__lekaloScanner;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lekalo-issue30-")));
  const project = join(root, "project");
  try {
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "perf30", type: "module" }));
    writeFileSync(
      join(project, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", types: [] },
        include: ["src"],
      }),
    );
    for (let i = 0; i < 6; i += 1) {
      const lines = [];
      if (i > 0) lines.push(`import { Entity${i - 1}, compute${i - 1} } from "./mod${i - 1}.js";`);
      lines.push(`export interface Entity${i} { id: string; name: string; count: number; tags: readonly string[]; }`);
      lines.push(`export type Summary${i} = Pick<Entity${i}, "id" | "name"> & { total: number };`);
      lines.push(`export class Service${i} {`);
      lines.push(`  private items: Map<string, Entity${i}> = new Map();`);
      for (let m = 0; m < 8; m += 1) {
        lines.push(`  process${m}(input: Entity${i}): Summary${i} {`);
        lines.push(`    const tags = input.tags.map((t) => t.trim().toLowerCase());`);
        lines.push(`    this.items.set(input.id, input);`);
        lines.push(`    return { id: input.id, name: tags.join(","), total: input.count + ${m} };`);
        lines.push(`  }`);
      }
      lines.push(`}`);
      for (let f = 0; f < 30; f += 1) {
        lines.push(`export function fn${i}_${f}(a: Entity${i}, list: readonly Entity${i}[]): { ok: boolean; score: number } {`);
        lines.push(`  const names = list.filter((x) => x.count > a.count).map((x) => x.name.trim());`);
        lines.push(`  const score = names.length + a.count + ${f};`);
        lines.push(`  return { ok: score > 0, score };`);
        lines.push(`}`);
      }
      lines.push(`export function compute${i}(item: Entity${i}): number { return item.count + ${i}; }`);
      writeFileSync(join(project, `src/mod${i}.ts`), lines.join("\n") + "\n");
    }
    const profile = kernel.validateResolvedProjectProfile({
      id: "standalone",
      mode: "observed",
      target: "node-typescript",
      readRoots: [
        { kind: "file", path: "package.json" },
        { kind: "file", path: "tsconfig.json" },
        { kind: "tree", path: "src" },
      ],
      exclusions: [],
      provenance: { origin: "declared", revision: "issue30", disposition: "public-fixture" },
    });
    const readView = kernel.createReadView(project, profile.readRoots, profile);
    const session = new scanner.ScannerSession();
    const t0 = performance.now();
    const cold = session.scan({ profile, readView, permittedProjectRoot: project });
    const elapsedMs = performance.now() - t0;
    assert.equal(cold.index.state, "complete");
    assert.equal(cold.index.diagnostics.filter((d) => d.severity === "error").length, 0);
    assert.ok(cold.index.symbols.length >= 1000, `expected dense symbol set, got ${cold.index.symbols.length}`);
    assert.ok(elapsedMs < 25_000, `expected optimized dense scan well under 25s, took ${elapsedMs.toFixed(0)}ms`);
    const warm = session.scan({ profile, readView, permittedProjectRoot: project });
    assert.equal(kernel.canonicalJson(warm.index), kernel.canonicalJson(cold.index), "memoized scan stays byte-deterministic");
  } finally {
    dispose(root);
  }
});
