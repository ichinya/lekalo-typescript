import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadAdapter } from "./scanner-helpers.mjs";
import { parseVueSfc, projectVueSfc, VUE_SFC_FRONTEND } from "../src/vue-sfc.mjs";

const sha256 = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

test("vue-sfc parser preserves exact line numbers across LF/CRLF, BOM, comments, and nested <template>", () => {
  const sfc = [
    "\uFEFF<!-- component comment -->",
    "<template>",
    "  <section>",
    '    <template v-if="ready">',
    "      <span>{{ label }}</span>",
    "    </template>",
    "  </section>",
    "</template>",
    "",
    '<script lang="ts">',
    "export interface CardProps {",
    "  label: string;",
    "}",
    "</script>",
    "",
    '<script setup lang="ts">',
    'import { formatMoney } from "../utils/money";',
    "const props = defineProps<CardProps>();",
    "function renderLabel(): string {",
    "  return formatMoney(props.label.length);",
    "}",
    "</script>",
    "",
    "<style scoped>",
    ".card { color: red; }",
    "</style>",
    "",
  ].join("\r\n");

  const parsed = parseVueSfc(sfc, "src/components/Card.vue");
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.blocks.length, 4);
  assert.equal(parsed.blocks[0].type, "template");
  assert.equal(parsed.blocks[0].line, 2);
  assert.equal(parsed.blocks[1].type, "script");
  assert.equal(parsed.blocks[1].line, 10);
  assert.equal(parsed.blocks[2].type, "script");
  assert.equal(parsed.blocks[2].line, 16);

  const proj = projectVueSfc(sfc, "src/components/Card.vue", null);
  assert.equal(proj.status, "ok");
  assert.equal(proj.hasTemplate, true);
  assert.equal(proj.templateAssessed, false);
  assert.equal(proj.hasScript, true);
  assert.equal(proj.hasScriptSetup, true);
  assert.equal(proj.virtualPath, "src/components/Card.vue.__lekalo_vue__.ts");
  assert.equal(proj.shimPath, "src/components/Card.d.vue.ts");
  assert.deepEqual(proj.uncertainty, [
    { path: "src/components/Card.vue", kind: "any-surface", detail: "vue-template-unassessed", line: 2 },
  ]);

  // Every line in the projected virtual script aligns 1-to-1 with the original `.vue`.
  const origLines = sfc.split("\r\n");
  const virtLines = proj.virtualText.split("\r\n");
  assert.equal(virtLines.length, origLines.length);
  assert.equal(virtLines[10], "export interface CardProps {");
  assert.equal(virtLines[16], 'import { formatMoney } from "../utils/money";');
  assert.equal(virtLines[18], "function renderLabel(): string {");
});

test("vue-sfc parser rejects malformed SFCs, external <script src>, unsupported lang, and custom blocks", () => {
  const cases = [
    ["unclosed script", '<script lang="ts">\nexport const x = 1;\n', "vue-sfc-malformed"],
    ["unclosed template", "<template>\n<div>hi</div>\n", "vue-sfc-malformed"],
    ["unclosed comment", "<!-- oops\n<script lang=\"ts\">export const a = 1;</script>\n", "vue-sfc-malformed"],
    ["stray top-level text", "hello\n<script lang=\"ts\">export const a = 1;</script>\n", "vue-sfc-malformed"],
    ["duplicate script setup", '<script setup lang="ts">const a = 1;</script>\n<script setup lang="ts">const b = 2;</script>\n', "vue-sfc-malformed"],
    ["external script src", '<script lang="ts" src="./external.ts"></script>\n', "vue-sfc-external-script"],
    ["unsupported lang coffee", '<script lang="coffee">\nx = 1\n</script>\n', "vue-sfc-unsupported-lang"],
    ["unsupported custom block", '<i18n>{"en":{}}</i18n>\n<script lang="ts">export const a = 1;</script>\n', "vue-sfc-unsupported-block"],
    ["unsupported template lang", '<template lang="pug">\ndiv hi\n</template>\n<script lang="ts">export const a = 1;</script>\n', "vue-sfc-unsupported-block"],
  ];
  for (const [label, source, expectedCode] of cases) {
    const proj = projectVueSfc(source, "src/Bad.vue", null);
    assert.equal(proj.status, "error", `${label}: must fail`);
    assert.equal(proj.virtualPath, null, `${label}: must not project virtual script`);
    assert(
      proj.errors.some((e) => e.code === expectedCode),
      `${label}: expected ${expectedCode}, got ${JSON.stringify(proj.errors)}`,
    );
  }
});

