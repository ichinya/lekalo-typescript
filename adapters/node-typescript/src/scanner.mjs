import {ast as compilerAst} from "./compiler-client.mjs";
/**
 * The restricted TypeScript scanner (issue #44, plan §4-§6).
 *
 * Builds read-only compiler Programs over the kernel's validated read
 * view through a restricted CompilerHost with NO ts.sys fallback: every
 * file lookup is answered from the enumerated project inventory (through
 * the kernel read view's scope/exclusion checks) or from the embedded
 * standard libraries of the exact vendored pin (type context only, never
 * project symbols). Missing and denied lookups are distinguished and
 * recorded.
 *
 * Index model (§4): sorted arrays of typed records — packages, projects,
 * symbols, exports, references, routes, tests, diagnostics — plus the
 * input manifest and compiler/profile digests. Native identity and
 * signature digests are domain-separated SHA-256 hashes over canonical
 * tuples. Overload sets are stored whole; merged declarations share one
 * canonical native symbol; export aliases and re-exports become separate
 * alias edges, never duplicate symbols. Every inferred framework or test
 * relation carries an explicit rule id and confidence. Uncertainty is
 * recorded and never reported as a verified pass.
 *
 * Incremental (§6/plan §5): an in-memory ScannerSession keyed by the
 * content digests of every input (source, config, package manifests,
 * options, reference topology) reuses the previous Program through the
 * public `oldProgram` seam. Cold and warm runs of the same inputs must
 * produce byte-identical index JSON.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { workspaceProgram } from "./compiler.mjs";

import {
  RequestRefusal,
  ADAPTER_VERSION,
  embeddedDrizzleDeclarations,
  embeddedLibFiles,
  vendoredTs,
} from "./kernel.mjs";
import {
  attachDrizzleEvidence,
  drizzleClosureMapping,
  drizzleEvidenceSummary,
  resolveDrizzleAttachment,
} from "@lekalo/typescript-drizzle/drizzle-evidence.mjs";
import { HONO_PROVIDER_ID, scanHonoProvider } from "@lekalo/typescript-hono/hono-scanner.mjs";
import {
  MAX_NATIVE_INVENTORY,
  MAX_NATIVE_SUBTREE,
  findNativeInventoryBound,
  nativeInventory,
  groupNativeRoots,
  validNativeSymbols,
} from "./native-symbols.mjs";
import {
  isVueFile,
  projectVueSfc,
  VUE_SFC_FRONTEND,
  VUE_SFC_MACROS_LIB_NAME,
  VUE_SFC_MACROS_LIB_PATH,
  VUE_SFC_MACROS_LIB_TEXT,
} from "./vue-sfc.mjs";

// ---------------------------------------------------------------------------
// 1. Bounds, domains, and small utilities.
// ---------------------------------------------------------------------------

/** The domain-separation prefix of the native identity tuple (§4). */
const IDENTITY_DOMAIN = "lekalo.ts.native.v1";
/** The domain-separation prefix of the structural signature digest. */
const SIGNATURE_DOMAIN = "lekalo.ts.signature.v1";
/** The version of the signature policy (part of every signature key). */
const SIGNATURE_POLICY_VERSION = 3;

/** Maximum total source bytes one scan may read. */
const MAX_SCAN_SOURCE_BYTES = 16 * 1024 * 1024;
/** Maximum files one scan may open. */
const MAX_SCAN_FILES = 4096;
/** Maximum enumeration depth inside one root. */
const MAX_ENUMERATION_DEPTH = 24;
/** Maximum number of diagnostic records one scan reports internally. */
const MAX_DIAGNOSTICS = 4096;

/** The host-path prefix the embedded Drizzle declarations live under. */
const DRIZZLE_DEPS_PREFIX = "/lekalo/deps/";

/** Standard-library file names never count as project symbols. */
function isEmbeddedLibBase(fileName) {
  return /^lib(\..+)?\.d\.ts$/.test(fileName.split("/").pop());
}

