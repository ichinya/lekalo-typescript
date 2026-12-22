/**
 * Explicit Vue Single File Component (`.vue`) static script frontend (issue #5).
 *
 * Parses top-level Vue SFC blocks without executing component/application code
 * or touching the filesystem, projects `<script>` and `<script setup>` blocks
 * in the documented TypeScript/JavaScript subset into a line- and column-exact
 * virtual compilation unit, and leaves `<template>` explicitly unassessed.
 *
 * Malformed SFC syntax, external `<script src="...">`, unsupported script
 * languages, and unsupported custom/template blocks always produce explicit
 * diagnostics and never claim a complete/verified scan.
 */

export const VUE_SFC_FRONTEND = Object.freeze({
  id: "lekalo.vue-sfc.v1",
  version: "1.0.0",
});

export const VUE_SFC_MACROS_LIB_NAME = "lib.lekalo.vue-sfc.d.ts";
export const VUE_SFC_MACROS_LIB_PATH = `/lekalo/libs/${VUE_SFC_MACROS_LIB_NAME}`;

/**
 * Ambient TypeScript declarations for Vue 3 `<script setup>` compiler macros.
 * Served exclusively from `/lekalo/libs/` (embedded library context, never
 * emitted as project symbols) and strictly typed without `any`.
 */
export const VUE_SFC_MACROS_LIB_TEXT = [
  "// Lekalo Vue SFC <script setup> ambient macro declarations (type context only).",
  "declare function defineProps<T = Record<string, never>>(): Readonly<T>;",
  "declare function defineProps<T extends readonly string[]>(props: T): Readonly<Record<T[number], unknown>>;",
  "declare function withDefaults<T, D extends Partial<T>>(props: Readonly<T>, defaults: D): Readonly<T>;",
  "declare function defineEmits<T extends (...args: never[]) => void = (...args: never[]) => void>(): T;",
  "declare function defineEmits<T extends Record<string, unknown[]>>(): <K extends keyof T & string>(evt: K, ...args: T[K]) => void;",
  "declare function defineEmits<T extends readonly string[]>(events: T): (evt: T[number], ...args: unknown[]) => void;",
  "declare function defineExpose<T = Record<string, unknown>>(exposed?: T): void;",
  "declare function defineOptions(options: object): void;",
  "declare function defineSlots<T = Record<string, never>>(): T;",
  "declare function defineModel<T = unknown>(name?: string, options?: object): { value: T };",
  "",
].join("\n");

const SUPPORTED_SCRIPT_LANGS = new Set(["js", "jsx", "ts", "tsx"]);
const SUPPORTED_TEMPLATE_LANGS = new Set(["html"]);
const ALLOWED_SCRIPT_ATTRS = new Set(["lang", "setup", "src", "generic"]);
const MAX_TOP_LEVEL_BLOCKS = 64;

export function isVueFile(path) {
  return typeof path === "string" && path.endsWith(".vue");
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineColAt(lineStarts, offset) {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: offset - lineStarts[low] + 1 };
}

function isTagNameStart(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code) {
  return isTagNameStart(code)
    || (code >= 48 && code <= 57)
    || code === 45 // -
    || code === 58 // :
    || code === 95; // _
}

