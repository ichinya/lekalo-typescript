/** TypeScript 7 bridge. All syntax and semantic objects come from the native
 * compiler; the host supplies a closed VFS and owns the compiler process. */
import * as native from './compiler-client.mjs';
import {posix} from 'node:path';

const checkerOwners = new WeakMap();
const logical = name => String(name).replaceAll('\\', '/').replace(/^[a-z]:\/(?=lekalo\/)/i, '/');
const absolute = name => logical(name).startsWith('/') ? logical(name) : `/lekalo/project/${logical(name)}`;
let hostSession = null;

const MODIFIER_FLAG_MAP = new Map([
  [native.ast.SyntaxKind.ExportKeyword, native.ast.ModifierFlags.Export ?? 0],
  [native.ast.SyntaxKind.DeclareKeyword, native.ast.ModifierFlags.Ambient ?? 0],
  [native.ast.SyntaxKind.PublicKeyword, native.ast.ModifierFlags.Public ?? 0],
  [native.ast.SyntaxKind.PrivateKeyword, native.ast.ModifierFlags.Private ?? 0],
  [native.ast.SyntaxKind.ProtectedKeyword, native.ast.ModifierFlags.Protected ?? 0],
  [native.ast.SyntaxKind.StaticKeyword, native.ast.ModifierFlags.Static ?? 0],
  [native.ast.SyntaxKind.ReadonlyKeyword, native.ast.ModifierFlags.Readonly ?? 0],
  [native.ast.SyntaxKind.AbstractKeyword, native.ast.ModifierFlags.Abstract ?? 0],
  [native.ast.SyntaxKind.AsyncKeyword, native.ast.ModifierFlags.Async ?? 0],
  [native.ast.SyntaxKind.DefaultKeyword, native.ast.ModifierFlags.Default ?? 0],
  [native.ast.SyntaxKind.ConstKeyword, native.ast.ModifierFlags.Const ?? 0],
  [native.ast.SyntaxKind.OverrideKeyword, native.ast.ModifierFlags.Override ?? 0],
]);
const OPTIONAL_MODIFIER_FLAG = native.ast.ModifierFlags.Optional ?? 0;

export function configureCompilerSession(argv) {
  const positions = argv.flatMap((value, index) => value === '--lekalo-compiler-session-json' ? [index] : []);
  if (positions.length === 0) return null;
  if (positions.length !== 1) throw new Error('ambiguous compiler session');
  const value = JSON.parse(argv[positions[0] + 1]);
  const resource = native.compilerComponents.resources.find(row => row.platform === `${process.platform}-${process.arch}`);
  if (!resource || Object.keys(value).sort().join(',') !== 'digest,kind,libraries_digest,platform,schema_version,version'
    || value.schema_version !== 'lekalo/compiler-runtime/v1.3.1' || value.kind !== 'typescript-native'
    || value.version !== native.compilerComponents.typescript || value.platform !== resource.platform
    || value.digest !== `sha256:${resource.sha256}` || value.libraries_digest !== `sha256:${native.compilerComponents.standardLibraries.sha256}`) throw new Error('compiler session integrity');
  return hostSession = Object.freeze(value);
}