/** Files inside `node_modules` supply type/import context, never user project symbols. */
function isNodeModulesPath(logicalPath) {
  return typeof logicalPath === "string" && logicalPath.split("/").includes("node_modules");
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Hex(text) {
  return Buffer.isBuffer(text)
    ? createHash("sha256").update(text).digest("hex")
    : createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Canonical JSON text of one closed plain value (sorted keys, compact);
 * mirrors the kernel's internal canonical writer.
 */
function canonicalText(value) {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean": return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new RequestRefusal("syntax", "non-finite number cannot be canonicalized");
      }
      return Number.isInteger(value) && Math.abs(value) < 1e15 ? String(value) : JSON.stringify(value);
    case "string": return JSON.stringify(value);
    case "object": break;
    default:
      throw new RequestRefusal("syntax", "unserializable value cannot be canonicalized");
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalText).join(",")}]`;
  }
  const keys = Object.keys(value).sort((left, right) => {
    const a = Buffer.from(left, "utf8");
    const b = Buffer.from(right, "utf8");
    const length = Math.min(a.length, b.length);
    for (let index = 0; index < length; index += 1) {
      if (a[index] !== b[index]) return a[index] - b[index];
    }
    return a.length - b.length;
  });
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalText(value[key])}`).join(",")}}`;
}

/** UTF-8 byte-order comparator for canonical record ordering. */
function utf8Compare(left, right) {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return a.length - b.length;
}

function assertCompilerAvailable() {
  const ts = vendoredTs();
  if (!ts) {
    throw new RequestRefusal(
      "compiler-absent",
      "the vendored TypeScript compiler is not attached to this deployment",
    );
  }
  for (const name of [
    "createProgram",
    "createSourceFile",
    "getCombinedModifierFlags",
    "readConfigFile",
    "parseJsonConfigFileContent",
  ]) {
    if (typeof ts[name] !== "function") {
      throw new RequestRefusal("compiler", `the vendored compiler lacks ${name}`);
    }
  }
  return ts;
}

// ---------------------------------------------------------------------------
// 2. Inventory enumeration (bounded, link-intolerant, exclusion-pruned).
// ---------------------------------------------------------------------------

/**
 * Enumerate the resolved roots once via the host filesystem with the
 * same hardening the kernel read view enforces: scope coverage comes
 * from the roots themselves, exclusions prune subtrees before any stat,
 * symlinks/junctions anywhere are fatal, and depth/entry bounds hold.
 */
function enumerateInventory(permittedRoot, roots, profile) {
  const exclusions = profile.exclusions ?? [];
  const excluded = (logicalPath) => {
    const segments = logicalPath.split("/");
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const prefix = segments.slice(0, depth).join("/");
      for (const exclusion of exclusions) {
        if (exclusion === prefix) return true;
        if (exclusion.endsWith("/**")) {
          const head = exclusion.slice(0, -3);
          if (prefix === head || prefix.startsWith(`${head}/`)) return true;
        }
      }
    }
    return false;
  };
  const files = [];
  const directories = [];
  const walk = (rootPath, relative, depth) => {
    if (depth > MAX_ENUMERATION_DEPTH) {
      throw new RequestRefusal("enumeration", "directory depth exceeds the scan bound");
    }
    if (files.length + directories.length > MAX_SCAN_FILES * 2) {
      throw new RequestRefusal("enumeration", "enumeration exceeds the scan bound");
    }
    const absoluteDirectory = relative === ""
      ? join(permittedRoot, ...rootPath.split("/"))
      : join(permittedRoot, ...relative.split("/"));
    let names;
    try {
      names = readdirSync(absoluteDirectory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new RequestRefusal("root-invalid", "a resolved root vanished before enumeration");
      }
      throw new RequestRefusal("enumeration", "a directory could not be enumerated");
    }
    // Canonical order by UTF-8 bytes, never host traversal order.
    names.sort((left, right) => utf8Compare(left.name, right.name));
    for (const entry of names) {
      const logicalPath = relative === "" ? `${rootPath}/${entry.name}` : `${relative}/${entry.name}`;
      if (excluded(logicalPath)) continue;
      const absolute = join(permittedRoot, ...logicalPath.split("/"));
      let metadata;
      try {
        metadata = lstatSync(absolute);
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw new RequestRefusal("enumeration", "an entry could not be inspected");
      }
      if (metadata.isSymbolicLink()) {
        throw new RequestRefusal("link", "a link appeared inside a resolved root");
      }
      if (metadata.isDirectory()) {
        directories.push(logicalPath);
        walk(rootPath, logicalPath, depth + 1);
      } else if (metadata.isFile()) {
        files.push({ path: logicalPath, size: metadata.size });
      } else {
        throw new RequestRefusal("special", "a special file appeared inside a resolved root");
      }
    }
  };
  for (const root of roots) {
    if (root.kind === "file") {
      // A file root contributes exactly its own entry; never walked.
      if (excluded(root.path)) continue;
      try {
        const absolute = join(permittedRoot, ...root.path.split("/"));
        const metadata = lstatSync(absolute);
        if (metadata.isSymbolicLink()) throw new RequestRefusal("link", "file root is a link");
        if (!metadata.isFile()) throw new RequestRefusal("kind", "file root is not a file");
        files.push({ path: root.path, size: metadata.size });
      } catch (error) {
        if (error instanceof RequestRefusal) throw error;
        if (error?.code === "ENOENT") {
          throw new RequestRefusal("root-invalid", "a resolved root vanished before enumeration");
        }
        throw new RequestRefusal("enumeration", "a file root could not be inspected");
      }
      continue;
    }
    walk(root.path, "", 1);
  }
  return { files, directories };
}

// ---------------------------------------------------------------------------
// 3. Input manifest: the content-addressed identity of one scan.
// ---------------------------------------------------------------------------

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".d.mts", ".d.cts", ".vue"];
const CONFIG_NAMES = ["tsconfig.json", "jsconfig.json"];
const PACKAGE_NAME = "package.json";

function isSourceFile(path) {
  return SOURCE_EXTENSIONS.some((extension) => path.endsWith(extension)) && !path.endsWith(".d.ts");
}
function isDeclarationFile(path) {
  return path.endsWith(".d.ts") || path.endsWith(".d.mts") || path.endsWith(".d.cts");
}
function isConfigFile(path) {
  const base = path.split("/").pop();
  return CONFIG_NAMES.includes(base) || /^tsconfig\.[a-zA-Z0-9._-]+\.json$/.test(base);
}

/** One scan's content-addressed manifest: every input that can matter. */
function buildInputManifest(inventory, readBytes) {
  const sourceFiles = [];
  const configFiles = [];
  const packageFiles = [];
  const otherFiles = [];
  let totalBytes = 0;
  for (const file of inventory.files) {
    if (totalBytes + file.size > MAX_SCAN_SOURCE_BYTES) {
      throw new RequestRefusal("read-denied", "byte cap exhausted");
    }
    totalBytes += file.size;
    const base = file.path.split("/").pop();
    const rawBytes = readBytes(file.path);
    const digest = sha256Hex(rawBytes);
    if (isSourceFile(file.path) || isDeclarationFile(file.path)) {
      const entry = { path: file.path, digest, declaration: isDeclarationFile(file.path) };
      if (isVueFile(file.path)) {
        entry.frontend = `${VUE_SFC_FRONTEND.id}@${VUE_SFC_FRONTEND.version}`;
      }
      sourceFiles.push(entry);
    } else if (isConfigFile(file.path)) {
      configFiles.push({ path: file.path, digest });
    } else if (base === PACKAGE_NAME) {
      packageFiles.push({ path: file.path, digest });
    } else {
      otherFiles.push({ path: file.path, digest });
    }
  }
  sourceFiles.sort((a, b) => utf8Compare(a.path, b.path));
  configFiles.sort((a, b) => utf8Compare(a.path, b.path));
  packageFiles.sort((a, b) => utf8Compare(a.path, b.path));
  otherFiles.sort((a, b) => utf8Compare(a.path, b.path));
  return { sourceFiles, configFiles, packageFiles, otherFiles, totalBytes };
}

// ---------------------------------------------------------------------------
// 4. Package and project discovery (data-driven, no discovery magic).
// ---------------------------------------------------------------------------

/** Bounded strict-JSON parse of package manifests as plain data. */
function parsePackageManifest(text) {
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(document)) return null;
  const manifest = {};
  if (typeof document.name === "string" && document.name.length <= 214) {
    manifest.name = document.name;
  }
  if (document.type === "module" || document.type === "commonjs") {
    manifest.type = document.type;
  }
  if (typeof document.main === "string") manifest.main = document.main;
  if (isObject(document.exports)) manifest.exports = document.exports;
  if (isObject(document.dependencies)) manifest.dependencies = Object.keys(document.dependencies).sort();
  return manifest;
}

/**
 * Discover packages (package.json manifests inside the inventory) and
 * TS projects (tsconfig files with parsed references/paths). Nothing is
 * discovered outside the enumerated inventory.
 */
function discoverPackagesAndProjects(manifest, readBytes, ts, diagnostics) {
  const packages = [];
  const projects = [];
  const packageByRoot = new Map();
  for (const entry of manifest.packageFiles) {
    const text = readBytes(entry.path).toString("utf8");
    const parsed = parsePackageManifest(text);
    if (!parsed) {
      diagnostics.push({
        code: "package-manifest-invalid",
        path: entry.path,
        severity: "warning",
        detail: "package.json is not a valid manifest object",
      });
      continue;
    }
    const root = entry.path.slice(0, -PACKAGE_NAME.length).replace(/\/$/, "");
    const pkg = {
      root: root === "" ? "." : root,
      manifestPath: entry.path,
      name: parsed.name ?? null,
      type: parsed.type ?? null,
      exports: parsed.exports ? canonicalText(parsed.exports) : null,
      digest: entry.digest,
    };
    packages.push(pkg);
    packageByRoot.set(pkg.root, pkg);
  }
  const configInputs = new Map([...manifest.configFiles, ...manifest.otherFiles]
    .filter(file => file.path.endsWith(".json")).map(file => [file.path, file]));
  const pending = new Set(manifest.configFiles.filter(file =>
    !file.path.split("/").includes("node_modules") && CONFIG_NAMES.includes(posix.basename(file.path))).map(file => file.path));
  // Set iteration visits newly admitted references and stops at cycles.
  for (const configPath of pending) {
    const entry = configInputs.get(configPath);
    const text = readBytes(entry.path).toString("utf8");
    const result = ts.readConfigFile(entry.path, () => text);
    if (result.error) {
      diagnostics.push({
        code: "config-parse",
        path: entry.path,
        severity: "error",
        detail: ts.flattenDiagnosticMessageText(result.error.messageText, " ").slice(0, 256),
      });
      continue;
    }
    const directory = entry.path.split("/").slice(0, -1).join("/");
    const raw = result.config ?? {};
    const references = Array.isArray(raw.references)
      ? raw.references
        .filter(reference => isObject(reference) && typeof reference.path === "string")
        .map(reference => {
          const path = resolveRelativeConfig(entry.path, reference.path);
          const resolved = path && (configInputs.has(path) ? path : posix.join(path, "tsconfig.json"));
          if (configInputs.has(resolved)) pending.add(resolved);
          return {path: reference.path, resolved};
        })
      : [];
    // The native parser decides validity. This index describes the extends
    // chain reachable in the inventory, including admitted npm packages.
    const extendsChain = [];
    const visited = new Set([entry.path]);
    const pendingBases = [];
    function addBases(parent, config) {
      const bases = Array.isArray(config.extends) ? config.extends : [config.extends];
      for (const base of [...bases].reverse()) {
        if (typeof base === "string") pendingBases.push({parent, base});
      }
    }
    addBases(entry.path, raw);
    while (pendingBases.length) {
      const {parent, base} = pendingBases.pop();
      const resolved = resolveExtendedConfig(parent, base, configInputs, readBytes, manifest.packageFiles);
      extendsChain.push({path: base, resolved, inScope: configInputs.has(resolved)});
      if (!configInputs.has(resolved) || visited.has(resolved)) continue;
      visited.add(resolved);
      const next = ts.readConfigFile(resolved, () => readBytes(resolved).toString("utf8"));
      if (next.config) addBases(resolved, next.config);
    }
    projects.push({
      configPath: entry.path,
      directory: directory === "" ? "." : directory,
      references,
      extendsChain,
      digest: entry.digest,
      raw,
    });
  }
  projects.sort((a, b) => utf8Compare(a.configPath, b.configPath));
  packages.sort((a, b) => utf8Compare(a.root, b.root));
  return { packages, projects, packageByRoot };
}

function resolveRelativeConfig(from, path) {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes(":")) return null;
  const joined = posix.join(posix.dirname(from), path);
  return joined === ".." || joined.startsWith("../") ? null : joined;
}

function resolveExtendedConfig(parent, base, inputs, readBytes, packageFiles) {
  if (base.startsWith(".")) {
    const path = resolveRelativeConfig(parent, base);
    return path && (inputs.has(path) || path.endsWith(".json") ? path : path + ".json");
  }
  if (!base || base.startsWith("/") || base.includes("\\") || base.split("/").some(part => part === "..")) return null;
  for (let dir = posix.dirname(parent); ; dir = posix.dirname(dir)) {
    const path = posix.join(dir, "node_modules", base);
    for (const candidate of [path, path + ".json"]) if (inputs.has(candidate)) return candidate;
    const manifest = posix.join(path, "package.json");
    if (packageFiles.some(entry => entry.path === manifest)) {
      try {
        const {tsconfig} = JSON.parse(readBytes(manifest).toString("utf8"));
        const named = typeof tsconfig === "string" && resolveRelativeConfig(manifest, tsconfig);
        if (inputs.has(named)) return named;
      } catch { /* Invalid package metadata is diagnosed by the compiler. */ }
    }
    const index = posix.join(path, "tsconfig.json");
    if (inputs.has(index)) return index;
    if (dir === ".") return null;
  }
}

// ---------------------------------------------------------------------------
// 5. The restricted CompilerHost.
// ---------------------------------------------------------------------------

/**
 * Answer compiler lookups only from the enumerated inventory and the
 * embedded library map. `denied` records uncertainty; `missing` is a
 * plain negative. No ts.sys, no default host spread, no environment.
 */
function createRestrictedHost({ ts, inventorySet, readBytes, libMap, logicalToHost, depsMap, virtualFiles = null }) {
  const sourceFileCache = new Map();
  const existsCache = new Map();
  const denied = [];
  const currentDirectory = "/lekalo/project";
  const deny = (kind, hostName) => {
    if (denied.length < MAX_DIAGNOSTICS) denied.push({ kind, path: hostName });
    return undefined;
  };

  const resolveInventory = (hostName) => inventorySet.get(hostName);

  const host = {
    useCaseSensitiveFileNames: () => true,
    getCanonicalFileName: (name) => name,
    getCurrentDirectory: () => currentDirectory,
    getNewLine: () => "\n",
    // Use the pinned compiler's target-specific library entrypoint. The
    // old ES5-only root lost Map/iterators/includes even for ES2022 inputs.
    // Resolution still stays entirely inside the embedded library map.
    getDefaultLibFileName: (options) => `/lekalo/libs/${ts.getDefaultLibFileName(options)}`,
    getDefaultLibLocation: () => "/lekalo/libs",

    fileExists(hostName) {
      const normalized = hostName.replaceAll("\\", "/");
      const key = normalized;
      if (existsCache.has(key)) return existsCache.get(key);
      let result;
      if (virtualFiles !== null && virtualFiles.has(normalized)) {
        result = true;
      } else if (resolveInventory(normalized) !== undefined) {
        result = true;
      } else if (/^\/lekalo\/libs\/lib(\..+)?\.d\.ts$/.test(normalized)
        && libMap.has(normalized.split("/").pop())) {
        result = true;
      } else if (depsMap !== null && normalized.startsWith(DRIZZLE_DEPS_PREFIX)) {
        // Issue #116: embedded upstream Drizzle declarations. A miss is
        // a resolution probe inside the vendored namespace (e.g. an
        // unsupported subpath), recorded as a plain negative — it can
        // never silently widen the vendored surface.
        result = depsMap.has(normalized);
      } else {
        result = false;
        deny("unknown", normalized);
      }
      existsCache.set(key, result);
      return result;
    },

    readFile(hostName) {
      const normalized = hostName.replaceAll("\\", "/");
      if (virtualFiles !== null && virtualFiles.has(normalized)) {
        return virtualFiles.get(normalized).text;
      }
      const logical = resolveInventory(normalized);
      if (logical !== undefined) {
        return readBytes(logical).toString("utf8");
      }
      if (/^\/lekalo\/libs\/lib(\..+)?\.d\.ts$/.test(normalized)) {
        const text = libMap.get(normalized.split("/").pop());
        if (text !== undefined) return text;
      }
      if (depsMap !== null) {
        const text = depsMap.get(normalized);
        if (text !== undefined) return text;
      }
      return deny("read", normalized);
    },

    getSourceFile(hostName, languageVersion) {
      const normalized = hostName.replaceAll("\\", "/");
      const key = normalized;
      const cached = sourceFileCache.get(key);
      if (cached) return cached;
      const text = host.readFile(normalized);
      if (text === undefined) return undefined;
      const sourceFile = ts.createSourceFile(normalized, text, languageVersion, true);
      sourceFileCache.set(key, sourceFile);
      return sourceFile;
    },

    directoryExists(hostName) {
      const normalized = hostName.replaceAll("\\", "/").replace(/\/$/, "");
      if (normalized === currentDirectory || normalized === "/lekalo" || normalized === "/lekalo/libs") {
        return true;
      }
      if (depsMap !== null && normalized.startsWith(DRIZZLE_DEPS_PREFIX)) {
        // A directory inside the vendored namespace exists when a
        // declaration under it does; probe noise stays a plain false.
        for (const key of depsMap.keys()) {
          if (key.startsWith(`${normalized}/`)) return true;
        }
        return false;
      }
      for (const logical of inventorySet.keys()) {
        if (logical.startsWith(`${normalized}/`)) return true;
      }
      return false;
    },

    getDirectories() {
      // Enumeration is the scanner's job; the compiler never walks.
      return [];
    },

    readDirectory(rootDir, extensions) {
      // Wildcard include expansion over the pre-enumerated inventory
      // only — never the host filesystem. Returns the matching files.
      const prefix = rootDir.replaceAll("\\", "/").replace(/\/$/, "");
      const extensionSet = new Set(Array.isArray(extensions) ? extensions : []);
      const matches = [];
      for (const logical of inventorySet.keys()) {
        if (!logical.startsWith(`${prefix}/`)) continue;
        if (extensionSet.size > 0 && ![...extensionSet].some((extension) => logical.endsWith(extension))) {
          continue;
        }
        matches.push(logical);
      }
      return matches.sort(utf8Compare);
    },

    getEnvironmentVariable: () => "",
    realpath: undefined,
    trace: undefined,
  };
  return { host, denied, currentDirectory };
}

/** The exact host-to-logical inventory map of one scan. */
function buildInventorySet(manifest) {
  const set = new Map();
  for (const file of [
    ...manifest.sourceFiles,
    ...manifest.configFiles,
    ...manifest.packageFiles,
    ...manifest.otherFiles,
  ]) {
    set.set(file.path, file.path);
    // Compiler-side spellings anchored at the virtual current directory.
    const host = `/lekalo/project/${file.path}`;
    set.set(host, file.path);
  }
  return set;
}

// ---------------------------------------------------------------------------
// 6. Native identity, signature digests, and canonical symbol records.
// ---------------------------------------------------------------------------

const SUPPORTED_KIND_WIRE = new Set([
  "entity", "value-object", "command", "query", "event", "policy", "effect",
  "endpoint", "test",
]);

/**
 * The package locator of one declaration: explicit package name plus
 * workspace-relative package root, or the explicit logical project key
 * when no package manifest covers the file.
 */
function packageLocatorFor(path, packageIndex) {
  let best = null;
  for (const [root, pkg] of packageIndex) {
    if (root === "." || path === root || path.startsWith(`${root}/`)) {
      if (best === null || root.length > best.root.length) best = pkg;
    }
  }
  if (best) {
    return { kind: "package", name: best.name ?? "", root: best.root };
  }
  return { kind: "project", root: "." };
}

/**
 * The canonical declaration family used in identity tuples: merged
 * declarations (interface+namespace, function+module) map to the same
 * family token so the native id stays one.
 */
function declarationFamily(ts, symbol) {
  const flags = symbol.flags;
  const parts = [];
  if (flags & ts.SymbolFlags.Interface) parts.push("interface");
  if (flags & ts.SymbolFlags.Class) parts.push("class");
  if (flags & ts.SymbolFlags.Enum) parts.push("enum");
  if (flags & ts.SymbolFlags.TypeAlias) parts.push("type-alias");
  if (flags & ts.SymbolFlags.Function) parts.push("function");
  if (flags & ts.SymbolFlags.Method) parts.push("method");
  if (flags & ts.SymbolFlags.Variable) parts.push("variable");
  if (flags & ts.SymbolFlags.Property) parts.push("property");
  if (flags & ts.SymbolFlags.ConstEnum) parts.push("const-enum");
  if (flags & ts.SymbolFlags.NamespaceModule || flags & ts.SymbolFlags.ValueModule) parts.push("module");
  if (parts.length === 0) parts.push("symbol");
  return parts.sort().join("+");
}

/** Whether this member symbol is declared static. */
function isStaticMember(ts, symbol) {
  for (const declaration of symbol.declarations ?? []) {
    if (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Static) {
      return true;
    }
  }
  return false;
}

/**
 * The canonical native identity tuple (§4). Deliberately excludes
 * source location, export aliases, and compiler object ids; includes
 * the package locator, module-relative path, lexical qualified name,
 * declaration family, and static/instance slot.
 */
function nativeIdentityTuple({ locator, modulePath, qualifiedName, family, slot }) {
  return [
    IDENTITY_DOMAIN,
    `${locator.kind}:${locator.name}:${locator.root}`,
    modulePath,
    qualifiedName,
    family,
    slot,
  ];
}

function nativeId(tuple) {
  return `ts1-${sha256Hex(canonicalText(tuple))}`;
}

/**
 * The structural signature graph of one callable/value symbol: ordered
 * parameters (with optionality/rest), a nullability-aware return, the
 * full ordered overload list, type-parameter arity and constraints, and
 * sorted member sets for values. One display string is never used as
 * identity; recursion is cut at type-reference anchors.
 */
function buildSignatureGraph({ ts, checker, symbol, program, context }) {
  // Compiler-generated unique-symbol names contain process-global allocation
  // counters (__@iterator@123). Bind keys to their declaration instead. Keep
  // the module as well as the lexical name: two modules' `key` symbols differ.
  const stableName = (value) => {
    if (!/^__@.*@\d+$/.test(value.name)) return value.name;
    const declaration = value.declarations?.find(d => d.name?.kind === ts.SyntaxKind.ComputedPropertyName);
    let key = declaration && checker.getSymbolAtLocation(declaration.name.expression);
    if (key?.flags & ts.SymbolFlags.Alias) key = checker.getAliasedSymbol(key);
    const origin = key?.valueDeclaration ?? key?.declarations?.[0];
    const file = origin?.getSourceFile().fileName;
    const module = file && (isEmbeddedLibBase(file) ? "typescript-lib/" + file.split("/").pop() : context && normalizeModulePath(file,context));
    if (!key || !module) throw new RequestRefusal("compiler", "computed symbol identity is unavailable");
    return canonicalText(["unique-symbol",module,lexicalQualifiedName(ts,checker,key)]);
  };
  const seen = new Set();
  const visit = (type, depth) => {
    if (type === undefined || depth > 6) return { kind: "cutoff" };
    const id = (type.id ?? type);
    if (typeof id === "number") {
      if (seen.has(id)) return { kind: "anchor" };
      seen.add(id);
    }
    const flags = type.flags;
    if (flags & ts.TypeFlags.Any) return { kind: "any" };
    if (flags & ts.TypeFlags.Unknown) return { kind: "unknown" };
    if (flags & ts.TypeFlags.Never) return { kind: "never" };
    if (flags & ts.TypeFlags.Void) return { kind: "void" };
    if (flags & ts.TypeFlags.Undefined) return { kind: "undefined" };
    if (flags & ts.TypeFlags.Null) return { kind: "null" };
    if (flags & ts.TypeFlags.BooleanLiteral || flags & ts.TypeFlags.Boolean) {
      return { kind: "boolean" };
    }
    if (flags & ts.TypeFlags.NumberLiteral || flags & ts.TypeFlags.Number) {
      return { kind: "number" };
    }
    if (flags & ts.TypeFlags.StringLiteral) {
      return { kind: "string-literal", value: String(type.value ?? "") };
    }
    if (flags & ts.TypeFlags.String) return { kind: "string" };
    if (flags & ts.TypeFlags.BigInt) return { kind: "bigint" };
    if (flags & ts.TypeFlags.ESSymbol) return { kind: "symbol" };
    if (flags & ts.TypeFlags.Union || flags & ts.TypeFlags.Intersection) {
      const members = (type.types ?? [])
        .map((member) => visit(member, depth + 1))
        .sort((left, right) => utf8Compare(canonicalText(left), canonicalText(right)));
      return { kind: flags & ts.TypeFlags.Union ? "union" : "intersection", members };
    }
    const reference = {
      kind: "reference",
      target: type.symbol ? stableName(type.symbol) : checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType),
      arguments: (type.typeArguments ?? []).map((argument) => visit(argument, depth + 1)),
    };
    return reference;
  };

  const callGraph = (signatures) => {
    if (signatures.length > 0 && checker.__prefetchTypesOfSymbols) {
      const paramSymbols = [];
      for (const signature of signatures) {
        for (const parameter of signature.parameters) {
          if (parameter.valueDeclaration) paramSymbols.push(parameter);
        }
      }
      if (paramSymbols.length > 1) checker.__prefetchTypesOfSymbols(paramSymbols);
    }
    return signatures.map((signature) => {
      const parameters = signature.parameters.map((parameter) => {
        const declaration = parameter.valueDeclaration;
        const optional = Boolean(declaration && (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Optional
          || declaration?.questionToken || declaration?.initializer));
        const isRest = Boolean(declaration && declaration.dotDotDotToken);
        const paramType = (declaration ? checker.getTypeOfSymbol(parameter) : undefined)
          ?? checker.getTypeOfSymbolAtLocation(parameter, declaration ?? signature.declaration);
        return {
          name: parameter.name,
          optional,
          rest: isRest,
          type: visit(paramType, 0),
        };
      });
      const returnType = visit(checker.getReturnTypeOfSignature(signature), 0);
      const async = Boolean(signature.declaration?.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword));
      return { parameters, returnType: async ? { kind: "promise", value: returnType } : returnType, async };
    });
  };

  const hasOwnDecl = Boolean(symbol.declarations?.length);
  const location = symbol.declarations?.[0] ?? program.getSourceFiles()[0];
  const valueType = (hasOwnDecl ? checker.getTypeOfSymbol(symbol) : undefined)
    ?? checker.getTypeOfSymbolAtLocation(symbol, location);
  const type = symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class | ts.SymbolFlags.Enum)
    ? checker.getDeclaredTypeOfSymbol(symbol) : valueType;
  const isVueSymbol = typeof context?.currentModulePath === "string" && isVueFile(context.currentModulePath);
  const cacheByType = isVueSymbol ? context?.vueSignatureDigestCache : context?.signatureDigestCache;
  if (cacheByType && type && typeof type === "object" && valueType && typeof valueType === "object") {
    const cached = cacheByType.get(type)?.get(valueType);
    if (cached !== undefined) return { graph: null, digest: cached };
  }
  const callSignatures = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
  const constructSignatures = checker.getSignaturesOfType(valueType, ts.SignatureKind.Construct);
  let usedLocationFallback = false;
  const members = (type.flags & ts.TypeFlags.Object) === 0 ? [] : checker.getPropertiesOfType(type);
  if (members.length > 1 && checker.__prefetchTypesOfSymbols) {
    const ownMembers = [];
    for (const member of members) {
      if (member.valueDeclaration ?? member.declarations?.[0]) ownMembers.push(member);
    }
    if (ownMembers.length > 1) checker.__prefetchTypesOfSymbols(ownMembers);
  }
  const graph = {
    policy: SIGNATURE_POLICY_VERSION,
    ...(isVueSymbol ? { vueFrontend: `${VUE_SFC_FRONTEND.id}@${VUE_SFC_FRONTEND.version}` } : {}),
    value: visit(type, 0),
    call: callGraph(callSignatures),
    construct: callGraph(constructSignatures),
    properties: members
      .map((member) => {
        const ownLocation = member.valueDeclaration ?? member.declarations?.[0];
        if (!ownLocation) usedLocationFallback = true;
        const memberType = (ownLocation ? checker.getTypeOfSymbol(member) : undefined)
          ?? checker.getTypeOfSymbolAtLocation(member, ownLocation ?? location);
        return {
          name: stableName(member),
          type: visit(memberType, 0),
          call: callGraph(checker.getSignaturesOfType(memberType, ts.SignatureKind.Call)),
          optional: Boolean(member.declarations?.[0]?.questionToken),
        };
      })
      .sort((left, right) => utf8Compare(left.name, right.name)),
  };
  return { graph, digest: null, cacheKey: !usedLocationFallback && type && typeof type === "object" && valueType && typeof valueType === "object" ? [type, valueType] : null };
}

function signatureGraphOfSymbol({ ts, checker, symbol, program, depthBudget, context }) {
  void depthBudget;
  return buildSignatureGraph({ ts, checker, symbol, program, context: context ? { ...context, signatureDigestCache: null, vueSignatureDigestCache: null } : context }).graph;
}

function signatureDigestOfSymbol({ ts, checker, symbol, program, context }) {
  const built = buildSignatureGraph({ ts, checker, symbol, program, context });
  if (built.digest !== null) return built.digest;
  const digest = built.graph ? signatureDigest(built.graph) : null;
  if (digest !== null && built.cacheKey && context) {
    const isVueSymbol = typeof context.currentModulePath === "string" && isVueFile(context.currentModulePath);
    const cache = isVueSymbol
      ? (context.vueSignatureDigestCache ??= new WeakMap())
      : (context.signatureDigestCache ??= new WeakMap());
    const [type, valueType] = built.cacheKey;
    let byValue = cache.get(type);
    if (!byValue) {
      byValue = new WeakMap();
      cache.set(type, byValue);
    }
    byValue.set(valueType, digest);
  }
  return digest;
}

/** The dotted lexical qualified name of one symbol inside its module. */
function qualifiedNameOfSymbol(symbol, separator, guard = new Set()) {
  if (!symbol || guard.has(symbol)) return symbol?.name ?? "?";
  guard.add(symbol);
  const name = symbol.name ?? "?";
  void separator;
  return name;
}

/**
 * The lexical qualified name from declarations: walks declaration
 * parents (class, namespace, module) and joins with `.` — stable under
 * whitespace and member reordering.
 */
function lexicalQualifiedName(ts, checker, symbol) {
  const parts = [symbol.name];
  let node = symbol.declarations?.[0]?.parent;
  while (node) {
    if (node.kind === ts.SyntaxKind.ClassDeclaration
      || node.kind === ts.SyntaxKind.InterfaceDeclaration
      || node.kind === ts.SyntaxKind.EnumDeclaration
      || node.kind === ts.SyntaxKind.ModuleDeclaration
      || node.kind === ts.SyntaxKind.FunctionDeclaration) {
      const parentSymbol = node.symbol ?? (node.name ? undefined : undefined);
      if (parentSymbol?.name) {
        parts.unshift(parentSymbol.name);
      } else {
        break;
      }
    } else if (node.kind === ts.SyntaxKind.SourceFile) {
      break;
    }
    node = node.parent;
  }
  return parts.join(".");
}

function signatureDigest(graph) {
  return `sha256:${sha256Hex(canonicalText([SIGNATURE_DOMAIN, graph]))}`;
}

// ---------------------------------------------------------------------------
// 7. Program construction and the semantic index walk.
// ---------------------------------------------------------------------------

/**
 * One sorted, complete internal index. `state` is `complete` only when
 * every requested step ran to the end; uncertainty inside a complete
 * scan lives in `diagnostics` and per-record confidence, never in a
 * hidden gap.
 */
function emptyIndex(compilerMeta) {
  return {
    state: "complete",
    packages: [],
    projects: [],
    symbols: [],
    exports: [],
    references: [],
    routes: [],
    tests: [],
    diagnostics: [],
    anyUncertainty: [],
    drizzle: null,
    inputManifest: null,
    compiler: compilerMeta,
  };
}

/** Canonical UTF-8 ordering pass over every record family. */
function sortIndex(index) {
  const byPath = (a, b) => utf8Compare(a.path, b.path);
  index.packages.sort((a, b) => utf8Compare(a.root, b.root));
  index.projects.sort((a, b) => utf8Compare(a.configPath, b.configPath));
  index.symbols.sort((a, b) => utf8Compare(a.native, b.native));
  index.exports.sort((a, b) => utf8Compare(`${a.module}\u0000${a.name}`, `${b.module}\u0000${b.name}`));
  index.references.sort((a, b) => utf8Compare(`${a.from}\u0000${a.to}\u0000${a.role}`, `${b.from}\u0000${b.to}\u0000${b.role}`));
  index.routes.sort((a, b) => utf8Compare(`${a.method}\u0000${a.path}`, `${b.method}\u0000${b.path}`));
  index.tests.sort((a, b) => utf8Compare(`${a.path}\u0000${a.name}`, `${b.path}\u0000${b.name}`));
  index.diagnostics.sort((a, b) => utf8Compare(canonicalText(a), canonicalText(b)));
  index.anyUncertainty.sort(byPath);
  return index;
}

/** One symbol row of the internal index. */
function makeSymbolRow({ native, family, qualifiedName, modulePath, line, endLine, signature, isDeclaration, slot, jsdoc, memberOf }) {
  return {
    native,
    family,
    qualifiedName,
    module: modulePath,
    line,
    endLine,
    signature,
    declarationOnly: isDeclaration,
    slot,
    jsdoc: jsdoc ?? null,
    memberOf: memberOf ?? null,
  };
}

const sourceFileHasJsDocCache = new WeakMap();

function sourceFileContainsJsDoc(sourceFile) {
  if (!sourceFile || typeof sourceFile.text !== "string") return true;
  if (sourceFileHasJsDocCache.has(sourceFile)) return sourceFileHasJsDocCache.get(sourceFile);
  const result = sourceFile.text.includes("/**");
  sourceFileHasJsDocCache.set(sourceFile, result);
  return result;
}

function nodeHasJsDocComment(node, sourceFile) {
  if (!node) return false;
  if (node.jsDoc?.length > 0) return true;
  if (!sourceFileContainsJsDoc(sourceFile)) return false;
  const start = node.getStart(sourceFile);
  return start > node.pos && sourceFile.text.slice(node.pos, start).includes("/**");
}

function hasPotentialJsDoc(ts, symbol) {
  const declarations = symbol.declarations;
  if (!declarations || declarations.length === 0) return true;
  for (const decl of declarations) {
    const sf = decl.getSourceFile?.();
    if (!sf) return true;
    const parent = decl.parent;
    if (parent && parent.heritageClauses?.length > 0) return true;
    if (nodeHasJsDocComment(decl, sf)) return true;
    if (decl.kind === ts.SyntaxKind.VariableDeclaration) {
      if (nodeHasJsDocComment(parent, sf) || nodeHasJsDocComment(parent?.parent, sf)) return true;
    } else if (parent && (
      parent.kind === ts.SyntaxKind.VariableDeclaration
      || parent.kind === ts.SyntaxKind.PropertyAssignment
      || parent.kind === ts.SyntaxKind.ExportAssignment
    )) {
      if (nodeHasJsDocComment(parent, sf) || nodeHasJsDocComment(parent.parent?.parent, sf)) return true;
    }
  }
  return false;
}

function declarationNameNode(ts, node) {
  const kind = node.kind;
  if (kind === ts.SyntaxKind.ClassDeclaration
    || kind === ts.SyntaxKind.ClassExpression
    || kind === ts.SyntaxKind.FunctionDeclaration) {
    return node.name ?? null;
  }
  if (kind === ts.SyntaxKind.InterfaceDeclaration
    || kind === ts.SyntaxKind.TypeAliasDeclaration
    || kind === ts.SyntaxKind.EnumDeclaration) {
    return node.name ?? null;
  }
  if (kind === ts.SyntaxKind.VariableDeclaration
    || kind === ts.SyntaxKind.PropertySignature
    || kind === ts.SyntaxKind.PropertyDeclaration
    || kind === ts.SyntaxKind.MethodDeclaration
    || kind === ts.SyntaxKind.MethodSignature
    || kind === ts.SyntaxKind.GetAccessor
    || kind === ts.SyntaxKind.SetAccessor) {
    return node.name?.kind === ts.SyntaxKind.Identifier ? node.name : null;
  }
  return null;
}

/**
 * Collect every indexable module-level and member symbol of one source
 * file with checker-verified identity, spans, signatures, and JSDoc as
 * supporting evidence only.
 */
function indexSourceFile({ ts, checker, sourceFile, modulePath, packageIndex, index, context }) {
  const previousModulePath = context.currentModulePath;
  context.currentModulePath = modulePath;
  try {
  const isDeclaration = isDeclarationFile(modulePath);
  const seenSymbols = (context.seenSymbols ??= new Set());
  if (checker.__prefetchSymbolsAtLocations) {
    const nameNodes = [];
    const collectNames = (node) => {
      const nameNode = declarationNameNode(ts, node);
      if (nameNode) nameNodes.push(nameNode);
      ts.forEachChild(node, collectNames);
    };
    collectNames(sourceFile);
    if (nameNodes.length > 0) {
      checker.__prefetchSymbolsAtLocations(nameNodes);
      if (checker.__prefetchTypesOfSymbols) {
        const symbols = [];
        for (const nameNode of nameNodes) {
          const sym = checker.getSymbolAtLocation(nameNode);
          if (sym && sym.name) symbols.push(sym);
        }
        if (symbols.length > 0) checker.__prefetchTypesOfSymbols(symbols);
      }
    }
  }
  const locator = packageLocatorFor(modulePath, packageIndex);
  const walk = (node, parentNative, parentName) => {
    if (context.exceeded()) return;
    let symbol = null;
    let family = null;
    let slot = "instance";

    if (node.kind === ts.SyntaxKind.ClassDeclaration
      || node.kind === ts.SyntaxKind.ClassExpression) {
      symbol = node.name ? checker.getSymbolAtLocation(node.name) : null;
      family = "class";
      slot = "static";
    } else if (node.kind === ts.SyntaxKind.InterfaceDeclaration) {
      symbol = checker.getSymbolAtLocation(node.name);
      family = "interface";
    } else if (node.kind === ts.SyntaxKind.TypeAliasDeclaration) {
      symbol = checker.getSymbolAtLocation(node.name);
      family = "type-alias";
    } else if (node.kind === ts.SyntaxKind.EnumDeclaration) {
      symbol = checker.getSymbolAtLocation(node.name);
      family = "enum";
    } else if (node.kind === ts.SyntaxKind.FunctionDeclaration) {
      symbol = node.name ? checker.getSymbolAtLocation(node.name) : null;
      family = "function";
      // Overloads share one declaration node chain; the checker merges
      // them into one symbol whose declarations list every overload plus
      // the implementation. They are stored as ONE native symbol with
      // the whole ordered signature set (§4, no per-overload duplicates).
    } else if (node.kind === ts.SyntaxKind.VariableDeclaration
      || node.kind === ts.SyntaxKind.PropertySignature
      || node.kind === ts.SyntaxKind.PropertyDeclaration) {
      const nameNode = node.name;
      if (nameNode && nameNode.kind === ts.SyntaxKind.Identifier) {
        symbol = checker.getSymbolAtLocation(nameNode);
        family = node.kind === ts.SyntaxKind.PropertySignature || node.kind === ts.SyntaxKind.PropertyDeclaration
          ? "property"
          : "variable";
        if (node.kind === ts.SyntaxKind.PropertyDeclaration
          && ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static) {
          slot = "static";
        }
      }
    } else if (node.kind === ts.SyntaxKind.MethodDeclaration
      || node.kind === ts.SyntaxKind.MethodSignature
      || node.kind === ts.SyntaxKind.GetAccessor
      || node.kind === ts.SyntaxKind.SetAccessor) {
      if (node.name?.kind === ts.SyntaxKind.Identifier) {
        symbol = checker.getSymbolAtLocation(node.name);
        family = "method";
        if (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static) {
          slot = "static";
        }
      }
    }

    if (symbol && symbol.name && family) {
      const qualifiedName = parentName
        ? `${parentName}.${symbol.name}`
        : lexicalQualifiedName(ts, checker, symbol);
      const declaredFamily = declarationFamily(ts, symbol);
      const effectiveFamily = declaredFamily === "symbol" ? family : declaredFamily;
      // Skip shadowed local captures: only declarations that own a
      // lexical parent chain inside this module are indexable.
      const tuple = nativeIdentityTuple({
        locator,
        modulePath,
        qualifiedName,
        family: effectiveFamily,
        slot,
      });
      const native = nativeId(tuple);
      const dedupeKey = `${modulePath}\u0000${native}`;
      if (!seenSymbols.has(dedupeKey)) {
        seenSymbols.add(dedupeKey);
        const start = node.getStart(sourceFile);
        const end = node.getEnd();
        const startLine = sourceFile.getLineAndCharacterOfPosition(start);
        const endLine = sourceFile.getLineAndCharacterOfPosition(end);
        const signature = signatureDigestOfSymbol({ ts, checker, symbol, program: context.program, context });
        const jsdoc = symbol.getDocumentationComment && hasPotentialJsDoc(ts, symbol)
          ? symbol.getDocumentationComment(checker)
            .map((part) => part.text ?? "")
            .join("")
            .slice(0, 256)
          : null;
        index.symbols.push(makeSymbolRow({
          native,
          family: effectiveFamily,
          qualifiedName,
          modulePath,
          line: startLine.line + 1,
          endLine: endLine.line + 1,
          signature,
          isDeclaration,
          slot,
          jsdoc: jsdoc === "" ? null : jsdoc,
          memberOf: parentNative,
        }));
        (context.nativeByDeclaration ??= new Map()).set(node, native);
        // Issue #115 seam: symbol→row identity for framework-provider
        // native joins. Internal only; never serialized.
        (context.symbolRows ??= new Map()).set(symbol, {
          native,
          module: modulePath,
          qualifiedName,
          signature,
          jsdoc: jsdoc === "" ? null : jsdoc,
        });
        parentNative = native;
        parentName = qualifiedName;
      }
    }

    ts.forEachChild(node, (child) => walk(child, parentNative, parentName));
  };
  walk(sourceFile, null, null);
  } finally {
    context.currentModulePath = previousModulePath;
  }
}

function isVueShimFile(hostFileName, context) {
  if (typeof hostFileName !== "string" || !context?.vueShimFiles) return false;
  return context.vueShimFiles.has(hostFileName.split("\\").join("/"));
}

/**
 * Export edges: `getExportsOfModule` per module plus alias chains
 * (`export { x as y }`, `export *`, `export =`) recorded as alias
 * edges, never as duplicate native symbols.
 */
function indexExports({ ts, checker, program, packageIndex, index, context }) {
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile && isEmbeddedLibBase(sourceFile.fileName)) continue;
    if (isVueShimFile(sourceFile.fileName, context)) continue;
    const modulePath = normalizeModulePath(sourceFile.fileName, context);
    if (modulePath === null || isNodeModulesPath(modulePath)) continue;
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    if (!moduleSymbol) continue;
    const locator = packageLocatorFor(modulePath, packageIndex);
    let exports;
    try {
      exports = checker.getExportsOfModule(moduleSymbol);
    } catch {
      continue;
    }
    for (const exported of exports) {
      // getAliasedSymbol is only legal on alias symbols; plain exports
      // resolve to themselves.
      const resolved = (exported.flags & ts.SymbolFlags.Alias)
        ? checker.getAliasedSymbol(exported)
        : exported;
      const targetDeclarations = resolved.declarations ?? [];
      const first = targetDeclarations[0];
      const targetModule = first ? normalizeModulePath(first.getSourceFile().fileName, context) : null;
      const isAlias = exported !== resolved
        && (exported.declarations?.some((declaration) =>
          declaration.kind === ts.SyntaxKind.ExportSpecifier
          || declaration.kind === ts.SyntaxKind.ExportAssignment) ?? false);
      const family = declarationFamily(ts, resolved);
      const tuple = nativeIdentityTuple({
        locator: targetModule ? packageLocatorFor(targetModule, packageIndex) : locator,
        modulePath: targetModule ?? modulePath,
        qualifiedName: lexicalQualifiedName(ts, checker, resolved),
        family,
        slot: "static",
      });
      index.exports.push({
        module: modulePath,
        name: exported.name,
        native: isAlias || targetDeclarations.length === 0 ? null : nativeId(tuple),
        aliasOf: isAlias && targetModule !== null
          ? { module: targetModule, name: resolved.name }
          : null,
        declarationOnly: targetDeclarations.length > 0 && targetDeclarations.every((declaration) => {
          const declarationModule = normalizeModulePath(declaration.getSourceFile().fileName, context);
          return declarationModule === null ? false : isDeclarationFile(declarationModule);
        }),
        star: exported.declarations?.some((declaration) =>
          declaration.kind === ts.SyntaxKind.ExportDeclaration
          && declaration.exportClause?.kind === ts.SyntaxKind.NamespaceExport) ?? false,
      });
    }
  }
}

/**
 * Import and reference graph: import declarations, export declarations,
 * and call targets resolved through the checker. Unresolved modules
 * become external/unknown rows (uncertainty), never guessed targets.
 */
function indexReferences({ ts, checker, program, context, index }) {
  const record = (row) => {
    if (index.references.length < 8192) index.references.push(row);
  };
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile && isEmbeddedLibBase(sourceFile.fileName)) continue;
    if (isVueShimFile(sourceFile.fileName, context)) continue;
    const fromModule = normalizeModulePath(sourceFile.fileName, context);
    if (fromModule === null || isNodeModulesPath(fromModule)) continue;
    const visit = (node) => {
      if (context.exceeded()) return;
      if (node.kind === ts.SyntaxKind.ImportDeclaration
        || node.kind === ts.SyntaxKind.ExportDeclaration
        || node.kind === ts.SyntaxKind.ImportEqualsDeclaration) {
        const moduleSpecifier = node.moduleSpecifier;
        if (moduleSpecifier?.kind === ts.SyntaxKind.StringLiteral) {
          const resolution = program.getResolvedModuleFromModuleSpecifier?.(moduleSpecifier)
            ?? program.getResolvedModule(sourceFile, moduleSpecifier.text);
          if (resolution?.resolvedModule) {
            const toModule = normalizeModulePath(resolution.resolvedModule.resolvedFileName, context);
            const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
            if (toModule !== null) {
              record(makeReference({
                fromModule, toModule, role: 'reference', confidence: 'exact', line,
              }));
            } else {
              record(makeReference({
                fromModule, toModule: null, toExternal: resolution.resolvedModule.resolvedFileName,
                role: 'reference', confidence: 'low', line,
              }));
            }
          } else {
            const position = sourceFile.getLineAndCharacterOfPosition(moduleSpecifier.getStart(sourceFile));
            index.anyUncertainty.push({
              path: fromModule,
              kind: 'unresolved-import',
              detail: moduleSpecifier.text.slice(0, 128),
              line: position.line + 1,
              // Skip the opening quote. The host resolves these UTF-16 columns in its own copy.
              column: position.character + 2,
              width: moduleSpecifier.getWidth(sourceFile) - 2,
            });
          }
        }
      } else if (node.kind === ts.SyntaxKind.CallExpression) {
        const signature = checker.getResolvedSignature(node);
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        if (signature?.declaration) {
          const declarationFile = signature.declaration.getSourceFile();
          const isLib = declarationFile.isDeclarationFile
            && isEmbeddedLibBase(declarationFile.fileName);
          if (isLib) {
            // Standard-library call target: type context, not a project
            // reference row.
            return;
          }
          const toModule = normalizeModulePath(declarationFile.fileName, context);
          if (toModule !== null) {
            record(makeReference({ fromModule, toModule, role: 'call', confidence: 'exact', line }));
          } else {
            record(makeReference({
              fromModule,
              toModule: null,
              toExternal: declarationFile.fileName,
              role: 'call',
              confidence: 'medium',
              line,
            }));
          }
        } else if (node.expression.kind === ts.SyntaxKind.Identifier
          || ts.isPropertyAccessExpression(node.expression)) {
          const target = node.expression.kind === ts.SyntaxKind.Identifier
            ? node.expression.text
            : node.expression.name?.text ?? "dynamic";
          const callee = node.expression.name ?? node.expression;
          const position = sourceFile.getLineAndCharacterOfPosition(callee.getStart(sourceFile));
          const calleeType = checker.getTypeAtLocation(node.expression);
          const isAnyCall = Boolean(
            calleeType
            && (calleeType.flags & ts.TypeFlags.Any)
            && !calleeType.isErrorType?.()
            && calleeType.intrinsicName !== "error",
          );
          index.anyUncertainty.push({
            path: fromModule,
            kind: isAnyCall ? 'any-surface' : 'unresolved-call',
            detail: String(target).slice(0, 64),
            line: position.line + 1,
            column: position.character + 1,
            width: target.length,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
}

/** One outbound reference row. */
function makeReference({ fromModule, fromNative, toModule, toNative, toExternal, role, confidence, line }) {
  return {
    from: fromModule,
    fromNative: fromNative ?? null,
    to: toModule ?? toExternal,
    toNative: toNative ?? null,
    external: toModule === null || toModule === undefined,
    role,
    confidence,
    line,
  };
}

/** Normalize a host source-file name to the logical module path. */
function normalizeModulePath(hostFileName, context) {
  if (typeof hostFileName !== 'string') return null;
  const normalized = hostFileName.split("\\").join("/");
  return context.inventorySet.get(normalized) ?? null;
}


// ---------------------------------------------------------------------------
// 8. Framework and test rule plugins (explicit vocabulary, confidence).
// ---------------------------------------------------------------------------

/**
 * Explicit route rules. A rule matches only when the callee symbol
 * resolves to a declaration in a file the rule's moduleVocabulary
 * names (synthetic authored declarations ship inside the fixture
 * scope), and only with statically known string arguments. Namespace
 * or name similarity alone is never evidence.
 */
const ROUTE_RULES = [
  {
    id: 'route.get-static-v1',
    method: 'get',
    moduleVocabulary: ['router'],
    calleeNames: ['get'],
  },
  {
    id: 'route.post-static-v1',
    method: 'post',
    moduleVocabulary: ['router'],
    calleeNames: ['post'],
  },
];

/**
 * The one explicit test DSL vocabulary of the fixtures: statically
 * imported describe/it/test. Everything else is unknown, never guessed.
 */
const TEST_RULE = {
  id: 'test.describe-it-static-v1',
  calleeNames: new Set(['describe', 'it', 'test']),
  skipNames: new Set(['xdescribe', 'xit', 'xtest']),
};

function staticStringValue(node) {
  if (node?.kind === compilerAst.SyntaxKind.StringLiteral && typeof node.text === 'string') {
    return node.text;
  }
  if (node?.kind === compilerAst.SyntaxKind.NoSubstitutionTemplateLiteral && typeof node.text === 'string') {
    return node.text;
  }
  return null;
}

/**
 * Routes and tests per source file. Every produced row carries the
 * rule id and confidence; dynamic arguments lower confidence to
 * 'low' with an uncertainty record, and unknown wrappers are ignored
 * (never fabricated).
 */
const ROUTE_OR_TEST_CALLEES = new Set([
  ...ROUTE_RULES.flatMap((rule) => rule.calleeNames),
  ...TEST_RULE.calleeNames,
]);

function indexRoutesAndTests({ ts, checker, program, context, index }) {
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile && isEmbeddedLibBase(sourceFile.fileName)) continue;
    if (isVueShimFile(sourceFile.fileName, context)) continue;
    const fromModule = normalizeModulePath(sourceFile.fileName, context);
    if (fromModule === null || isNodeModulesPath(fromModule)) continue;
    const visit = (node) => {
      if (context.exceeded()) return;
      if (node.kind === ts.SyntaxKind.CallExpression) {
        const expression = node.expression;
        const calleeName = expression.kind === ts.SyntaxKind.Identifier
          ? expression.text
          : expression.property?.text ?? null;
        if (calleeName && ROUTE_OR_TEST_CALLEES.has(calleeName)) {
          let calleeSymbol = checker.getSymbolAtLocation(
            expression.kind === ts.SyntaxKind.Identifier ? expression : expression.property ?? expression,
          );
          if (calleeSymbol && calleeSymbol.flags & ts.SymbolFlags.Alias) {
            try {
              calleeSymbol = checker.getAliasedSymbol(calleeSymbol);
            } catch {
              // keep the alias symbol: its own declarations are still rows
            }
          }
          if (calleeSymbol && calleeSymbol.declarations?.length) {
            const declarationFile = normalizeModulePath(
              calleeSymbol.declarations[0].getSourceFile().fileName, context);
            const rule = ROUTE_RULES.find((candidate) =>
              candidate.calleeNames.includes(calleeName)
              && declarationFile !== null
              && candidate.moduleVocabulary.some((vocabulary) => declarationFile.includes(vocabulary)));
            if (rule && node.arguments.length >= 2) {
              const pathValue = staticStringValue(node.arguments[0]);
              const handler = node.arguments[1];
              const handlerSymbol = handler && (handler.kind === ts.SyntaxKind.Identifier
                || handler.kind === ts.SyntaxKind.PropertyAccessExpression)
                ? checker.getSymbolAtLocation(handler.kind === ts.SyntaxKind.Identifier ? handler : handler.property)
                : null;
              if (pathValue !== null) {
                index.routes.push({
                  method: rule.method,
                  path: pathValue.slice(0, 256),
                  handler: handlerSymbol?.name ?? null,
                  handlerNative: null,
                  module: fromModule,
                  rule: rule.id,
                  confidence: handlerSymbol ? 'high' : 'medium',
                  provenance: 'rule',
                  line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
                });
              } else {
                index.anyUncertainty.push({
                  path: fromModule,
                  kind: 'dynamic-route',
                  detail: rule.id,
                  line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
                });
              }
            }
            // Tests: describe/it/test imported from the known DSL.
            if (TEST_RULE.calleeNames.has(calleeName) && declarationFile !== null) {
              const nameArgument = node.arguments[0];
              const nameValue = staticStringValue(nameArgument);
              const callback = node.arguments.find((argument) =>
                argument.kind === ts.SyntaxKind.ArrowFunction
                || argument.kind === ts.SyntaxKind.FunctionExpression);
              if (nameValue !== null) {
                index.tests.push({
                  path: fromModule,
                  name: nameValue.slice(0, 256),
                  suite: null,
                  rule: TEST_RULE.id,
                  confidence: 'high',
                  line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
                });
                if (callback) {
                  // Referenced callables inside the callback are test-body
                  // candidates with provenance, not verified behavior.
                  const walk = (inner) => {
                    if (inner.kind === ts.SyntaxKind.CallExpression) {
                      const innerExpression = inner.expression;
                      const innerSymbol = checker.getSymbolAtLocation(
                        innerExpression.kind === ts.SyntaxKind.Identifier
                          ? innerExpression
                          : innerExpression.property ?? innerExpression);
                      if (innerSymbol && innerSymbol.declarations?.length) {
                        const targetModule = normalizeModulePath(
                          innerSymbol.declarations[0].getSourceFile().fileName, context);
                        if (targetModule !== null) {
                          index.references.push(makeReference({
                            fromModule,
                            toModule: targetModule,
                            role: 'call',
                            confidence: 'medium',
                            line: sourceFile.getLineAndCharacterOfPosition(inner.getStart(sourceFile)).line + 1,
                          }));
                        }
                      }
                    }
                    ts.forEachChild(inner, walk);
                  };
                  ts.forEachChild(callback, walk);
                }
              } else {
                index.anyUncertainty.push({
                  path: fromModule,
                  kind: 'dynamic-test-name',
                  detail: calleeName,
                  line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
                });
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
}


// ---------------------------------------------------------------------------
// 9. Diagnostics and uncertainty collection.
// ---------------------------------------------------------------------------

/**
 * Collect compiler diagnostics (config, syntactic, semantic, global)
 * plus explicit uncertainty records: any-typed binding surfaces,
 * unresolved imports, dynamic calls, and unsupported type remainders.
 * skipLibCheck never suppresses project diagnostics (library files are
 * filtered by location, not by option).
 */
function collectDiagnostics({ ts, program, context, index }) {
  const push = (diagnostic, sourceFile) => {
    if (index.diagnostics.length >= MAX_DIAGNOSTICS) return;
    const file = diagnostic.file ?? sourceFile;
    if (file && isVueShimFile(file.fileName, context)) return;
    const path = file ? normalizeModulePath(file.fileName, context) : null;
    if (file && (path === null || isNodeModulesPath(path))) return; // library-internal diagnostics stay out
    const position = file && diagnostic.start !== undefined
      ? file.getLineAndCharacterOfPosition(diagnostic.start)
      : null;
    index.diagnostics.push({
      code: String(diagnostic.code),
      severity: diagnostic.category === ts.DiagnosticCategory.Error ? 'error'
        : diagnostic.category === ts.DiagnosticCategory.Warning ? 'warning' : 'suggestion',
      path,
      line: position ? position.line + 1 : null,
      ...(position && diagnostic.length > 0 ? {column: position.character + 1, width: diagnostic.length} : {}),
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ').slice(0, 256),
    });
  };
  for (const diagnostic of program.getConfigFileParsingDiagnostics()) push(diagnostic);
  for (const diagnostic of program.getOptionsDiagnostics()) push(diagnostic);
  for (const diagnostic of program.getGlobalDiagnostics()) push(diagnostic);
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile && isEmbeddedLibBase(sourceFile.fileName)) continue;
    if (isVueShimFile(sourceFile.fileName, context)) continue;
    for (const diagnostic of program.getSyntacticDiagnostics(sourceFile)) push(diagnostic, sourceFile);
    for (const diagnostic of program.getSemanticDiagnostics(sourceFile)) push(diagnostic, sourceFile);
  }
}

/**
 * The any/unknown binding-surface walk: exported symbols whose declared
 * or inferred type contains any/unknown contamination. This is
 * uncertainty evidence; it never blocks the index, but it is never
 * reported as verified either.
 */
function collectAnySurfaces({ ts, checker, program, context, index }) {
  const rootAnyCache = new WeakMap();
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile && isEmbeddedLibBase(sourceFile.fileName)) continue;
    if (isVueShimFile(sourceFile.fileName, context)) continue;
    const fromModule = normalizeModulePath(sourceFile.fileName, context);
    if (fromModule === null || isNodeModulesPath(fromModule)) continue;
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    if (!moduleSymbol) continue;
    let exports;
    try {
      exports = checker.getExportsOfModule(moduleSymbol);
    } catch {
      continue;
    }
    if (checker.__prefetchTypesOfSymbols) {
      const valueExports = [];
      for (const exported of exports) {
        if (!(exported.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias))) {
          valueExports.push(exported);
        }
      }
      if (valueExports.length > 0) checker.__prefetchTypesOfSymbols(valueExports);
    }
    for (const exported of exports) {
      if (index.anyUncertainty.length >= MAX_DIAGNOSTICS) return;
      // Type-only symbols (interfaces, type aliases) have no value type:
      // the value-side lookup reports `any`, which would fabricate
      // uncertainty. Their declared type carries the real shape.
      const type = exported.flags & ts.SymbolFlags.Interface
        || exported.flags & ts.SymbolFlags.TypeAlias
        ? checker.getDeclaredTypeOfSymbol(exported)
        : (checker.getTypeOfSymbol(exported) ?? checker.getTypeOfSymbolAtLocation(exported, sourceFile));
      let contamination;
      if (type && typeof type === "object" && rootAnyCache.has(type)) {
        contamination = rootAnyCache.get(type);
      } else {
        contamination = typeContainsAny(ts, checker, type, new Set(), 0);
        if (type && typeof type === "object") rootAnyCache.set(type, contamination);
      }
      if (contamination) {
        index.anyUncertainty.push({
          path: fromModule,
          kind: 'any-surface',
          detail: exported.name.slice(0, 64),
          line: exported.declarations?.[0]
            ? sourceFile.getLineAndCharacterOfPosition(exported.declarations[0].getStart(sourceFile)).line + 1
            : null,
        });
      }
    }
  }
}

/**
 * Whether one type (or anything reachable from it — object members, call
 * and construct signatures with their return types, type arguments)
 * contains `any`/`unknown` contamination (issue #44 fix F-3).
 *
 * Walks through the CHECKER — `getPropertiesOfType` + `getTypeOfSymbol`
 * for members and `getSignaturesOfType`/`getReturnTypeOfSignature` for
 * callables — because the raw type object never populates member types
 * itself. Bounded: depth ≤ 6 and a visited-type-id set keeps recursion
 * cycle-safe; the fanout is additionally capped so pathological types
 * cannot blow the scan budget.
 */
function typeContainsAny(ts, checker, type, seen, depth) {
  if (!type || depth > 6) return false;
  if (typeof type.id === 'number') {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
  }
  const flags = type.flags;
  if (flags & ts.TypeFlags.Any) return true;
  if (flags & ts.TypeFlags.Unknown) return true;
  if (flags & (ts.TypeFlags.Union | ts.TypeFlags.Intersection)) {
    return (type.types ?? []).some((member) => typeContainsAny(ts, checker, member, seen, depth + 1));
  }
  if (flags & ts.TypeFlags.Object) {
    // Generic type arguments (e.g. the `any` inside `Promise<any>`).
    if ((type.typeArguments ?? []).some((argument) => typeContainsAny(ts, checker, argument, seen, depth + 1))) {
      return true;
    }
    // Callable surfaces: call/construct signatures and their return
    // types (e.g. `() => Promise<any>`).
    const signatures = [
      ...checker.getSignaturesOfType(type, ts.SignatureKind.Call),
      ...checker.getSignaturesOfType(type, ts.SignatureKind.Construct),
    ].slice(0, 32);
    if (signatures.length > 0 && checker.__prefetchTypesOfSymbols) {
      const params = [];
      for (const signature of signatures) {
        for (const parameter of (signature.parameters ?? []).slice(0, 32)) params.push(parameter);
      }
      if (params.length > 1) checker.__prefetchTypesOfSymbols(params);
    }
    if (signatures.some((signature) =>
      typeContainsAny(ts, checker, checker.getReturnTypeOfSignature(signature), seen, depth + 1)
      || (signature.parameters ?? []).slice(0, 32).some((parameter) =>
        typeContainsAny(ts, checker, checker.getTypeOfSymbol(parameter), seen, depth + 1)))) {
      return true;
    }
    // Declared members via the checker (e.g. `{ nested: { value: any } }`).
    const members = checker.getPropertiesOfType(type).slice(0, 64);
    if (members.length > 1 && checker.__prefetchTypesOfSymbols) {
      checker.__prefetchTypesOfSymbols(members);
    }
    return members.some((member) =>
      typeContainsAny(ts, checker, checker.getTypeOfSymbol(member), seen, depth + 1));
  }
  return false;
}
// ---------------------------------------------------------------------------
// 10. The scan pipeline and the internal incremental session.
// ---------------------------------------------------------------------------

/**
 * Run one full scan over a validated read view. The trusted execution
 * context provides the permitted project root; every read goes through
 * the kernel read view (scope/exclusion/link/byte-budget checks).
 */
function runScan(options) {
  try { return runScanImpl(options); }
  finally { vendoredTs()?.close?.(); }
}

function runScanImpl({ profile, readView, permittedProjectRoot, limits, frameworks = [] }) {
  let programOptions = null;
  const ts = assertCompilerAvailable();
  const compilerMeta = {
    typescript: vendoredTs().version,
    embedded: true,
  };
  const roots = readView.roots;
  const inventory = enumerateInventory(permittedProjectRoot, roots, profile);
  // The compiler probes inputs repeatedly. Charge the staged immutable bytes
  // once per logical file while enforcing provider-specific caps on cache hits.
  const cache = new Map();
  const budget = {files: Math.min(limits?.files ?? MAX_SCAN_FILES, MAX_SCAN_FILES),
    bytes: Math.min(limits?.bytes ?? MAX_SCAN_SOURCE_BYTES, MAX_SCAN_SOURCE_BYTES)};
  const total = inventory.files.reduce((sum, file) => sum + file.size, 0);
  if (total > budget.bytes) {
    const error = new RequestRefusal("scan-source-budget", "scan source byte limit exceeded");
    error.bound = {found: total, limit: budget.bytes};
    throw error;
  }
  if (inventory.files.length > budget.files) throw new RequestRefusal("scan-inventory-bound", "scan file count exceeded");
  const readBytes = (path, perCall) => {
    if (!cache.has(path)) cache.set(path, readView.readFile(path, budget));
    const bytes = cache.get(path);
    if (perCall && ((perCall.files ?? 1) < 1 || bytes.length > perCall.bytes)) {
      throw new RequestRefusal("read-denied", "per-file limit exceeded");
    }
    return bytes;
  };
  const manifest = buildInputManifest(inventory, readBytes);
  const diagnostics = [];
  const { packages, projects, packageByRoot } = discoverPackagesAndProjects(
    manifest, readBytes, ts, diagnostics);
  const packageIndex = new Map(packages.map((pkg) => [pkg.root, pkg]));
  const index = emptyIndex(compilerMeta);
  index.packages = packages;
  index.projects = projects.map(({ configPath, directory, references, extendsChain, digest }) => ({
    configPath, directory, references, extendsChain, digest,
  }));
  index.diagnostics = diagnostics;

  // The host answers only from this inventory plus the embedded libs.
  const inventorySet = buildInventorySet(manifest);
  // Issue #5: explicit Vue SFC script frontend — parses `.vue` files under
  // readRoots/exclusions without executing code, maps virtual script inputs
  // back to the real `.vue` path with 1-to-1 line/column alignment, and keeps
  // `<template>` explicitly unassessed.
  const vueVirtualFiles = new Map();
  const vueShimFiles = new Set();
  const vueProjections = new Map();
  const vueRecords = [];
  for (const file of manifest.sourceFiles) {
    if (!isVueFile(file.path) || isNodeModulesPath(file.path)) continue;
    const projection = projectVueSfc(readBytes(file.path).toString("utf8"), file.path, compilerAst);
    vueProjections.set(file.path, projection);
    vueRecords.push({
      path: projection.path,
      digest: file.digest,
      status: projection.status,
      hasScript: projection.hasScript,
      hasScriptSetup: projection.hasScriptSetup,
      scriptLang: projection.scriptLang,
      hasTemplate: projection.hasTemplate,
      templateLine: projection.templateLine,
      templateAssessed: false,
      styleCount: projection.styleCount,
      customBlocks: projection.customBlocks,
    });
    for (const err of projection.errors) {
      if (index.diagnostics.length < MAX_DIAGNOSTICS) {
        index.diagnostics.push({
          code: err.code,
          severity: "error",
          path: err.path,
          line: err.line,
          column: err.column,
          width: err.width,
          message: err.message.slice(0, 256),
        });
      }
    }
    for (const row of projection.uncertainty) {
      if (index.anyUncertainty.length < MAX_DIAGNOSTICS) {
        index.anyUncertainty.push(row);
      }
    }
    if (projection.virtualPath && projection.virtualText !== null) {
      vueVirtualFiles.set(projection.virtualPath, { text: projection.virtualText, originalPath: file.path, isShim: false });
      vueVirtualFiles.set(projection.virtualHostPath, { text: projection.virtualText, originalPath: file.path, isShim: false });
      inventorySet.set(projection.virtualPath, file.path);
      inventorySet.set(projection.virtualHostPath, file.path);
    }
    if (projection.shimPath && projection.shimText !== null && !inventorySet.has(projection.shimPath)) {
      vueVirtualFiles.set(projection.shimPath, { text: projection.shimText, originalPath: file.path, isShim: true });
      vueVirtualFiles.set(projection.shimHostPath, { text: projection.shimText, originalPath: file.path, isShim: true });
      inventorySet.set(projection.shimPath, file.path);
      inventorySet.set(projection.shimHostPath, file.path);
      vueShimFiles.add(projection.shimPath);
      vueShimFiles.add(projection.shimHostPath);
    }
  }
  const hasVue = vueRecords.length > 0;
  if (hasVue) {
    index.compiler = { ...index.compiler, vueSfcFrontend: VUE_SFC_FRONTEND };
    index.vue = { frontend: VUE_SFC_FRONTEND, files: vueRecords };
  }
  // Issue #116: the upstream Drizzle declaration closure is offered to
  // the program only under the verified-pin policy — every consumer
  // manifest that declares drizzle-orm must pin the exact supported
  // release, or the declarations are NOT attached (imports stay
  // unresolved uncertainty) and the decision is recorded.
  const drizzleClosure = embeddedDrizzleDeclarations();
  const drizzleAttachment = resolveDrizzleAttachment(manifest, readBytes, drizzleClosure);
  const drizzleDepsMap = drizzleAttachment.attached ? drizzleClosure.files : null;
  const effectiveLibMap = hasVue
    ? new Map([...embeddedLibFiles(), [VUE_SFC_MACROS_LIB_NAME, VUE_SFC_MACROS_LIB_TEXT]])
    : embeddedLibFiles();
  const { host, denied } = createRestrictedHost({
    ts,
    inventorySet,
    readBytes,
    libMap: effectiveLibMap,
    depsMap: drizzleDepsMap,
    virtualFiles: hasVue ? vueVirtualFiles : null,
  });
  const context = {
    inventorySet,
    vueShimFiles: hasVue ? vueShimFiles : null,
    program: null,
    exceeded: () => false,
  };
  // Framework-provider seams (issue #115): symbol→row identity for
  // native binding joins, module-path normalization, and the bounded
  // paths of declared endpoint-contract data files. Internal only —
  // none of this changes the generic index bytes.
  context.symbolRows = new Map();
  context.normalizeModulePath = (fileName) => normalizeModulePath(fileName, context);
  context.endpointContractPaths = manifest.sourceFiles
    .concat(manifest.otherFiles)
    .map((file) => file.path)
    .filter((path) => path === "lekalo/endpoints.json" || path.endsWith("/lekalo/endpoints.json"))
    .sort((a, b) => utf8Compare(a, b));

  const defaults = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: false,
    allowJs: false,
    ...(hasVue ? { allowArbitraryExtensions: true } : {}),
  };
  const drizzlePaths = drizzleAttachment.attached ? drizzleClosureMapping(drizzleClosure) : {};
  if (!drizzlePaths) throw new RequestRefusal("drizzle-closure", "the embedded drizzle closure misses a supported subpath");
  const plans = [];
  const configured = new Set();
  function addPlan(configPath, fileNames, parsedOptions, directory = null) {
    const options = {
      ...defaults,
      ...parsedOptions,
      ...(hasVue ? { allowArbitraryExtensions: true } : {}),
      noEmit: true,
      disableSourceOfProjectReferenceRedirect: true,
    };
    if (drizzleAttachment.attached) options.paths = {...drizzlePaths, ...options.paths};
    const roots = new Set(fileNames);
    for (const root of roots) configured.add(root);
    plans.push({configPath, directory, roots, options});
  }
  for (const project of projects) {
    const parsed = ts.parseJsonConfigFileContent(project.raw, host, `/lekalo/project/${project.directory}`,
      undefined, `/lekalo/project/${project.configPath}`);
    addPlan(project.configPath, parsed.fileNames, parsed.options, project.directory);
    for (const diagnostic of parsed.errors) {
      if (index.diagnostics.length < MAX_DIAGNOSTICS) {
        index.diagnostics.push({
          code: String(diagnostic.code),
          severity: "error",
          path: project.configPath,
          line: null,
          message: ts.flattenDiagnosticMessageText(diagnostic.messageText, " ").slice(0, 256),
        });
      }
    }
  }
  if (hasVue) {
    // Attach each projected Vue virtual script file to the deepest matching
    // configured TS project so it inherits that project's compilerOptions
    // (`paths`, `strict`, `jsx`, etc.) while honoring readRoots/exclusions.
    for (const [vuePath, projection] of vueProjections) {
      if (!projection.virtualHostPath) continue;
      let bestPlan = null;
      for (const plan of plans) {
        if (!plan.configPath) continue;
        const dir = plan.directory;
        const inDir = dir === "." || vuePath === dir || vuePath.startsWith(`${dir}/`);
        if (!inDir) continue;
        const planProject = projects.find((p) => p.configPath === plan.configPath);
        if (Array.isArray(planProject?.raw?.files) && planProject.raw.files.length === 0 && !planProject.raw.include) {
          continue;
        }
        if (bestPlan === null
          || (dir === "." ? 0 : dir.length) > (bestPlan.directory === "." ? 0 : bestPlan.directory.length)) {
          bestPlan = plan;
        }
      }
      if (bestPlan) {
        bestPlan.roots.add(projection.virtualHostPath);
        configured.add(projection.virtualHostPath);
      }
    }
  }
  const unconfigured = manifest.sourceFiles
    .filter(file => !isNodeModulesPath(file.path))
    .map(file => {
      if (isVueFile(file.path)) {
        return vueProjections.get(file.path)?.virtualHostPath ?? null;
      }
      return `/lekalo/project/${file.path}`;
    })
    .filter(path => path !== null && !configured.has(path));
  if (unconfigured.length || !plans.length) addPlan(null, unconfigured, {});
  if (hasVue) {
    for (const plan of plans) {
      if ([...plan.roots].some((root) => vueVirtualFiles.has(root))) {
        plan.roots.add(VUE_SFC_MACROS_LIB_PATH);
      }
    }
  }
  programOptions = plans.length === 1 ? plans[0].options
    : plans.map(({configPath, options}) => ({configPath, options}));
  const active = plans.filter(plan => plan.roots.size).sort((a, b) =>
    (b.configPath?.split("/").length ?? 0) - (a.configPath?.split("/").length ?? 0));
  if (!active.length) return finalizeScan(index, manifest, profile, readView, programOptions);
  for (const plan of active) {
    plan.program = ts.createProgram({rootNames: [...plan.roots], options: plan.options, host});
    collectDiagnostics({ts, program: plan.program, context, index});
  }
  index.diagnostics = [...new Map(index.diagnostics.map(row => [canonicalText(row), row])).values()];
  const program = workspaceProgram(active);
  context.program = program;
  const checker = program.getTypeChecker();

  // Module walk: every inventory source file gets symbols + exports.
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile && isEmbeddedLibBase(sourceFile.fileName)) continue;
    if (isVueShimFile(sourceFile.fileName, context)) continue;
    const modulePath = normalizeModulePath(sourceFile.fileName, context);
    if (modulePath === null || isNodeModulesPath(modulePath)) continue;
    indexSourceFile({
      ts, checker, sourceFile, modulePath, packageIndex, index, context,
    });
  }
  indexExports({ ts, checker, program, packageIndex, index, context });
  indexReferences({ ts, checker, program, context, index });
  indexRoutesAndTests({ ts, checker, program, context, index });
  collectAnySurfaces({ ts, checker, program, context, index });

  // Framework providers (issue #115): strictly policy-gated. With no
  // policy (or none enabling a provider) nothing runs and the index is
  // byte-identical to a Hono-unaware scan.
  if (frameworks.includes(HONO_PROVIDER_ID)) {
    const hono = scanHonoProvider({
      adapterVersion: ADAPTER_VERSION,
      ts,
      checker,
      program,
      context,
      index,
      revision: profile.provenance?.revision ?? null,
      readDataFile: (logicalPath, bound) => readBytes(logicalPath, {
        files: 1,
        bytes: bound ?? 64 * 1024,
      }),
    });
    index.frameworks = {
      [HONO_PROVIDER_ID]: {
        provider: hono.provider,
        records: hono.records,
        uncertainty: hono.uncertainty,
      },
    };
    for (const row of hono.uncertainty) {
      if (index.anyUncertainty.length < 8192) index.anyUncertainty.push(row);
    }
  }

  // Issue #116: Drizzle ORM evidence extraction (schema, relations,
  // queries, transactions, migrations, scope, bindings). Read-only
  // compiler pass over the same program; appends `index.drizzle`.
  const drizzleBindingsInput = readOptionalProjectInput(
    manifest, readBytes, "drizzle.bindings.json",
  );
  const drizzleProjectionInput = readOptionalProjectInput(
    manifest, readBytes, "drizzle.projection.json", { json: true },
  );
  attachDrizzleEvidence({
    ts, checker, program, context, index,
    drizzleAttachment, drizzleClosure,
    manifest, readBytes,
    drizzleBindingsInput,
    drizzleProjectionInput,
  });

  // Host denial notes stay internal: the restricted host serves only the
  // enumerated inventory and the embedded libraries, so any denial is a
  // resolution probe of a candidate spelling that is not part of the
  // project. Failed resolutions surface as unresolved-import/call
  // uncertainty above; probing noise never becomes scan uncertainty.

  return finalizeScan(index, manifest, profile, readView, programOptions);
}

function normalizeUnknownPath(hostName) {
  const normalized = hostName.split("\\").join("/");
  return normalized.startsWith("/lekalo/project/")
    ? normalized.slice("/lekalo/project/".length)
    : normalized;
}

/**
 * Read one optional project-root input (issue #116 owner-supplied
 * binding/projection files) through the read view. A missing file is a
 * plain absence (`reason: "absent"`); an unreadable or non-decodable
 * file carries its failure reason (`unreadable:<code>` /
 * `invalid-json`) so callers can report invalid inputs as invalid —
 * never mislabeled as missing (issue #116 fix round).
 */
function readOptionalProjectInput(manifest, readBytes, path, { json = false } = {}) {
  const allFiles = [
    ...manifest.sourceFiles, ...manifest.configFiles,
    ...manifest.packageFiles, ...manifest.otherFiles,
  ];
  const entry = allFiles.find((file) => file.path === path);
  if (entry === undefined) return { value: null, path: null, reason: "absent" };
  let text;
  try {
    text = readBytes(path).toString("utf8");
  } catch (error) {
    return {
      value: null,
      path,
      reason: `unreadable:${String(error?.code ?? error?.name ?? "error").slice(0, 32)}`,
    };
  }
  if (!json) return { value: text, path, reason: null };
  try {
    return { value: JSON.parse(text), path, reason: null };
  } catch {
    return { value: null, path, reason: "invalid-json" };
  }
}

/** Deterministic finalization: manifest, digests, canonical order. */
function finalizeScan(index, manifest, profile, readView, programOptions) {
  index.inputManifest = {
    sourceFiles: manifest.sourceFiles.length,
    configFiles: manifest.configFiles.length,
    packageFiles: manifest.packageFiles.length,
    otherFiles: manifest.otherFiles.length,
    totalBytes: manifest.totalBytes,
    files: [...manifest.sourceFiles, ...manifest.configFiles, ...manifest.packageFiles],
  };
  index.readCounters = {
    filesRead: manifest.sourceFiles.length + manifest.configFiles.length
      + manifest.packageFiles.length + manifest.otherFiles.length,
    bytesRead: manifest.totalBytes,
  };
  index.profileDigest = sha256Hex(canonicalText({
    id: profile.id,
    readRoots: profile.readRoots.map((root) => ({ ...root })),
  }));
  index.programOptions = programOptions === null ? null : canonicalText(programOptions);
  sortIndex(index);
  return index;
}

/**
 * The scan session (plan §5/§6 — honestly scoped, see below).
 *
 * This is a DETERMINISTIC RE-SCAN PARITY CHECKER, not an incremental
 * compiler session. Every `scan()` runs the full cold pipeline; the
 * session only records the content-digest key of the previous input
 * manifest so callers can tell a warm (unchanged-inputs) run from a
 * cold one. No Program, no `oldProgram`, no module-resolution cache,
 * and no dependency/reverse-dependency graph is retained — true
 * incremental reuse was deferred: the process boundary (a fresh child
 * per exchange) and the read-only scan (no writable cache) make a
 * parent-owned cache transport a separately designed acceptance item,
 * and shipping a fake retained-Program claim would be worse than an
 * honest full re-scan. The correctness property this delivers —
 * identical inputs produce byte-identical indexes, any edit produces a
 * new manifest key — is the parity contract the tests assert.
 */
export class ScannerSession {
  constructor() {
    this.retain = null;
    this.scans = 0;
  }

  /**
   * One scan; records warm/cold reuse status against the retained key
   * (the digest of the complete input manifest).
   */
  scan(options) {
    this.scans += 1;
    const index = runScan(options);
    const key = sha256Hex(canonicalText(index.inputManifest));
    const result = { index, key, warm: this.retain?.key === key };
    this.retain = { key, index };
    return result;
  }
}

export {
  assertCompilerAvailable,
  buildInputManifest,
  enumerateInventory,
  nativeId,
  nativeIdentityTuple,
  runScan,
  signatureDigest,
  signatureGraphOfSymbol,
  sortIndex,
  SUPPORTED_KIND_WIRE,
  IDENTITY_DOMAIN,
  SIGNATURE_DOMAIN,
};


/**
 * The production extension entry point wired into the bundle descriptor:
 * translate one kernel dispatch context into a scanner run and the
 * closed internal outcome envelope. The semantic id proposals use the
 * package-scoped qualified name; every confidence is honest and
 * uncertainty in the index never becomes a fabricated success.
 */
function scanDiagnostics(index) {
  const rows = [
    ...index.anyUncertainty.filter(row => row.kind !== "any-surface").map(row => ({
      ...row, reason: ({"unresolved-import": "scan-unresolved-import",
        "reference-evidence-overflow": "scan-reference-budget"})[row.kind] ?? "scan-uncertain-symbol",
    })),
    ...index.diagnostics.filter(row => row.severity === "error").map(row => ({
      ...row, reason: ["2307", "2882"].includes(row.code) ? "scan-unresolved-import" : "scan-compiler-error",
    })),
  ];
  rows.sort((a, b) => Number(b.reason === "scan-unresolved-import") - Number(a.reason === "scan-unresolved-import")
    || utf8Compare(a.path ?? "", b.path ?? "") || (a.line ?? 0) - (b.line ?? 0));
  return rows.length ? rows.slice(0, 8) : [{reason: "scan-uncertain-symbol"}];
}

export function scanOperation(context) {
  const { operation, profile, readView, cancellation, limits } = context;
  if (operation !== "scan") {
    return { state: "unsupported", diagnostics: [{ reason: "scan-only-extension" }] };
  }
  const permittedProjectRoot = readView.permittedProjectRoot;
  if (typeof permittedProjectRoot !== "string" || permittedProjectRoot === "") {
    return { state: "failed", diagnostics: [{ reason: "root-context-missing" }] };
  }
  // Issue #115: framework-provider enablement comes only from the
  // trusted launch policy (or the in-process option); the closed wire
  // request can never enable one.
  const frameworkPolicy = context.frameworkPolicy ?? null;
  const frameworks = enabledFrameworkProviders(frameworkPolicy);
  let index;
  try {
    index = runScan({ profile, readView, permittedProjectRoot, limits, frameworks });
  } catch (error) {
    if (cancellation?.cancelled) {
      return { state: "failed", diagnostics: [{ reason: "cancelled" }] };
    }
    return {
      state: "failed",
      diagnostics: [{ reason: String(error?.code ?? "scan-failed").slice(0, 64), bound: error?.bound }],
    };
  }
  if (cancellation?.cancelled) {
    return { state: "failed", diagnostics: [{ reason: "cancelled" }] };
  }
  if (index.state !== "complete") {
    return { state: "partial", diagnostics: scanDiagnostics(index) };
  }
  if (["0.9.0", "0.9.1"].includes(context.request?.protocol_version)
    && (index.symbols.some((symbol) => symbol.memberOf !== null) || index.routes.length > 0)) {
    // The ordinary public inventory carries top-level mappings, not
    // nested member definitions or endpoint projections. Never call a
    // projection complete after dropping known unrepresentable facts.
    return { state: "partial", diagnostics: [{ reason: "public-scan-surface-unrepresentable" }] };
  }
  const nativeScan = ["1.1.0", "1.3.1"].includes(context.request?.protocol_version);
  const nativeSymbols = nativeScan ? nativeInventory(index) : [];
  const inventoryBound = nativeScan ? findNativeInventoryBound(nativeSymbols) : null;
  if (inventoryBound) {
    return {
      state: "partial",
      diagnostics: [
        ...(inventoryBound.path ? [{
          reason: "native-inventory-bound",
          path: inventoryBound.path,
          line: inventoryBound.line,
        }] : []),
        {
          reason: "native-inventory-bound",
          bound: { kind: "bound", found: inventoryBound.found, limit: inventoryBound.limit },
        },
      ],
    };
  }
  if (nativeScan && (index.routes.length > 0 || !validNativeSymbols(nativeSymbols, p => typeof p === "string" && p.length <= 512 && !p.startsWith("/") && !p.includes("\\") && !p.split("/").some(s => !s || s === "." || s === "..")))) {
    return {state:"partial", diagnostics:[{reason:"native-inventory-unrepresentable"}]};
  }
  const nativeRoots = groupNativeRoots(nativeSymbols);
  const filesByPath = new Map(index.inputManifest.files.map(file => [file.path, file]));
  const referencesByModule = new Map();
  for (const row of index.references) {
    if (!referencesByModule.has(row.from)) referencesByModule.set(row.from, []);
    referencesByModule.get(row.from).push({
      target: moduleSemanticAnchor(row.to, index), role: row.role, confidence: row.confidence,
    });
  }
  const entries = [];
  // Issue #47 (plan S8): native tests claiming a scenario identity via
  // the `lekalo:<id>` title convention ride the FIRST top-level symbol
  // entry of their module as the bounded `t` member (the observed scan
  // contract's native-test slot). The join with scenario bindings
  // happens in the scenario verify; here we only record what was found.
  const lekaloIdsByModule = lekaloTestIdsByModule(index.tests);
  // Dropped claims (the bounded t budget) surface as scan uncertainty —
  // a subsequent binding-missing stays honest but is no longer opaque
  // (review F-5).
  for (const module of lekaloIdsByModule.truncated) {
    index.anyUncertainty.push({
      path: module,
      kind: "test-binding-truncated",
      detail: "lekalo-id-budget",
      line: null,
    });
  }
  const moduleSeen = new Set();
  for (const symbol of index.symbols) {
    if (symbol.memberOf !== null) continue; // members ride their owner
    // The closed evidence slot holds eight rows. Losing further rows
    // cannot qualify as a complete public scan.
    const references = referencesByModule.get(symbol.module) ?? [];
    if (references.length > (nativeScan ? 256 : 8)) {
      index.anyUncertainty.push({path: symbol.module, kind: "reference-evidence-overflow", detail: "wire-reference-bound", line: symbol.line});
    }
    const detail = {
      s: semanticProposalFor(symbol, index),
      n: symbol.native,
      l: symbol.line,
      q: symbol.declarationOnly ? "low" : "medium",
    };
    if (!moduleSeen.has(symbol.module)) {
      moduleSeen.add(symbol.module);
      // Review F-2: the wire scan operation crashed on any project with
      // `lekalo:`-titled tests — the grouped claims were consulted as the
      // Map itself instead of the `{ byModule, truncated }` wrapper the
      // helper returns, so the observed `t` slot (and with it the whole
      // checked-binding join chain) was unreachable through the wire.
      const ids = lekaloIdsByModule.byModule.get(symbol.module);
      if (ids) {
        detail.t = `${symbol.module}#${ids.map((id) => `lekalo:${id}`).join(",")}`;
      }
    }
    const evidence = {};
    if (symbol.signature !== null) evidence.signature = symbol.signature;
    if (nativeScan || references.length) evidence.references = nativeScan ? references : references.slice(0, 8);
    if (nativeScan) {
      const members = nativeRoots.get(symbol.native) ?? [];
      if (members.length > MAX_NATIVE_SUBTREE) {
        return {
          state: "partial",
          diagnostics: [
            { reason: "native-inventory-bound", path: symbol.module, line: symbol.line },
            { reason: "native-inventory-bound", bound: { kind: "bound", found: members.length, limit: MAX_NATIVE_SUBTREE } },
          ],
        };
      }
      evidence.native_symbols = members;
    }
    if (nativeScan || ["0.9.0", "0.9.1"].includes(context.request?.protocol_version)) {
      const source = filesByPath.get(symbol.module);
      if (source) evidence.source_digest = `sha256:${source.digest}`;
    }
    const detailText = JSON.stringify(detail);
    const maxDetailLen = !context.request?.protocol_version || ["0.9.0", "0.9.1", "1.1.0", "1.3.1"].includes(context.request.protocol_version) ? 2048 : 128;
    if ([...detailText].length > maxDetailLen) {
      return {
        state: "partial",
        diagnostics: [
          { reason: "native-inventory-bound", path: symbol.module, line: symbol.line },
          { reason: "native-inventory-bound", bound: { kind: "bound", found: [...detailText].length, limit: maxDetailLen } },
        ],
      };
    }
    const hasEvidence = Object.keys(evidence).length > 0;
    if (hasEvidence) {
      const maxEvidenceBytes = nativeScan ? 512 * 1024 : 4096;
      const evidenceBytes = canonicalText(evidence).length;
      if (evidenceBytes > maxEvidenceBytes) {
        return {
          state: "partial",
          diagnostics: [
            { reason: "native-inventory-bound", path: symbol.module, line: symbol.line },
            { reason: "native-inventory-bound", bound: { kind: "bytes", found: evidenceBytes, limit: maxEvidenceBytes } },
          ],
        };
      }
    }
    entries.push({
      path: symbol.module,
      kind: "entity",
      detail: detailText,
      ...(hasEvidence ? {evidence} : {}),
    });
  }
  if (entries.length > MAX_NATIVE_INVENTORY) {
    return {
      state: "partial",
      diagnostics: [
        { reason: "native-inventory-bound", path: entries[MAX_NATIVE_INVENTORY]?.path ?? entries[0]?.path, line: 0 },
        { reason: "native-inventory-bound", bound: { kind: "bound", found: entries.length, limit: MAX_NATIVE_INVENTORY } },
      ],
    };
  }
  // Review R-4: a claiming module with no top-level symbol has no
  // carrier for its `t` slot, so its claims would silently never reach
  // the observed index (a downstream binding-missing, honest but
  // opaque). Surface the carrier absence as scan uncertainty — the same
  // honesty rule as the clipped-claim path above.
  for (const absent of lekaloCarrierlessModules(lekaloIdsByModule.byModule, moduleSeen)) {
    index.anyUncertainty.push({
      path: absent.path,
      kind: "test-binding-carrier-absent",
      detail: absent.detail,
      line: null,
    });
  }
  const errorCount = index.diagnostics.filter((d) => d.severity === "error").length;
  const counts = {
    symbols: index.symbols.length,
    exports: index.exports.length,
    references: index.references.length,
    routes: index.routes.length,
    tests: index.tests.length,
    uncertainty: index.anyUncertainty.length,
    errors: errorCount,
  };
  // The framework-provider summary rides the internal outcome evidence
  // (bounded: provider state + counts + digest). Full records stay in
  // the adapter index; the closed wire contract is not extended here.
  const frameworkEvidence = frameworks.length > 0
    ? {
      frameworks: Object.fromEntries(frameworks.map((id) => {
        const family = index.frameworks?.[id];
        return [id, family
          ? {
            state: family.provider.state,
            counts: family.provider.counts,
            digest: family.provider.digest,
            rulesRevision: family.provider.rulesRevision,
          }
          : { state: "unsupported", counts: null, digest: null, rulesRevision: null }];
      })),
    }
    : {};
  // Issue #116: the Drizzle evidence summary rides the internal
  // evidence envelope only (never the wire detail).
  const drizzleSummary = drizzleEvidenceSummary(index.drizzle);
  const internalEvidence = {
    compiler: index.compiler,
    profileDigest: index.profileDigest,
    counts,
    ...frameworkEvidence,
  };
  if (nativeScan) {
    internalEvidence.nativeUncertainty = index.anyUncertainty.filter(r=>r.kind==="any-surface").map(r=>({
      path:r.path,kind:r.kind,detail:r.detail,
      ...(r.line===null?{}:{line:r.line}),
      source_digest:"sha256:"+filesByPath.get(r.path)?.digest,
    })).sort((a,b)=>utf8Compare(a.path,b.path)||utf8Compare(a.kind,b.kind)||utf8Compare(a.detail,b.detail)||(a.line??0)-(b.line??0)||utf8Compare(a.source_digest,b.source_digest));
  }
  if (drizzleSummary !== null) internalEvidence.drizzle = drizzleSummary;
  if (index.anyUncertainty.some(r=>!nativeScan||r.kind!=="any-surface") || errorCount > 0) {
    return {
      state: "partial",
      diagnostics: scanDiagnostics(index),
      evidence: internalEvidence,
    };
  }
  return {
    state: "complete",
    data: { entries, complete: true },
    evidence: internalEvidence,
  };
}