function isWhitespace(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

/**
 * Parse an opening tag `<name attr="val" flag>` starting at `start` (pointing to `<`).
 * Returns `{ tagName, attrs, selfClosing, end, attrOffsets }` or `{ error, offset }`.
 */
function parseOpenTag(text, start) {
  const len = text.length;
  let pos = start + 1;
  if (pos >= len || !isTagNameStart(text.charCodeAt(pos))) {
    return { error: "malformed opening tag", offset: start };
  }
  const nameStart = pos;
  while (pos < len && isTagNameChar(text.charCodeAt(pos))) pos += 1;
  const tagName = text.slice(nameStart, pos).toLowerCase();
  const attrs = Object.create(null);
  const attrOffsets = Object.create(null);

  while (pos < len) {
    while (pos < len && isWhitespace(text.charCodeAt(pos))) pos += 1;
    if (pos >= len) {
      return { error: `unclosed <${tagName}> opening tag`, offset: start };
    }
    const ch = text.charCodeAt(pos);
    if (ch === 62) { // >
      return { tagName, attrs, attrOffsets, selfClosing: false, end: pos + 1 };
    }
    if (ch === 47) { // /
      if (pos + 1 < len && text.charCodeAt(pos + 1) === 62) {
        return { tagName, attrs, attrOffsets, selfClosing: true, end: pos + 2 };
      }
      return { error: `unexpected '/' inside <${tagName}> tag`, offset: pos };
    }
    // Attribute name
    const attrStart = pos;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (isWhitespace(c) || c === 61 || c === 62 || c === 47 || c === 34 || c === 39 || c === 60) {
        break;
      }
      pos += 1;
    }
    if (pos === attrStart) {
      return { error: `invalid character in <${tagName}> attributes`, offset: pos };
    }
    const attrName = text.slice(attrStart, pos).toLowerCase();
    if (Object.hasOwn(attrs, attrName)) {
      return { error: `duplicate attribute '${attrName}' on <${tagName}>`, offset: attrStart };
    }
    attrOffsets[attrName] = attrStart;
    while (pos < len && isWhitespace(text.charCodeAt(pos))) pos += 1;
    if (pos < len && text.charCodeAt(pos) === 61) { // =
      pos += 1;
      while (pos < len && isWhitespace(text.charCodeAt(pos))) pos += 1;
      if (pos >= len) {
        return { error: `missing value for attribute '${attrName}' on <${tagName}>`, offset: attrStart };
      }
      const q = text.charCodeAt(pos);
      if (q === 34 || q === 39) { // " or '
        const quote = q;
        pos += 1;
        const valStart = pos;
        while (pos < len && text.charCodeAt(pos) !== quote) pos += 1;
        if (pos >= len) {
          return { error: `unterminated quoted attribute '${attrName}' on <${tagName}>`, offset: attrStart };
        }
        attrs[attrName] = text.slice(valStart, pos);
        pos += 1;
      } else {
        const valStart = pos;
        while (pos < len) {
          const c = text.charCodeAt(pos);
          if (isWhitespace(c) || c === 62) break;
          if (c === 34 || c === 39 || c === 60 || c === 61 || c === 96) {
            return { error: `invalid unquoted attribute '${attrName}' on <${tagName}>`, offset: pos };
          }
          pos += 1;
        }
        if (pos === valStart) {
          return { error: `missing value for attribute '${attrName}' on <${tagName}>`, offset: attrStart };
        }
        attrs[attrName] = text.slice(valStart, pos);
      }
    } else {
      attrs[attrName] = true;
    }
  }
  return { error: `unclosed <${tagName}> opening tag`, offset: start };
}

/**
 * Find the rawtext closing tag `</tagName ...>` starting from `from`.
 * Matches HTML5 / Vue SFC rawtext boundary rules for `<script>` and `<style>`.
 */
function findRawtextClose(text, tagName, from) {
  const lower = text.toLowerCase();
  const needle = `</${tagName}`;
  let idx = from;
  while (idx < lower.length) {
    const hit = lower.indexOf(needle, idx);
    if (hit < 0) return null;
    let after = hit + needle.length;
    while (after < lower.length && isWhitespace(lower.charCodeAt(after))) after += 1;
    if (after < lower.length && lower.charCodeAt(after) === 62) { // >
      return { contentEnd: hit, blockEnd: after + 1 };
    }
    idx = hit + 2;
  }
  return null;
}

/**
 * Find the matching closing tag `</tagName>` while respecting nested `<tagName>`
 * elements, HTML comments, and quoted attribute values (used for `<template>`
 * and custom top-level blocks).
 */