/** The API factory is injectable for source tests. Production never spawns. */
export function createCompiler(apiFactory = options => {
  if (!hostSession) throw new Error('TypeScript 7 requires the core-supervised runtime bundle');
  return new native.API(options);
}) {
  let api, host = null, sequence = 0;
  const overlay = new Map(), snapshots = [], sourceCache = new Map();
  const key = absolute;
  const fs = {
    readFile(name) {
      const path = logical(name), own = overlay.get(key(path));
      if (own !== undefined) return own;
      const lib = path.split('/').at(-1);
      if (!path.startsWith('/lekalo/project/') && /^lib(\..+)?\.d\.ts$/.test(lib)) return host?.readFile(`/lekalo/libs/${lib}`) ?? null;
      const hostPath = host?.getCurrentDirectory?.() === '' ? path.replace(/^\/lekalo\/project\//, '') : path;
      return host?.readFile(hostPath) ?? null; // undefined MUST NOT reach TS7 (real-FS fallback).
    },
    fileExists: name => fs.readFile(name) !== null,
    directoryExists(name) {
      const prefix = key(name).replace(/\/$/, '') + '/';
      return [...overlay.keys()].some(path => path.startsWith(prefix)) || Boolean(host?.directoryExists(logical(name)));
    },
    getAccessibleEntries(name) {
      const prefix = key(name).replace(/\/$/, '') + '/', files = new Set(), directories = new Set();
      const paths = [...overlay.keys(), ...(host?.readDirectory?.(logical(name), undefined, undefined, undefined) ?? [])];
      for (const path of paths) {
        const normalized = key(path);
        if (!normalized.startsWith(prefix)) continue;
        const tail = normalized.slice(prefix.length), slash = tail.indexOf('/');
        if (slash < 0) files.add(tail); else directories.add(tail.slice(0, slash));
      }
      return {files: [...files].sort(), directories: [...directories].sort()};
    },
    realpath: name => absolute(name),
  };
  const client = () => api ??= apiFactory({tsserverPath: 'lekalo-core-owned-compiler', cwd: '/lekalo/project', fs});
  const sourceFile = (program, name) => {
    const source = program.getSourceFile(name);
    if (source && source.fileName !== logical(source.fileName)) {
      Object.defineProperty(source, 'fileName', {value: logical(source.fileName), configurable: true});
    }
    return source;
  };
  const diagnostic = (program, value) => ({
    ...value, file: value.fileName ? sourceFile(program, value.fileName) : undefined,
    start: value.pos, length: value.end === undefined ? undefined : value.end - value.pos,
    messageText: value.text,
  });
  const open = (config, content) => {
    overlay.set(key(config), JSON.stringify(content));
    const snapshot = client().updateSnapshot({openProjects: [config], fileChanges: {invalidateAll: true}});
    snapshots.push(snapshot);
    const project = snapshot.getProject(config);
    if (!project) throw new Error('native compiler did not open the admitted project');
    return project;
  };
  const jsonOptions = options => {
    const result = {...options};
    for (const [name, values] of Object.entries({target: native.ast.ScriptTarget, module: native.ModuleKind,
      moduleResolution: native.ModuleResolutionKind, jsx: native.JsxEmit, newLine: native.NewLineKind,
      moduleDetection: native.ModuleDetectionKind})) {
      if (typeof result[name] === 'number') {
        const text = values[result[name]];
        if (!text) throw new Error(`unsupported native compiler option ${name}`);
        result[name] = name === 'newLine' ? (result[name] === native.NewLineKind.LineFeed ? 'lf' : 'crlf')
          : ({latest: 'esnext', reactjsx: 'react-jsx', reactjsxdev: 'react-jsxdev'}[text.toLowerCase()] ?? text.toLowerCase());
      }
    }
    if (Array.isArray(result.lib)) result.lib = result.lib.map(name => name.replace(/^lib\./, '').replace(/\.d\.ts$/, ''));
    // This is native parse bookkeeping, not a compiler option.
    delete result.configFilePath;
    delete result.pathsBasePath;
    return result;
  };
  const ts = {
    ...native.ast, ...native,
    version: native.compilerComponents.typescript,
    __setApiFactoryForTests(factory) {
      if (api) throw new Error('cannot replace an active compiler session');
      apiFactory = factory;
    },
    ModuleResolutionKind: native.ModuleResolutionKind,
    IndexKind: Object.freeze({String: 0, Number: 1}),
    TypeFormatFlags: native.NodeBuilderFlags,
    forEachChild: (node, callback) => node.forEachChild(callback),
    getCombinedModifierFlags(node) {
      let flags = 0;
      for (const modifier of node.modifiers ?? []) flags |= MODIFIER_FLAG_MAP.get(modifier.kind) ?? 0;
      if (node.questionToken) flags |= OPTIONAL_MODIFIER_FLAG;
      return flags;
    },
    getJSDocCommentsAndTags: node => node.jsDoc ?? [],
    getDefaultLibFileName(options) {
      const name = native.ast.ScriptTarget[options.target ?? native.ast.ScriptTarget.ESNext]?.toLowerCase();
      return name === 'es5' || name === 'es3' ? 'lib.d.ts' : `lib.${name === 'latest' ? 'esnext' : name}.full.d.ts`;
    },
    flattenDiagnosticMessageText(value, separator) {
      if (typeof value === 'string') return value;
      return [value?.messageText ?? '', ...(value?.next ?? []).map(part => ts.flattenDiagnosticMessageText(part, separator))].join(separator);
    },
    readConfigFile(name, read) {
      try { return {config: parseJsonConfig(read(name), native.ast)}; }
      catch (error) { return {error: {code: 1005, category: native.DiagnosticCategory.Error, messageText: error.message}}; }
    },
    parseJsonConfigFileContent(raw, configHost, directory, overrides, configName) {
      host = configHost;
      const config = absolute(configName ?? `${directory}/tsconfig.json`);
      overlay.set(key(config), JSON.stringify({...raw, compilerOptions: {...raw.compilerOptions, ...overrides}}));
      const parsed = client().parseConfigFile(config);
      // Relative path mappings retain the declaring config's base directory.
      if (parsed.options.paths) {
        const base = parsed.options.pathsBasePath ? logical(parsed.options.pathsBasePath)
          : posix.dirname(logical(parsed.options.configFilePath ?? config));
        parsed.options.paths = Object.fromEntries(Object.entries(parsed.options.paths).map(([name, paths]) =>
          [name, paths.map(path => posix.isAbsolute(path) ? path : posix.resolve(base, path))]));
      }
      const project = open(config, {...raw, compilerOptions: {...raw.compilerOptions, ...overrides}});
      const errors = [...project.program.getConfigFileParsingDiagnostics(), ...project.program.getProgramDiagnostics()]
        .map(value => diagnostic(project.program, value));
      return {fileNames: parsed.fileNames.map(logical), options: parsed.options, errors};
    },
    createSourceFile(name, text, target, _parents, scriptKind) {
      const path = absolute(name), cached = sourceCache.get(path);
      if (cached?.text === text) return cached;
      overlay.set(key(path), text);
      const project = open(`/lekalo/project/__lekalo_parse_${++sequence}.json`, {
        compilerOptions: {noLib: true, noEmit: true, allowJs: true, target: 'esnext',
          module: 'esnext', moduleResolution: 'bundler', resolveJsonModule: path.endsWith('.json')}, files: [path],
      });
      const source = sourceFile(project.program, path);
      if (!source) throw new Error('native compiler did not parse the admitted source');
      if (!logical(name).startsWith('/')) Object.defineProperty(source, 'fileName', {value: logical(name), configurable: true});
      sourceCache.set(path, source);
      return source;
    },
    createProgram(input, legacyOptions, legacyHost) {
      const {rootNames, options, host: compilerHost} = Array.isArray(input)
        ? {rootNames: input, options: legacyOptions, host: legacyHost} : input;
      host = compilerHost;
      const project = open(`/lekalo/project/__lekalo_scan_${++sequence}.json`, {
        compilerOptions: jsonOptions(options), files: rootNames.map(absolute),
      });
      const program = project.program, checker = legacyChecker(project, logical);
      checker.getIndexTypeOfType = (type, kind) => checker.getIndexInfosOfType(type).find(info =>
        info.keyType.flags & (kind === 0 ? native.TypeFlags.String : native.TypeFlags.Number))?.type;
      let sourceFilesCache = null;
      const result = {
        getCompilerOptions: () => options,
        getSourceFiles: () => [...(sourceFilesCache ??= program.getSourceFileNames().map(name => sourceFile(program, name)))],
        getSourceFile: name => sourceFile(program, absolute(name)),
        getTypeChecker: () => checker,
        isSourceFileDefaultLibrary: file => program.isSourceFileDefaultLibrary(file),
        isSourceFileFromExternalLibrary: file => program.isSourceFileFromExternalLibrary(file),
        getResolvedModuleFromModuleSpecifier(specifier) {
          const symbol = checker.getSymbolAtLocation(specifier), declaration = symbol?.declarations?.find(node => node.kind === native.ast.SyntaxKind.SourceFile);
          return declaration ? {resolvedModule: {resolvedFileName: logical(declaration.fileName), isExternalLibraryImport: false}} : undefined;
        },
        getResolvedModule: () => undefined,
      };
      for (const method of ['getSyntacticDiagnostics', 'getSemanticDiagnostics', 'getGlobalDiagnostics', 'getConfigFileParsingDiagnostics']) {
        result[method] = file => program[method](file?.path ?? file).map(value => diagnostic(program, value));
      }
      result.getOptionsDiagnostics = () => program.getProgramDiagnostics().map(value => diagnostic(program, value));
      return result;
    },
    close() {
      for (const snapshot of snapshots.splice(0)) snapshot.dispose();
      api?.close(); api = undefined; sourceCache.clear(); overlay.clear(); host = null;
    },
  };
  return ts;
}

const FIELD_METHODS = Object.freeze({
  symbol: 'getSymbol',
  aliasSymbol: 'getAliasSymbol',
  parent: 'getParent',
  target: 'getTarget',
  types: 'getTypes',
  parameters: 'getParameters',
  typeParameters: 'getTypeParameters',
  aliasTypeArguments: 'getAliasTypeArguments',
  thisParameter: 'getThisParameter',
  members: 'getMembers',
  exports: 'getExports',
});
const CACHED_RAW_FIELDS = new Set(['declarations', 'valueDeclaration', 'declaration']);
const BATCH_CHUNK_SIZE = 512;
const EMPTY_ARRAY = Object.freeze([]);
const CAN_HAVE_SIGNATURES = native.TypeFlags.StructuredOrInstantiable;

/** Resolve native handles lazily while retaining identity and the original
 * objects for RPC. Native methods always receive their own unwrapped objects.
 * Snapshot-scoped memoization eliminates redundant synchronous IPC round-trips
 * across immutable checker, type, symbol, and signature handles (issue #30). */
function legacyChecker(project, logical) {
  const rawChecker = project.checker;
  const proxies = new WeakMap(), originals = new WeakMap(), normalizedFiles = new WeakSet();
  const fieldCache = new WeakMap();
  const symbolAtLocationCache = new WeakMap();
  const typeAtLocationCache = new WeakMap();
  const typeOfSymbolCache = new WeakMap();
  const typeOfSymbolAtLocationCache = new WeakMap();
  const declaredTypeOfSymbolCache = new WeakMap();
  const aliasedSymbolCache = new WeakMap();
  const exportsOfModuleCache = new WeakMap();
  const propertiesOfTypeCache = new WeakMap();
  const callSignaturesCache = new WeakMap();
  const constructSignaturesCache = new WeakMap();
  const returnTypeOfSignatureCache = new WeakMap();
  const resolvedSignatureCache = new WeakMap();
  const indexInfosOfTypeCache = new WeakMap();
  const baseTypesCache = new WeakMap();
  const typeArgumentsCache = new WeakMap();
  const typeToStringCache = new WeakMap();
  const docCommentCache = new WeakMap();

  const normalizeNode = node => {
    const file = node?.getSourceFile?.();
    if (file && !normalizedFiles.has(file)) {
      normalizedFiles.add(file);
      if (file.fileName !== logical(file.fileName)) {
        Object.defineProperty(file, 'fileName', {value: logical(file.fileName), configurable: true});
      }
    }
    return node;
  };
  const unwrap = value => Array.isArray(value) ? value.map(unwrap) : originals.get(value) ?? value;
  const wrap = value => {
    if (!value || typeof value !== 'object') return value;
    if (typeof value.resolve === 'function' && typeof value.path === 'string') return normalizeNode(value.resolve());
    if (typeof value.kind === 'number' && value.forEachChild) return normalizeNode(value);
    if (Array.isArray(value)) return value.map(wrap);
    if (value instanceof Map) return new Map([...value].map(([key, item]) => [key, wrap(item)]));
    if (proxies.has(value)) return proxies.get(value);
    const isChecker = value === rawChecker;
    const proxy = new Proxy(value, {get(raw, property) {
      if (property === 'flags' || property === 'id' || property === 'name' || property === 'value' || property === 'objectFlags' || property === 'intrinsicName') return raw[property];
      if (isChecker && Object.hasOwn(checkerMethods, property)) return checkerMethods[property];
      if (property === 'getName') return () => raw.name;
      if (property === 'getFlags') return () => raw.flags;
      if (property === 'getDeclarations') return () => getCachedRawField(raw, 'declarations');
      if (property === 'getProperties' && raw.isObjectType) return () => cachedPropertiesOfType(raw);
      if (CACHED_RAW_FIELDS.has(property)) return getCachedRawField(raw, property);
      const fieldMethod = Object.hasOwn(FIELD_METHODS, property) ? FIELD_METHODS[property] : undefined;
      if (fieldMethod && typeof raw[fieldMethod] === 'function') return getCachedFieldMethod(raw, property, fieldMethod);
      if (property === 'typeArguments' && raw.isTypeReference?.()) return cachedTypeArguments(raw);
      if (property === 'isUnion') return () => raw.isUnionType();
      if (property === 'isIntersection') return () => raw.isIntersectionType();
      if (property === 'isStringLiteral') return () => raw.isStringLiteralType();
      if (property === 'isNumberLiteral') return () => raw.isNumberLiteralType();
      if (property === 'getDocumentationComment') return () => [{text: cachedDocComment(raw)}];
      const result = Reflect.get(raw, property, raw);
      return typeof result === 'function' ? (...args) => wrap(result.apply(raw, args.map(unwrap))) : wrap(result);
    }});
    proxies.set(value, proxy); originals.set(proxy, value);
    if (!isChecker) checkerOwners.set(proxy, checker);
    return proxy;
  };

  const getFieldBucket = raw => {
    let bucket = fieldCache.get(raw);
    if (!bucket) {
      bucket = Object.create(null);
      fieldCache.set(raw, bucket);
    }
    return bucket;
  };
  const getCachedRawField = (raw, property) => {
    const bucket = getFieldBucket(raw);
    if (property in bucket) return bucket[property];
    const resolved = wrap(Reflect.get(raw, property, raw));
    bucket[property] = resolved;
    return resolved;
  };
  const getCachedFieldMethod = (raw, property, method) => {
    const bucket = getFieldBucket(raw);
    if (property in bucket) return bucket[property];
    const resolved = wrap(raw[method]());
    bucket[property] = resolved;
    return resolved;
  };

  const cachedSingle = (cache, rawArg, compute) => {
    if (!rawArg || typeof rawArg !== 'object') return wrap(compute(rawArg));
    if (cache.has(rawArg)) return cache.get(rawArg);
    const resolved = wrap(compute(rawArg));
    cache.set(rawArg, resolved);
    return resolved;
  };
  const cachedPropertiesOfType = rawType => cachedSingle(propertiesOfTypeCache, rawType, arg => rawChecker.getPropertiesOfType(arg));
  const cachedTypeArguments = rawType => cachedSingle(typeArgumentsCache, rawType, arg => rawChecker.getTypeArguments(arg));
  const cachedDocComment = rawSymbol => {
    if (!rawSymbol || typeof rawSymbol !== 'object') return rawSymbol?.getDocumentationComment?.(rawChecker);
    if (docCommentCache.has(rawSymbol)) return docCommentCache.get(rawSymbol);
    const resolved = rawSymbol.getDocumentationComment(rawChecker);
    docCommentCache.set(rawSymbol, resolved);
    return resolved;
  };
  const prefetchBatch = (items, cache, singleCall, batchCall) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const missing = [];
    const queued = new Set();
    for (const item of items) {
      const rawItem = unwrap(item);
      if (!rawItem || typeof rawItem !== 'object' || cache.has(rawItem) || queued.has(rawItem)) continue;
      queued.add(rawItem);
      missing.push(rawItem);
    }
    if (missing.length === 0) return;
    if (missing.length === 1) {
      cache.set(missing[0], wrap(singleCall(missing[0])));
      return;
    }
    for (let i = 0; i < missing.length; i += BATCH_CHUNK_SIZE) {
      const chunk = missing.slice(i, i + BATCH_CHUNK_SIZE);
      const results = batchCall(chunk);
      for (let j = 0; j < chunk.length; j += 1) {
        cache.set(chunk[j], wrap(results[j]));
      }
    }
  };

  const checkerMethods = {
    getSymbolAtLocation(nodeOrNodes) {
      if (Array.isArray(nodeOrNodes)) {
        prefetchBatch(nodeOrNodes, symbolAtLocationCache, n => rawChecker.getSymbolAtLocation(n), c => rawChecker.getSymbolAtLocation(c));
        return nodeOrNodes.map(node => {
          const rawNode = unwrap(node);
          return rawNode && typeof rawNode === 'object' ? symbolAtLocationCache.get(rawNode) : undefined;
        });
      }
      return cachedSingle(symbolAtLocationCache, unwrap(nodeOrNodes), arg => rawChecker.getSymbolAtLocation(arg));
    },
    getTypeAtLocation(nodeOrNodes) {
      if (Array.isArray(nodeOrNodes)) {
        prefetchBatch(nodeOrNodes, typeAtLocationCache, n => rawChecker.getTypeAtLocation(n), c => rawChecker.getTypeAtLocation(c));
        return nodeOrNodes.map(node => {
          const rawNode = unwrap(node);
          return rawNode && typeof rawNode === 'object' ? typeAtLocationCache.get(rawNode) : undefined;
        });
      }
      return cachedSingle(typeAtLocationCache, unwrap(nodeOrNodes), arg => rawChecker.getTypeAtLocation(arg));
    },
    getTypeOfSymbol(symbolOrSymbols) {
      if (Array.isArray(symbolOrSymbols)) {
        prefetchBatch(symbolOrSymbols, typeOfSymbolCache, s => rawChecker.getTypeOfSymbol(s), c => rawChecker.getTypeOfSymbol(c));
        return symbolOrSymbols.map(symbol => {
          const rawSymbol = unwrap(symbol);
          return rawSymbol && typeof rawSymbol === 'object' ? typeOfSymbolCache.get(rawSymbol) : undefined;
        });
      }
      return cachedSingle(typeOfSymbolCache, unwrap(symbolOrSymbols), arg => rawChecker.getTypeOfSymbol(arg));
    },
    getTypeOfSymbolAtLocation(symbol, location) {
      const rawSymbol = unwrap(symbol), rawLocation = unwrap(location);
      if (!rawSymbol || typeof rawSymbol !== 'object' || !rawLocation || typeof rawLocation !== 'object') {
        return wrap(rawChecker.getTypeOfSymbolAtLocation(rawSymbol, rawLocation));
      }
      let byLocation = typeOfSymbolAtLocationCache.get(rawSymbol);
      if (!byLocation) {
        byLocation = new WeakMap();
        typeOfSymbolAtLocationCache.set(rawSymbol, byLocation);
      }
      if (byLocation.has(rawLocation)) return byLocation.get(rawLocation);
      const resolved = wrap(rawChecker.getTypeOfSymbolAtLocation(rawSymbol, rawLocation));
      byLocation.set(rawLocation, resolved);
      return resolved;
    },
    getDeclaredTypeOfSymbol(symbol) {
      return cachedSingle(declaredTypeOfSymbolCache, unwrap(symbol), arg => rawChecker.getDeclaredTypeOfSymbol(arg));
    },
    getAliasedSymbol(symbol) {
      return cachedSingle(aliasedSymbolCache, unwrap(symbol), arg => rawChecker.getAliasedSymbol(arg));
    },
    getExportsOfModule(symbol) {
      return cachedSingle(exportsOfModuleCache, unwrap(symbol), arg => rawChecker.getExportsOfModule(arg));
    },
    getPropertiesOfType(type) {
      return cachedPropertiesOfType(unwrap(type));
    },
    getSignaturesOfType(type, kind) {
      const rawType = unwrap(type);
      if (rawType && typeof rawType.flags === 'number' && (rawType.flags & CAN_HAVE_SIGNATURES) === 0) {
        return EMPTY_ARRAY;
      }
      if (kind === native.SignatureKind.Call) {
        return cachedSingle(callSignaturesCache, rawType, arg => rawChecker.getSignaturesOfType(arg, kind));
      }
      if (kind === native.SignatureKind.Construct) {
        return cachedSingle(constructSignaturesCache, rawType, arg => rawChecker.getSignaturesOfType(arg, kind));
      }
      return wrap(rawChecker.getSignaturesOfType(rawType, kind));
    },
    getReturnTypeOfSignature(signature) {
      return cachedSingle(returnTypeOfSignatureCache, unwrap(signature), arg => rawChecker.getReturnTypeOfSignature(arg));
    },
    getResolvedSignature(node) {
      return cachedSingle(resolvedSignatureCache, unwrap(node), arg => rawChecker.getResolvedSignature(arg));
    },
    getIndexInfosOfType(type) {
      return cachedSingle(indexInfosOfTypeCache, unwrap(type), arg => rawChecker.getIndexInfosOfType(arg));
    },
    getBaseTypes(type) {
      return cachedSingle(baseTypesCache, unwrap(type), arg => rawChecker.getBaseTypes(arg));
    },
    getTypeArguments(type) {
      return cachedTypeArguments(unwrap(type));
    },
    typeToString(type, enclosing, flags) {
      const rawType = unwrap(type);
      if (enclosing === undefined && rawType && typeof rawType === 'object') {
        let byFlags = typeToStringCache.get(rawType);
        if (!byFlags) {
          byFlags = new Map();
          typeToStringCache.set(rawType, byFlags);
        }
        const key = flags ?? 0;
        if (byFlags.has(key)) return byFlags.get(key);
        const resolved = rawChecker.typeToString(rawType, undefined, flags);
        byFlags.set(key, resolved);
        return resolved;
      }
      return rawChecker.typeToString(rawType, unwrap(enclosing), flags);
    },
    getDocumentationCommentOfSymbol(symbol) {
      const rawSymbol = unwrap(symbol);
      if (!rawSymbol || typeof rawSymbol !== 'object') return rawChecker.getDocumentationCommentOfSymbol(rawSymbol);
      if (docCommentCache.has(rawSymbol)) return docCommentCache.get(rawSymbol);
      const resolved = rawChecker.getDocumentationCommentOfSymbol(rawSymbol);
      docCommentCache.set(rawSymbol, resolved);
      return resolved;
    },
    __prefetchSymbolsAtLocations(nodes) {
      prefetchBatch(nodes, symbolAtLocationCache, n => rawChecker.getSymbolAtLocation(n), c => rawChecker.getSymbolAtLocation(c));
    },
    __prefetchTypesAtLocations(nodes) {
      prefetchBatch(nodes, typeAtLocationCache, n => rawChecker.getTypeAtLocation(n), c => rawChecker.getTypeAtLocation(c));
    },
    __prefetchTypesOfSymbols(symbols) {
      prefetchBatch(symbols, typeOfSymbolCache, s => rawChecker.getTypeOfSymbol(s), c => rawChecker.getTypeOfSymbol(c));
    },
  };

  const checker = wrap(rawChecker);
  return checker;
}