/**
 * The providers enabled by a decoded trusted framework policy. Unknown
 * ids stay in the list as unsupported requests: the run remains
 * generic-only and the response names the unsupported provider instead
 * of silently ignoring the policy.
 */
export function enabledFrameworkProviders(policy) {
  if (!policy || !Array.isArray(policy.providers)) return [];
  const enabled = [];
  for (const entry of policy.providers) {
    if (entry?.state !== "enabled") continue;
    if (typeof entry.id === "string" && entry.id.length > 0 && entry.id.length <= 64) {
      enabled.push(entry.id);
    }
  }
  return enabled;
}

/**
 * The claiming modules whose `lekalo:` ids have no carrier: a module
 * with claims but no top-level symbol never reaches the observed index,
 * so the absence must be surfaced, never dropped silently (review R-4).
 *
 * @param byModule {Map<string, string[]>} the grouped claims
 * @param carried {Set<string>} the modules whose entries were emitted
 * @returns {{ path: string, detail: string }[]}
 */
export function lekaloCarrierlessModules(byModule, carried) {
  const absent = [];
  for (const [module, ids] of byModule ?? []) {
    if (!carried.has(module)) {
      absent.push({ path: module, detail: `lekalo:${ids.join(",")}` });
    }
  }
  return absent;
}