function findNestedBlockClose(text, tagName, from) {
  const lower = text.toLowerCase();
  const len = text.length;
  let depth = 1;
  let pos = from;
  while (pos < len) {
    const lt = text.indexOf("<", pos);
    if (lt < 0) return null;
    if (text.startsWith("<!--", lt)) {
      const endComment = text.indexOf("-->", lt + 4);
      if (endComment < 0) return { error: "unterminated HTML comment", offset: lt };
      pos = endComment + 3;
      continue;
    }
    if (text.charCodeAt(lt + 1) === 47) { // </
      let nameStart = lt + 2;
      let nameEnd = nameStart;
      while (nameEnd < len && isTagNameChar(text.charCodeAt(nameEnd))) nameEnd += 1;
      const closeName = lower.slice(nameStart, nameEnd);
      let after = nameEnd;
      while (after < len && isWhitespace(text.charCodeAt(after))) after += 1;
      if (after < len && text.charCodeAt(after) === 62) {
        if (closeName === tagName) {
          depth -= 1;
          if (depth === 0) {
            return { contentEnd: lt, blockEnd: after + 1 };
          }
        }
        pos = after + 1;
        continue;
      }
      pos = lt + 2;
      continue;
    }
    if (lt + 1 < len && isTagNameStart(text.charCodeAt(lt + 1))) {
      const nameEndStart = lt + 1;
      let nameEnd = nameEndStart;
      while (nameEnd < len && isTagNameChar(text.charCodeAt(nameEnd))) nameEnd += 1;
      const openName = lower.slice(nameEndStart, nameEnd);
      // Scan past the tag's closing `>` respecting quoted attributes.
      let scan = nameEnd;
      let quote = 0;
      let selfClosing = false;
      while (scan < len) {
        const c = text.charCodeAt(scan);
        if (quote !== 0) {
          if (c === quote) quote = 0;
        } else if (c === 34 || c === 39) {
          quote = c;
        } else if (c === 62) {
          selfClosing = scan > nameEnd && text.charCodeAt(scan - 1) === 47;
          scan += 1;
          break;
        }
        scan += 1;
      }
      if (openName === tagName && !selfClosing) {
        depth += 1;
      }
      pos = scan;
      continue;
    }
    pos = lt + 1;
  }
  return null;
}

/**
 * Parse top-level blocks of one `.vue` Single File Component without executing
 * code or inspecting the filesystem.
 */
export function parseVueSfc(sourceText, logicalPath) {
  const text = typeof sourceText === "string" ? sourceText : "";
  const lineStarts = buildLineStarts(text);
  const blocks = [];
  const errors = [];
  const pushError = (code, offset, message, width = 1) => {
    const loc = lineColAt(lineStarts, Math.min(Math.max(offset, 0), text.length));
    errors.push({
      code,
      path: logicalPath,
      line: loc.line,
      column: loc.column,
      width: Math.max(1, width),
      message,
    });
  };

  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const len = text.length;

  while (pos < len) {
    while (pos < len && isWhitespace(text.charCodeAt(pos))) pos += 1;
    if (pos >= len) break;

    if (blocks.length >= MAX_TOP_LEVEL_BLOCKS) {
      pushError("vue-sfc-malformed", pos, "Vue SFC exceeds top-level block bound");
      break;
    }

    if (text.startsWith("<!--", pos)) {
      const endComment = text.indexOf("-->", pos + 4);
      if (endComment < 0) {
        pushError("vue-sfc-malformed", pos, "unterminated HTML comment in Vue SFC", 4);
        break;
      }
      pos = endComment + 3;
      continue;
    }

    if (text.charCodeAt(pos) !== 60) { // not '<'
      pushError("vue-sfc-malformed", pos, "unexpected top-level text outside Vue SFC block");
      break;
    }

    if (pos + 1 < len && text.charCodeAt(pos + 1) === 47) { // </
      pushError("vue-sfc-malformed", pos, "unexpected closing tag at top level of Vue SFC", 2);
      break;
    }

    const open = parseOpenTag(text, pos);
    if (open.error) {
      pushError("vue-sfc-malformed", open.offset, open.error);
      break;
    }

    const startLoc = lineColAt(lineStarts, pos);
    if (open.selfClosing) {
      blocks.push({
        type: open.tagName,
        attrs: open.attrs,
        attrOffsets: open.attrOffsets,
        start: pos,
        contentStart: open.end,
        contentEnd: open.end,
        end: open.end,
        line: startLoc.line,
        column: startLoc.column,
      });
      pos = open.end;
      continue;
    }

    const closed = open.tagName === "script" || open.tagName === "style"
      ? findRawtextClose(text, open.tagName, open.end)
      : findNestedBlockClose(text, open.tagName, open.end);
    if (!closed) {
      pushError("vue-sfc-malformed", pos, `unclosed <${open.tagName}> block in Vue SFC`, open.tagName.length + 2);
      break;
    }
    if (closed.error) {
      pushError("vue-sfc-malformed", closed.offset, closed.error);
      break;
    }

    blocks.push({
      type: open.tagName,
      attrs: open.attrs,
      attrOffsets: open.attrOffsets,
      start: pos,
      contentStart: open.end,
      contentEnd: closed.contentEnd,
      end: closed.blockEnd,
      line: startLoc.line,
      column: startLoc.column,
    });
    pos = closed.blockEnd;
  }

  return { blocks, errors, lineStarts };
}