/** Join file enumeration for cross-package extractors. Every compiler query
 * still goes to the snapshot that produced its syntax node or semantic handle. */
export function workspaceProgram(projects) {
  if (projects.length === 1) return projects[0].program;
  const files = new Map(), owners = new WeakMap();
  for (const {program, roots} of projects) {
    for (const file of program.getSourceFiles()) {
      if (!owners.has(file)) owners.set(file, program);
      const previous = files.get(file.fileName);
      const direct = roots.has(file.fileName);
      if (!previous || direct && !previous.direct) files.set(file.fileName, {file, direct, program});
    }
  }
  // TS can share identical syntax trees across snapshots. For a shared tree,
  // prefer the project that explicitly includes the file as a compilation root.
  for (const {file, program} of files.values()) owners.set(file, program);
  const owner = node => owners.get(node.getSourceFile());
  // An import and its exported declaration can belong to different project
  // snapshots. Join aliases to the exporting project's symbol for that same
  // source declaration, so routes and bindings compare the same identity.
  const aliases = new WeakMap();
  function exportedSymbol(symbol, importingChecker) {
    if (!symbol || aliases.has(symbol)) return aliases.get(symbol) ?? symbol;
    for (const declaration of symbol.declarations ?? []) {
      const file = files.get(declaration.getSourceFile().fileName);
      if (!file?.direct || !declaration.name) continue;
      const declaringChecker = file.program.getTypeChecker();
      if (declaringChecker === importingChecker) break;
      const exported = declaringChecker.getSymbolAtLocation(declaration.name);
      if (exported?.name === symbol.name) {
        aliases.set(symbol, exported);
        return exported;
      }
    }
    aliases.set(symbol, symbol);
    return symbol;
  }
  const checker = new Proxy({}, {get(_, method) {
    if (method === '__prefetchSymbolsAtLocations' || method === '__prefetchTypesAtLocations' || method === '__prefetchTypesOfSymbols') {
      return items => {
        if (!Array.isArray(items) || items.length === 0) return;
        const grouped = new Map();
        for (const item of items) {
          const delegate = checkerOwners.get(item) ?? owner(item)?.getTypeChecker();
          if (!delegate) continue;
          let bucket = grouped.get(delegate);
          if (!bucket) {
            bucket = [];
            grouped.set(delegate, bucket);
          }
          bucket.push(item);
        }
        for (const [delegate, bucket] of grouped) delegate[method]?.(bucket);
      };
    }
    return (value, ...args) => {
      const delegate = checkerOwners.get(value) ?? owner(value).getTypeChecker();
      const result = delegate[method](value, ...args);
      return method === 'getAliasedSymbol' ? exportedSymbol(result, delegate) : result;
    };
  }});
  return {
    getSourceFiles: () => Array.from(files.values(), row => row.file),
    getTypeChecker: () => checker,
    getResolvedModuleFromModuleSpecifier: node => owner(node).getResolvedModuleFromModuleSpecifier(node),
    getResolvedModule: (file, name) => owners.get(file).getResolvedModule(file, name),
  };
}