/**
 * The scenario-identity test titles of one scan, grouped by module:
 * bounded to 8 ids per module and 200 name characters per binding (the
 * observed `t` member's own bounds), sorted, deduplicated. Returns
 * `{ byModule, truncated }` — `truncated` names every module whose id
 * list was clipped, so the scanner surfaces dropped claims as scan
 * uncertainty instead of silence (review F-5).
 */
export function lekaloTestIdsByModule(tests) {
  const byModule = new Map();
  const truncated = [];
  for (const test of tests ?? []) {
    if (typeof test?.name !== "string" || typeof test?.path !== "string") continue;
    if (!test.name.startsWith("lekalo:")) continue;
    const id = test.name.slice("lekalo:".length);
    if (id.length === 0 || id.length > 128) continue;
    const bucket = byModule.get(test.path) ?? [];
    if (bucket.includes(id)) continue;
    if (bucket.length >= 8) {
      if (!truncated.includes(test.path)) truncated.push(test.path);
      continue;
    }
    bucket.push(id);
    byModule.set(test.path, bucket);
  }
  for (const [module, ids] of byModule) {
    ids.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    while (ids.map((id) => id.length + 8).reduce((sum, n) => sum + n, 0) > 200) {
      ids.pop();
      if (!truncated.includes(module)) truncated.push(module);
    }
  }
  truncated.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return { byModule, truncated };
}

