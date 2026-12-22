#!/usr/bin/env node
// Issue #5: cross-OS public CLI gate for Vue SFC `<script>` and `<script setup lang="ts">` indexing.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const binary = process.env.LEKALO_BIN ?? join(repo, "target", "debug", process.platform === "win32" ? "lekalo.exe" : "lekalo");
const adapter = process.env.LEKALO_TS_ADAPTER_BIN ?? join(repo, "tests/external/lekalo-typescript/adapters/node-typescript/adapter.mjs");
assert.ok(existsSync(binary), `build the checkout CLI first: ${binary}`);
assert.ok(existsSync(adapter), `missing adapter artifact: ${adapter}`);

const tempParent = realpathSync(tmpdir());
const root = mkdtempSync(join(tempParent, "lekalo-public-vue-sfc-"));
const sha = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

function inventory(dir, prefix = "") {
  return readdirSync(join(dir, prefix), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((entry) => {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      return entry.isDirectory() ? inventory(dir, rel) : [[rel, sha(readFileSync(join(dir, rel)))]];
    });
}

function cli(args, expected = 0) {
  const res = spawnSync(binary, ["--json", ...args, "--project", "."], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(res.error);
  assert.equal(res.status, expected, `${args.slice(0, 4).join(" ")}: ${res.stdout}\n${res.stderr}`);
  return JSON.parse((res.stdout || res.stderr).trim());
}

try {
  const fixture = join(repo, "tests", "fixtures", "public-typescript-scan", "vue-sfc");
  for (const name of ["package.json", "tsconfig.json", "profile.json", "src"]) {
    cpSync(join(fixture, name), join(root, name), { recursive: true });
  }
  const sourceBefore = inventory(root);
  const profile = JSON.parse(readFileSync(join(root, "profile.json"), "utf8"));

  cli(["init", "--adopt", "--project-id", "public_vue_shop"]);
  if (!existsSync(join(root, "lekalo", "modules", "public_vue_shop"))) {
    cli(["module", "new", "public_vue_shop"]);
  }
  cpSync(join(fixture, "model", "entities.yaml"), join(root, "lekalo", "modules", "public_vue_shop", "entities.yaml"));
  const modelBefore = inventory(join(root, "lekalo"));

  const runScan = (expected = 0) => {
    const res = spawnSync(
      binary,
      [
        "--json", "scan", "--target", "node-typescript", "--profile", "standalone", "--project", ".",
        process.execPath, adapter, "--lekalo-project-profile-json", JSON.stringify(profile),
      ],
      { cwd: root, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
    );
    assert.ifError(res.error);
    assert.equal(res.status, expected, `vue scan: ${res.stdout}\n${res.stderr}`);
    return JSON.parse((res.stdout || res.stderr).trim());
  };

  // 1. Deterministic cold & repeat scans across OSes.
  const cold = runScan(0);
  assert.equal(cold.mode, "observed");
  const indexPath = join(root, ".lekalo", "import", "observed", "index.json");
  const coldBytes = readFileSync(indexPath);
  const repeat = runScan(0);
  assert.equal(repeat.revision, cold.revision);
  assert.deepEqual(readFileSync(indexPath), coldBytes, "repeat Vue SFC scan must be byte-identical");

  const index = JSON.parse(coldBytes.toString("utf8"));
  assert.equal(index.schema_version, "lekalo/observed-index/v1.3.1");
  // Portable IDs & paths: zero backslashes or virtual filenames anywhere.
  assert(!coldBytes.toString("utf8").includes(".__lekalo_vue__"));
  assert(!coldBytes.toString("utf8").includes(".d.vue.ts"));
  assert(!coldBytes.toString("utf8").includes("EXCLUDED_VUE_SYMBOL"));
  assert(index.native_symbols.every((n) => !n.path.includes("\\")));

  const summarize = index.native_symbols.find((n) => n.path === "src/components/OrderCard.vue" && n.qualified_name === "summarize_order");
  const onSubmit = index.native_symbols.find((n) => n.path === "src/components/OrderCard.vue" && n.qualified_name === "onSubmit");
  const badge = index.native_symbols.find((n) => n.path === "src/components/PlainScript.vue" && n.qualified_name === "badgeLabel");
  assert(summarize && summarize.line === 17, JSON.stringify(summarize));
  assert(onSubmit && onSubmit.line === 30, JSON.stringify(onSubmit));
  assert(badge && badge.line === 7, JSON.stringify(badge));

  // Template blocks are explicitly unassessed; template-only file has zero script symbols.
  const orderCardDigest = sourceBefore.find(([p]) => p === "src/components/OrderCard.vue")[1];
  assert(
    index.native_uncertainty.some(
      (u) => u.path === "src/components/OrderCard.vue" && u.detail === "vue-template-unassessed" && u.source_digest === orderCardDigest,
    ),
  );
  assert(
    index.native_uncertainty.some(
      (u) => u.path === "src/components/TemplateOnly.vue" && u.detail === "vue-template-unassessed",
    ),
  );
  assert(!index.native_symbols.some((n) => n.path === "src/components/TemplateOnly.vue"));

  // Cross-file references between `.vue` and `.ts` exist on symbols.
  const cardSym = index.symbols.find((s) => s.id === "public_vue_shop.summarize_order");
  const mainSym = index.symbols.find((s) => s.id === "public_vue_shop.mountSummary");
  assert(cardSym && mainSym);
  assert(
    cardSym.evidence.references.some((r) => r.target === "public_vue_shop.src.utils.money" && r.role === "call"),
    JSON.stringify(cardSym.evidence.references),
  );
  assert(
    mainSym.evidence.references.some((r) => r.target === "public_vue_shop.src.components.OrderCard" && r.role === "call"),
    JSON.stringify(mainSym.evidence.references),
  );

  // 2. Bindings confirmation, audit, strict validation, and template incompleteness visibility.
  const proposals = cli(["bindings", "propose"]).proposals;
  const cardProposal = proposals.find((p) => p.symbol === "public_vue_shop.summarize_order");
  const pureProposal = proposals.find((p) => p.symbol === "public_vue_shop.pure_helper");
  assert(cardProposal && pureProposal);
  cli(["bindings", "confirm", cardProposal.proposal]);
  cli(["bindings", "confirm", pureProposal.proposal]);
  cli(["bindings", "audit"]);
  cli(["validate", "--strict"]);

  const cardInspect = cli(["observe", "inspect", cardProposal.symbol]);
  assert.equal(cardInspect.completeness, "incomplete", "template-bearing SFC must stay incomplete");
  const pureInspect = cli(["observe", "inspect", pureProposal.symbol]);
  assert.equal(pureInspect.completeness, "complete", "script-only SFC without template is complete");

  // Source & canonical model byte preservation.
  assert.deepEqual(inventory(join(root, "lekalo")), modelBefore);
  for (const [rel, expected] of sourceBefore) {
    assert.equal(sha(readFileSync(join(root, rel))), expected, `source preserved: ${rel}`);
  }

  // 3. Editing script invalidates binding & updates signature digest.
  const cardPath = join(root, "src", "components", "OrderCard.vue");
  const cardOriginal = readFileSync(cardPath);
  writeFileSync(
    cardPath,
    cardOriginal.toString("utf8").replace("amountCents: number, currency: CurrencyCode): string {", "amountCents: number, currency: CurrencyCode, note?: string): string {"),
  );
  cli(["bindings", "audit"], 1);
  runScan(0);
  const refreshedProposal = cli(["bindings", "propose"]).proposals.find((p) => p.symbol === cardProposal.symbol);
  assert(refreshedProposal && refreshedProposal.proposal !== cardProposal.proposal, "script signature edit must require reconfirmation");
  writeFileSync(cardPath, cardOriginal);
  runScan(0);

  // 4. Malformed SFC and unsupported script language refuse scan and preserve accepted index.
  const acceptedBytes = readFileSync(indexPath);
  for (const [name, content] of [
    ["Malformed.vue", '<script lang="ts">\nexport const x = 1;\n'],
    ["Unsupported.vue", '<script lang="coffee">\nx = 1\n</script>\n'],
    ["External.vue", '<script lang="ts" src="./utils/money.ts"></script>\n'],
  ]) {
    const badFile = join(root, "src", "components", name);
    writeFileSync(badFile, content);
    try {
      runScan(1);
      assert.deepEqual(readFileSync(indexPath), acceptedBytes, `${name} refusal must preserve accepted index`);
    } finally {
      rmSync(badFile, { force: true });
    }
  }

  console.log(JSON.stringify({
    ok: true,
    gate: "public-vue-sfc-scan",
    platform: process.platform,
    symbols: cold.symbols,
    deterministic: true,
    templateUnassessed: true,
    sourcePreserved: true,
    negativeRefusals: 3,
  }));
} finally {
  const checked = realpathSync(root);
  assert.equal(dirname(checked), tempParent);
  assert(basename(checked).startsWith("lekalo-public-vue-sfc-"));
  rmSync(checked, { recursive: true, force: true, maxRetries: 3 });
}