/** JSONC parser over the pinned TS7 scanner. No evaluation, regex comment
 * removal, project imports, prototype mutation or ambient filesystem. */
export function parseJsonConfig(text, ast) {
  if (typeof text !== 'string' || text.length > 4 * 1024 * 1024) throw new Error('invalid config size');
  let token, count = 0;
  const scanner = ast.createScanner(false, ast.LanguageVariant.Standard, text), kind = ast.SyntaxKind;
  const next = () => {
    do {
      token = scanner.scan();
      if (token === kind.MultiLineCommentTrivia && !scanner.getTokenText().endsWith('*/')) throw new Error('unterminated config comment');
    } while ([kind.WhitespaceTrivia, kind.NewLineTrivia, kind.SingleLineCommentTrivia, kind.MultiLineCommentTrivia].includes(token));
    return token;
  };
  const string = () => JSON.parse(scanner.getTokenText());
  const require = expected => { if (token !== expected) throw new Error('invalid JSON config'); next(); };
  const value = depth => {
    if (depth > 64 || ++count > 100000) throw new Error('config structure limit');
    if (token === kind.OpenBraceToken || token === kind.OpenBracketToken) {
      const object = token === kind.OpenBraceToken, end = object ? kind.CloseBraceToken : kind.CloseBracketToken;
      const result = object ? Object.create(null) : []; next();
      while (token !== end) {
        let name;
        if (object) { if (token !== kind.StringLiteral) throw new Error('config key must be a string'); name = string(); next(); require(kind.ColonToken); }
        const item = value(depth + 1);
        if (object) result[name] = item; else result.push(item);
        if (token === end) break;
        require(kind.CommaToken);
      }
      next(); return result;
    }
    if (token === kind.StringLiteral) { const result = string(); next(); return result; }
    if (token === kind.NumericLiteral || token === kind.MinusToken) {
      const negative = token === kind.MinusToken; if (negative) next();
      if (token !== kind.NumericLiteral) throw new Error('invalid config number');
      const raw = scanner.getTokenText();
      if (!/^(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(raw)) throw new Error('invalid config number');
      const result = Number(raw) * (negative ? -1 : 1); next(); return result;
    }
    for (const [type, result] of [[kind.TrueKeyword, true], [kind.FalseKeyword, false], [kind.NullKeyword, null]]) {
      if (token === type) { next(); return result; }
    }
    throw new Error('invalid config value');
  };
  next(); const result = value(0);
  if (token !== kind.EndOfFile || !result || Array.isArray(result) || typeof result !== 'object') throw new Error('config must be one object');
  return result;
}