/** The semantic id proposal of one symbol: package-scoped dotted name. */
function semanticProposalFor(symbol, index) {
  const pkg = owningPackage(symbol.module, index);
  // The observed scan document derives the owning module from the id
  // prefix before the first dot, so the scope token is a sanitized
  // snake_case module id; ambiguity keeps the full proposal in the
  // internal index.
  const scope = (pkg?.name ?? "project")
    .replace(/^@/, "")
    .split(/[\\/._-]+/)
    .filter((part) => /^[a-z0-9]+$/i.test(part))
    .join("_")
    .toLowerCase() || "project";
  const name = symbol.qualifiedName
    .split(".")
    .map((part) => part)
    .join(".");
  return scope + "." + name;
}

/**
 * The stable semantic anchor of one module: the sanitized package scope
 * plus the module path with slashes mapped to dots. Resolvable and
 * deterministic; matches no slashes, so it satisfies the wire grammar.
 */
function moduleSemanticAnchor(modulePath, index) {
  const pkg = owningPackage(modulePath, index);
  const scope = (pkg?.name ?? "project")
    .replace(/^@/, "")
    .split(/[\\/._-]+/)
    .filter((part) => /^[a-z0-9]+$/i.test(part))
    .join("_")
    .toLowerCase() || "project";
  const suffix = modulePath
    .replace(/\.(ts|tsx|mts|cts|d\.ts|d\.mts|d\.cts|vue)$/i, "")
    .split("/")
    .map((part) => part.replace(/^@/, "").replaceAll("@", "_"))
    .filter((part) => part.length > 0)
    .join(".");
  return scope + "." + suffix;
}

function owningPackage(modulePath, index) {
  let best = null;
  for (const candidate of index.packages) {
    if (candidate.root === "." || candidate.root === "" || modulePath === candidate.root || modulePath.startsWith(candidate.root + "/")) {
      if (best === null || candidate.root.length > best.root.length) best = candidate;
    }
  }
  return best;
}