test("scanner indexes Vue SFC <script> and <script setup lang=ts>, maps locations and references, and invalidates on edits", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lekalo-vue-sfc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const files = {
    "package.json": JSON.stringify({
      name: "@vue-fixture/shop",
      private: true,
      scripts: {
        preinstall: 'node -e "process.exit(99)"',
        postinstall: 'node -e "process.exit(99)"',
        prepare: 'node -e "process.exit(99)"',
      },
    }, null, 2) + "\n",
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        types: [],
      },
      include: ["src"],
    }, null, 2) + "\n",
    "src/utils/money.ts": [
      "export type CurrencyCode = \"USD\" | \"EUR\";",
      "",
      "export function formatMoney(cents: number, currency: CurrencyCode): string {",
      "  return `${currency} ${(cents / 100).toFixed(2)}`;",
      "}",
      "",
    ].join("\n"),
    "src/components/OrderCard.vue": [
      "<template>",
      "  <article>",
      '    <template v-if="props.amountCents > 0">',
      "      <button @click=\"onSubmit\">{{ formattedTotal }}</button>",
      "    </template>",
      "  </article>",
      "</template>",
      "",
      '<script lang="ts">',
      'import type { CurrencyCode } from "../utils/money";',
      "",
      "export interface OrderCardProps {",
      "  amountCents: number;",
      "  currency: CurrencyCode;",
      "}",
      "",
      "export function summarizeOrder(amountCents: number, currency: CurrencyCode): string {",
      "  return `${currency}:${amountCents}`;",
      "}",
      "</script>",
      "",
      '<script setup lang="ts">',
      'import { formatMoney } from "../utils/money";',
      "",
      "const props = defineProps<OrderCardProps>();",
      'const emit = defineEmits<{ (event: "submit", summary: string): void }>();',
      "",
      "const formattedTotal: string = formatMoney(props.amountCents, props.currency);",
      "",
      "function onSubmit(): string {",
      "  const summary = summarizeOrder(props.amountCents, props.currency);",
      '  emit("submit", summary);',
      "  return summary;",
      "}",
      "</script>",
      "",
      "<style scoped>",
      "article { padding: 8px; }",
      "</style>",
      "",
    ].join("\n"),
    "src/components/PlainScript.vue": [
      "<template>",
      "  <span>{{ VERSION }}</span>",
      "</template>",
      "",
      "<script>",
      'export const VERSION = "1.0.0";',
      "export function badgeLabel(prefix: string): string {",
      "  return `${prefix}-${VERSION}`;",
      "}",
      "</script>",
      "",
    ].join("\n"),
    "src/components/TemplateOnly.vue": [
      "<template>",
      '  <div class="banner" @click="hiddenTemplateCall()">Static Banner</div>',
      "</template>",
      "",
    ].join("\n"),
    "src/components/ScriptOnly.vue": [
      '<script lang="ts">',
      "export function pureHelper(value: number): number {",
      "  return value * 2;",
      "}",
      "</script>",
      "",
    ].join("\n"),
    "src/main.ts": [
      'import OrderCard, { summarizeOrder, type OrderCardProps } from "./components/OrderCard.vue";',
      'import PlainScript, { badgeLabel } from "./components/PlainScript.vue";',
      'import TemplateOnly from "./components/TemplateOnly.vue";',
      'import { pureHelper } from "./components/ScriptOnly.vue";',
      "",
      "export function mountSummary(props: OrderCardProps): string {",
      "  void OrderCard;",
      "  void PlainScript;",
      "  void TemplateOnly;",
      "  const doubled = pureHelper(props.amountCents);",
      '  return `${badgeLabel("order")}:${summarizeOrder(doubled, props.currency)}`;',
      "}",
      "",
    ].join("\n"),
    "src/ignored/Excluded.vue": [
      '<script lang="ts">',
      "export const SHOULD_NEVER_BE_SCANNED = 1;",
      "</script>",
      "",
    ].join("\n"),
  };

  writeTree(root, files);
  const originalDigests = Object.fromEntries(
    Object.keys(files).map((rel) => [rel, sha256(readFileSync(join(root, rel)))]),
  );

  const { __lekaloKernel: kernel, __lekaloScanner: scanner } = await loadAdapter();
  const profile = kernel.validateResolvedProjectProfile({
    id: "standalone",
    target: "node-typescript",
    mode: "observed",
    readRoots: [
      { kind: "file", path: "package.json" },
      { kind: "file", path: "tsconfig.json" },
      { kind: "tree", path: "src" },
    ],
    exclusions: ["src/ignored/**"],
    provenance: { origin: "declared", revision: "vue-sfc-test", disposition: "public-fixture" },
  });

  const session = new scanner.ScannerSession();
  const runOnce = () => session.scan({
    profile,
    readView: kernel.createReadView(root, profile.readRoots, profile),
    permittedProjectRoot: root,
  });

  const cold = runOnce();
  const warm = runOnce();
  assert.equal(cold.index.state, "complete");
  assert.deepEqual(cold.index.diagnostics.filter((d) => d.severity === "error"), []);
  assert.equal(warm.warm, true);
  assert.equal(cold.key, warm.key);
  assert.deepEqual(cold.index, warm.index, "repeat Vue SFC scan must be deterministic");

  // Frontend/toolchain version is recorded on compiler metadata and input manifest.
  assert.deepEqual(cold.index.compiler.vueSfcFrontend, VUE_SFC_FRONTEND);
  const vueManifestRow = cold.index.inputManifest.files.find((f) => f.path === "src/components/OrderCard.vue");
  assert.ok(vueManifestRow);
  assert.equal(`sha256:${vueManifestRow.digest}`, originalDigests["src/components/OrderCard.vue"]);
  assert.equal(vueManifestRow.frontend, `${VUE_SFC_FRONTEND.id}@${VUE_SFC_FRONTEND.version}`);

  // No virtual `.__lekalo_vue__.ts` or `.d.vue.ts` paths leak into any output table.
  const serialized = JSON.stringify(cold.index);
  assert(!serialized.includes(".__lekalo_vue__"), "virtual script paths must never leak into index");
  assert(!serialized.includes(".d.vue.ts"), "virtual shim paths must never leak into index");
  assert(!serialized.includes("SHOULD_NEVER_BE_SCANNED"), "exclusions must prune .vue files and virtual inputs");

  // Exact original `.vue` lines for symbols from both `<script>` and `<script setup>`.
  const orderSymbols = new Map(
    cold.index.symbols
      .filter((s) => s.module === "src/components/OrderCard.vue")
      .map((s) => [s.qualifiedName, s]),
  );
  assert.equal(orderSymbols.get("OrderCardProps")?.line, 12);
  assert.equal(orderSymbols.get("summarizeOrder")?.line, 17);
  assert.equal(orderSymbols.get("props")?.line, 25);
  assert.equal(orderSymbols.get("formattedTotal")?.line, 28);
  assert.equal(orderSymbols.get("onSubmit")?.line, 30);

  const plainSymbols = new Map(
    cold.index.symbols
      .filter((s) => s.module === "src/components/PlainScript.vue")
      .map((s) => [s.qualifiedName, s]),
  );
  assert.equal(plainSymbols.get("VERSION")?.line, 6);
  assert.equal(plainSymbols.get("badgeLabel")?.line, 7);

  // Bidirectional imports & calls between `.vue` and `.ts` carry real source lines.
  assert(
    cold.index.references.some(
      (r) => r.from === "src/components/OrderCard.vue" && r.to === "src/utils/money.ts" && r.role === "reference" && r.line === 23,
    ),
    JSON.stringify(cold.index.references),
  );
  assert(
    cold.index.references.some(
      (r) => r.from === "src/components/OrderCard.vue" && r.to === "src/utils/money.ts" && r.role === "call" && r.line === 28,
    ),
    JSON.stringify(cold.index.references),
  );
  assert(
    cold.index.references.some(
      (r) => r.from === "src/main.ts" && r.to === "src/components/OrderCard.vue" && r.role === "reference" && r.line === 1,
    ),
    JSON.stringify(cold.index.references),
  );
  assert(
    cold.index.references.some(
      (r) => r.from === "src/main.ts" && r.to === "src/components/OrderCard.vue" && r.role === "call" && r.line === 11,
    ),
    JSON.stringify(cold.index.references),
  );

  // Every SFC with a `<template>` is explicitly flagged `vue-template-unassessed`; script-only SFC is not.
  const unassessedPaths = cold.index.anyUncertainty
    .filter((u) => u.kind === "any-surface" && u.detail === "vue-template-unassessed")
    .map((u) => u.path)
    .sort();
  assert.deepEqual(unassessedPaths, [
    "src/components/OrderCard.vue",
    "src/components/PlainScript.vue",
    "src/components/TemplateOnly.vue",
  ]);
  // Template-only SFC produces zero script symbols.
  assert.deepEqual(
    cold.index.symbols.filter((s) => s.module === "src/components/TemplateOnly.vue"),
    [],
  );

  // Editing `<script>` updates manifest key and symbol signature digest.
  const beforeSig = orderSymbols.get("summarizeOrder").signature;
  const orderPath = join(root, "src/components/OrderCard.vue");
  const orderOriginal = readFileSync(orderPath, "utf8");
  writeFileSync(
    orderPath,
    orderOriginal.replace(
      "export function summarizeOrder(amountCents: number, currency: CurrencyCode): string {",
      "export function summarizeOrder(amountCents: number, currency: CurrencyCode, precision?: number): string {",
    ),
  );
  const edited = runOnce();
  assert.equal(edited.warm, false);
  assert.notEqual(edited.key, cold.key);
  const afterSig = edited.index.symbols.find(
    (s) => s.module === "src/components/OrderCard.vue" && s.qualifiedName === "summarizeOrder",
  )?.signature;
  assert.notEqual(afterSig, beforeSig, "script signature change must invalidate signature digest");
  writeFileSync(orderPath, orderOriginal);

  // Malformed SFC and unsupported script lang never return complete/pass.
  for (const [label, broken] of [
    ["malformed", '<script lang="ts">\nexport const broken = 1;\n'],
    ["unsupported-lang", '<script lang="coffee">\nbroken = 1\n</script>\n'],
    ["external-src", '<script lang="ts" src="./utils/money.ts"></script>\n'],
  ]) {
    const badPath = join(root, "src/components/Broken.vue");
    writeFileSync(badPath, broken);
    try {
      const readView = kernel.createReadView(root, profile.readRoots, profile);
      readView.permittedProjectRoot = root;
      const outcome = scanner.scanOperation({
        operation: "scan",
        profile,
        readView,
        request: { protocol_version: "1.3.1" },
      });
      assert.equal(outcome.state, "partial", `${label} must never claim complete`);
      assert(
        outcome.diagnostics.some((d) => d.path === "src/components/Broken.vue"),
        `${label}: expected diagnostic pointing to Broken.vue, got ${JSON.stringify(outcome.diagnostics)}`,
      );
    } finally {
      rmSync(badPath, { force: true });
    }
  }

  // Public CLI integration test (runs in CI and whenever LEKALO_OBSERVED_TEST_BIN is set).
  if (process.env.LEKALO_OBSERVED_TEST_BIN) {
    await t.test("public CLI scans Vue SFCs, tracks template incompleteness, invalidates on edit, and refuses malformed SFCs", () => {
      const cli = (args, expected = 0) => {
        const res = spawnSync(process.env.LEKALO_OBSERVED_TEST_BIN, ["--json", ...args], {
          cwd: root,
          encoding: "utf8",
          timeout: 120_000,
          maxBuffer: 16 * 1024 * 1024,
        });
        assert.ifError(res.error);
        assert.equal(res.status, expected, `${args.join(" ")}\n${res.stdout}\n${res.stderr}`);
        return JSON.parse((res.stdout || res.stderr).trim());
      };

      cli(["init", "--adopt", "--project-id", "vue_shop", "--project", "."]);
      cli(["module", "new", "vue_fixture_shop", "--project", "."]);

      const launch = {
        id: profile.id,
        mode: profile.mode,
        target: profile.target,
        readRoots: profile.readRoots,
        exclusions: profile.exclusions,
        provenance: profile.provenance,
      };
      const runScan = (expected = 0) => cli([
        "scan", "--target", "node-typescript", "--profile", "standalone", "--project", ".",
        process.execPath, fileURLToPath(new URL("../adapter.mjs", import.meta.url)),
        "--lekalo-project-profile-json", JSON.stringify(launch),
      ], expected);

      const coldReceipt = runScan(0);
      assert.equal(coldReceipt.mode, "observed");
      const indexPath = join(root, ".lekalo/import/observed/index.json");
      const coldBytes = readFileSync(indexPath, "utf8");
      const repeatReceipt = runScan(0);
      assert.equal(repeatReceipt.revision, coldReceipt.revision);
      assert.equal(readFileSync(indexPath, "utf8"), coldBytes, "repeat CLI scan must be byte-identical");

      const index = JSON.parse(coldBytes);
      assert(index.native_symbols.some((n) => n.path === "src/components/OrderCard.vue" && n.qualified_name === "summarizeOrder" && n.line === 17));
      assert(index.native_symbols.some((n) => n.path === "src/components/OrderCard.vue" && n.qualified_name === "onSubmit" && n.line === 30));
      assert(
        index.native_uncertainty.some(
          (u) => u.path === "src/components/OrderCard.vue" && u.detail === "vue-template-unassessed" && u.source_digest === originalDigests["src/components/OrderCard.vue"],
        ),
        JSON.stringify(index.native_uncertainty),
      );
      assert(
        index.native_uncertainty.some(
          (u) => u.path === "src/components/TemplateOnly.vue" && u.detail === "vue-template-unassessed",
        ),
      );

      // Confirm OrderCard.summarizeOrder (file HAS <template>) -> observe inspect MUST stay incomplete!
      const proposals = cli(["bindings", "propose", "--project", "."]).proposals;
      const cardProp = proposals.find((p) => p.symbol === "vue_fixture_shop.summarizeOrder");
      const pureProp = proposals.find((p) => p.symbol === "vue_fixture_shop.pureHelper");
      assert(cardProp && pureProp, JSON.stringify(proposals));
      cli(["bindings", "confirm", cardProp.proposal, "--project", "."]);
      cli(["bindings", "confirm", pureProp.proposal, "--project", "."]);
      cli(["bindings", "audit", "--project", "."]);

      const cardInspect = cli(["observe", "inspect", cardProp.symbol, "--project", "."]);
      assert.equal(cardInspect.completeness, "incomplete", "SFC with <template> must never report complete");
      assert(cardInspect.native_uncertainty.some((u) => u.detail === "vue-template-unassessed"));

      const pureInspect = cli(["observe", "inspect", pureProp.symbol, "--project", "."]);
      assert.equal(pureInspect.completeness, "complete", "script-only SFC without <template> is complete once confirmed");

      // Script edit invalidates confirmed binding in bindings audit.
      writeFileSync(orderPath, orderOriginal.replace("return `${currency}:${amountCents}`;", "return `${currency}#${amountCents}`;"));
      const stale = cli(["bindings", "audit", "--project", "."], 1);
      assert(stale.diagnostics.some((d) => d.id === "observed.stale-binding" && d.data?.symbol === cardProp.symbol));
      writeFileSync(orderPath, orderOriginal);

      // Malformed `.vue` refuses scan and preserves accepted index.
      const acceptedNow = readFileSync(indexPath, "utf8");
      const badVue = join(root, "src/components/Broken.vue");
      writeFileSync(badVue, '<script lang="coffee">\nx = 1\n</script>\n');
      try {
        runScan(1);
        assert.equal(readFileSync(indexPath, "utf8"), acceptedNow, "refused scan must preserve accepted index");
      } finally {
        rmSync(badVue, { force: true });
      }
    });
  }

  // Every source file kept bit-for-bit identical bytes.
  for (const [rel, expectedDigest] of Object.entries(originalDigests)) {
    assert.equal(sha256(readFileSync(join(root, rel))), expectedDigest, `source preserved: ${rel}`);
  }
});