/**
 * Check whether TypeScript source contains a top-level `export default` or
 * `export { ... as default }` using the pinned TS7 lexer (ignoring comments
 * and string literals).
 */
export function scriptHasDefaultExport(text, ast) {
  if (!text || !ast?.createScanner) return false;
  const kind = ast.SyntaxKind;
  const scanner = ast.createScanner(true, ast.LanguageVariant.Standard, text);
  let braceDepth = 0;
  let token = scanner.scan();
  while (token !== kind.EndOfFile) {
    if (token === kind.OpenBraceToken) {
      braceDepth += 1;
    } else if (token === kind.CloseBraceToken) {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (token === kind.ExportKeyword && braceDepth === 0) {
      token = scanner.scan();
      if (token === kind.DefaultKeyword) return true;
      if (token === kind.OpenBraceToken) {
        let sawAs = false;
        braceDepth += 1;
        token = scanner.scan();
        while (token !== kind.EndOfFile && braceDepth > 0) {
          if (token === kind.OpenBraceToken) braceDepth += 1;
          else if (token === kind.CloseBraceToken) braceDepth -= 1;
          else if (token === kind.AsKeyword) sawAs = true;
          else if (sawAs && token === kind.DefaultKeyword) return true;
          else sawAs = false;
          token = scanner.scan();
        }
        continue;
      }
      continue;
    }
    token = scanner.scan();
  }
  return false;
}

/**
 * Blank every character outside the selected `[contentStart, contentEnd)`
 * spans with ASCII spaces while preserving every `\r` and `\n` verbatim so
 * line numbers and UTF-16 columns inside script blocks match the `.vue` file
 * 1-to-1.
 */
function buildLinePreservingVirtualScript(sourceText, spans) {
  const sorted = [...spans].sort((a, b) => a.contentStart - b.contentStart);
  const parts = [];
  let cursor = 0;
  const blank = (segment) => segment.replace(/[^\r\n]/g, " ");
  for (const span of sorted) {
    if (span.contentStart > cursor) {
      parts.push(blank(sourceText.slice(cursor, span.contentStart)));
    }
    parts.push(sourceText.slice(span.contentStart, span.contentEnd));
    cursor = span.contentEnd;
  }
  if (cursor < sourceText.length) {
    parts.push(blank(sourceText.slice(cursor)));
  }
  return parts.join("");
}

/**
 * Project one `.vue` SFC into a bounded virtual TS/TSX compilation unit,
 * an import resolution shim (`.d.vue.ts`), explicit template-unassessed
 * uncertainty, and strict diagnostics on malformed/unsupported constructs.
 */
export function projectVueSfc(sourceText, logicalPath, ast) {
  const parsed = parseVueSfc(sourceText, logicalPath);
  const errors = [...parsed.errors];
  const uncertainty = [];
  const pushError = (code, offset, message, width = 1) => {
    const loc = lineColAt(parsed.lineStarts, Math.min(Math.max(offset, 0), sourceText.length));
    errors.push({
      code,
      path: logicalPath,
      line: loc.line,
      column: loc.column,
      width: Math.max(1, width),
      message,
    });
  };

  let templateBlock = null;
  let scriptBlock = null;
  let scriptSetupBlock = null;
  let styleCount = 0;
  const customBlocks = [];

  for (const block of parsed.blocks) {
    if (block.type === "template") {
      if (templateBlock !== null) {
        pushError("vue-sfc-malformed", block.start, "Vue SFC cannot contain more than one <template> block", 10);
        continue;
      }
      templateBlock = block;
      if (Object.hasOwn(block.attrs, "src")) {
        pushError("vue-sfc-unsupported-block", block.attrOffsets.src ?? block.start, "external <template src> is unsupported in static SFC scan", 3);
      }
      if (Object.hasOwn(block.attrs, "lang")) {
        const lang = typeof block.attrs.lang === "string" ? block.attrs.lang.trim().toLowerCase() : "";
        if (!SUPPORTED_TEMPLATE_LANGS.has(lang)) {
          pushError("vue-sfc-unsupported-block", block.attrOffsets.lang ?? block.start, `unsupported <template lang="${lang}"> in Vue SFC`, 4);
        }
      }
    } else if (block.type === "script") {
      const isSetup = Object.hasOwn(block.attrs, "setup");
      if (isSetup) {
        if (scriptSetupBlock !== null) {
          pushError("vue-sfc-malformed", block.start, "Vue SFC cannot contain more than one <script setup> block", 7);
          continue;
        }
        scriptSetupBlock = block;
      } else {
        if (scriptBlock !== null) {
          pushError("vue-sfc-malformed", block.start, "Vue SFC cannot contain more than one <script> block", 7);
          continue;
        }
        scriptBlock = block;
      }
      if (Object.hasOwn(block.attrs, "src")) {
        pushError("vue-sfc-external-script", block.attrOffsets.src ?? block.start, "external <script src> is unsupported; keep script inline inside readRoots", 3);
      }
      if (Object.hasOwn(block.attrs, "generic")) {
        pushError("vue-sfc-unsupported-block", block.attrOffsets.generic ?? block.start, "generic <script setup generic=...> is outside the documented Vue SFC subset", 7);
      }
      for (const attr of Object.keys(block.attrs)) {
        if (!ALLOWED_SCRIPT_ATTRS.has(attr)) {
          pushError("vue-sfc-unsupported-block", block.attrOffsets[attr] ?? block.start, `unsupported attribute '${attr}' on <script> block`, attr.length);
        }
      }
      if (Object.hasOwn(block.attrs, "lang")) {
        const lang = typeof block.attrs.lang === "string" ? block.attrs.lang.trim().toLowerCase() : "";
        if (!SUPPORTED_SCRIPT_LANGS.has(lang)) {
          pushError("vue-sfc-unsupported-lang", block.attrOffsets.lang ?? block.start, `unsupported script language '${lang}' in Vue SFC`, 4);
        }
      }
    } else if (block.type === "style") {
      styleCount += 1;
    } else {
      customBlocks.push(block.type);
      pushError("vue-sfc-unsupported-block", block.start, `unsupported custom block <${block.type}> in Vue SFC`, block.type.length + 2);
    }
  }

  // Record explicit template-unassessed uncertainty whenever a <template> block
  // exists — template/render logic is NEVER claimed verified by a script scan.
  const hasTemplate = templateBlock !== null;
  if (hasTemplate) {
    uncertainty.push({
      path: logicalPath,
      kind: "any-surface",
      detail: "vue-template-unassessed",
      line: templateBlock.line,
    });
  }

  // Empty `.vue` with no blocks at all is treated as malformed/unassessed.
  if (parsed.blocks.length === 0 && errors.length === 0) {
    pushError("vue-sfc-malformed", 0, "Vue SFC contains no top-level blocks");
  }

  const scriptBlocks = [scriptBlock, scriptSetupBlock].filter(Boolean);
  const langOf = (block) => {
    if (!block) return null;
    if (!Object.hasOwn(block.attrs, "lang")) return "js";
    return typeof block.attrs.lang === "string" ? block.attrs.lang.trim().toLowerCase() : "";
  };
  const normalLang = langOf(scriptBlock);
  const setupLang = langOf(scriptSetupBlock);
  const effectiveLang = (normalLang === "tsx" || setupLang === "tsx" || normalLang === "jsx" || setupLang === "jsx")
    ? "tsx"
    : (normalLang || setupLang || null);

  const dir = logicalPath.includes("/") ? logicalPath.slice(0, logicalPath.lastIndexOf("/")) : "";
  const baseName = logicalPath.includes("/") ? logicalPath.slice(logicalPath.lastIndexOf("/") + 1) : logicalPath;
  const stem = baseName.slice(0, -".vue".length);
  const shimPath = dir ? `${dir}/${stem}.d.vue.ts` : `${stem}.d.vue.ts`;
  const shimHostPath = `/lekalo/project/${shimPath}`;

  if (errors.length > 0) {
    return {
      path: logicalPath,
      frontend: VUE_SFC_FRONTEND,
      status: "error",
      hasTemplate,
      templateLine: templateBlock?.line ?? null,
      templateAssessed: false,
      hasScript: scriptBlock !== null,
      hasScriptSetup: scriptSetupBlock !== null,
      scriptLang: effectiveLang,
      styleCount,
      customBlocks,
      virtualPath: null,
      virtualHostPath: null,
      virtualText: null,
      shimPath: null,
      shimHostPath: null,
      shimText: null,
      errors,
      uncertainty,
    };
  }

  if (scriptBlocks.length === 0) {
    // Template-only SFC: zero script symbols, explicit template-unassessed
    // uncertainty, and a minimal default-export resolution shim so `.ts`
    // imports of this `.vue` still resolve to the real `.vue` module.
    const shimText = "declare const __lekaloVueDefault: Record<string, never>;\nexport default __lekaloVueDefault;\n";
    return {
      path: logicalPath,
      frontend: VUE_SFC_FRONTEND,
      status: "template-only",
      hasTemplate,
      templateLine: templateBlock?.line ?? null,
      templateAssessed: false,
      hasScript: false,
      hasScriptSetup: false,
      scriptLang: null,
      styleCount,
      customBlocks,
      virtualPath: null,
      virtualHostPath: null,
      virtualText: null,
      shimPath,
      shimHostPath,
      shimText,
      errors: [],
      uncertainty,
    };
  }

  const virtualExt = effectiveLang === "tsx" ? "tsx" : "ts";
  const virtualPath = `${logicalPath}.__lekalo_vue__.${virtualExt}`;
  const virtualHostPath = `/lekalo/project/${virtualPath}`;
  const virtualText = buildLinePreservingVirtualScript(sourceText, scriptBlocks);
  const virtualModuleSpecifier = `./${baseName}.__lekalo_vue__`;
  const hasDefault = scriptBlock !== null
    && scriptHasDefaultExport(sourceText.slice(scriptBlock.contentStart, scriptBlock.contentEnd), ast);
  const shimText = hasDefault
    ? `export * from ${JSON.stringify(virtualModuleSpecifier)};\nexport { default } from ${JSON.stringify(virtualModuleSpecifier)};\n`
    : `export * from ${JSON.stringify(virtualModuleSpecifier)};\ndeclare const __lekaloVueDefault: Record<string, never>;\nexport default __lekaloVueDefault;\n`;

  return {
    path: logicalPath,
    frontend: VUE_SFC_FRONTEND,
    status: "ok",
    hasTemplate,
    templateLine: templateBlock?.line ?? null,
    templateAssessed: false,
    hasScript: scriptBlock !== null,
    hasScriptSetup: scriptSetupBlock !== null,
    scriptLang: effectiveLang,
    styleCount,
    customBlocks,
    virtualPath,
    virtualHostPath,
    virtualText,
    shimPath,
    shimHostPath,
    shimText,
    errors: [],
    uncertainty,
  };
}
