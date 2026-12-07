'use strict';

const {isIdentifierName, isKeyword, isStrictBindReservedWord} = require('@babel/helper-validator-identifier');
const {extname} = require('node:path').posix;
const {createHash} = require('node:crypto');
const {lstatSync, readFileSync} = require('node:fs');

const lifecycle = ['describe', 'validate', 'verify', 'generate'];

function programOf({path, sourceFile, sourceDigest}) {
  if (typeof path !== 'string' || sourceFile !== 'lekalo-source' ||
      typeof sourceDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(sourceDigest)) throw Error('invalid-source');
  const file = lstatSync('lekalo-source');
  if (!file.isFile() || file.size > 64 * 1024 * 1024) throw Error('invalid-source-file');
  const bytes = readFileSync('lekalo-source');
  if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== sourceDigest) throw Error('source-digest');
  const extension = extname(path);
  if (!['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'].includes(extension) ||
      /\.d\.(?:[cm]?ts)$/.test(path)) return null;
  const plugins = [];
  if (['.ts', '.tsx', '.mts', '.cts'].includes(extension)) plugins.push('typescript');
  if (['.jsx', '.tsx'].includes(extension)) plugins.push('jsx');
  const sourceType = ['.cjs', '.cts'].includes(extension) ? 'commonjs'
    : ['.mjs', '.mts'].includes(extension) ? 'module' : 'unambiguous';
  try {
    const source = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    const {parse} = require('@babel/parser');
    return parse(source, {sourceType, plugins, attachComment: false}).program;
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return null;
    throw error;
  }
}

// Peel off type-only wrappers to inspect the emitted JavaScript expression.
function runtimeExpression(node) {
  while (['TSAsExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'TSNonNullExpression'].includes(node?.type)) {
    node = node.expression;
  }
  return node;
}

function callable(initializer) {
  const node = runtimeExpression(initializer);
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

function bindingIdentifier(name) {
  return isIdentifierName(name) && !isKeyword(name) && !isStrictBindReservedWord(name, true);
}

function callableExports(program, exportName) {
  const localCallables = new Set();
  const exportedLocals = new Set();
  for (const statement of program.body) {
    const named = statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type';
    if (named && !statement.source) {
      for (const specifier of statement.specifiers) {
        if (specifier.type === 'ExportSpecifier' && specifier.exportKind !== 'type' &&
            (specifier.exported.name ?? specifier.exported.value) === exportName) {
          exportedLocals.add(specifier.local.name);
        }
      }
    }
    const declaration = named || statement.type === 'ExportDefaultDeclaration' ? statement.declaration : statement;
    if (!declaration || declaration.declare) continue;
    if (declaration.type === 'FunctionDeclaration' && declaration.id) {
      localCallables.add(declaration.id.name);
      if (named && declaration.id.name === exportName) exportedLocals.add(exportName);
    }
    if (declaration.type === 'VariableDeclaration') {
      for (const variable of declaration.declarations) {
        if (variable.id.type !== 'Identifier' || !callable(variable.init)) continue;
        localCallables.add(variable.id.name);
        if (named && variable.id.name === exportName) exportedLocals.add(exportName);
      }
    }
  }
  return [...exportedLocals].some(name => localCallables.has(name));
}

function inspectBinding(input, fallback) {
  if (typeof input.symbol !== 'string' || !input.symbol ||
      !(input.exportName === null || typeof input.exportName === 'string')) throw Error('invalid-binding');
  const name = input.exportName ?? fallback(input.symbol);
  const program = programOf(input);
  return {callable: !!program && bindingIdentifier(name) && callableExports(program, name)};
}

function keyName(key, computed) {
  if (key?.type === 'Identifier' && !computed) return key.name;
  if (key?.type === 'StringLiteral') return key.value;
}

function referenceName(node) {
  if (node?.type === 'Identifier') return node.name;
  if (node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression') {
    return keyName(node.property, node.computed);
  }
}

// Only executable nodes count: type signatures, ambient declarations, comments and literal
// text never supply a method. Use an explicit stack for deeply nested syntax.
function* executableNodes(program) {
  const pending = [program];
  while (pending.length) {
    const node = pending.pop();
    if (node.declare) continue;
    if (node.type.startsWith('TS')) {
      if (node.expression) pending.push(node.expression);
      continue;
    }
    yield node;
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) pending.push(item);
      } else if (child?.type) pending.push(child);
    }
  }
}

function inspectAdapter(input) {
  const program = programOf(input);
  const found = new Set();
  let protocolVersion = false;
  if (program) {
    for (const node of executableNodes(program)) {
      let name, value, invocable = false;
      switch (node.type) {
        case 'ObjectProperty':
          name = keyName(node.key, node.computed);
          value = node.value;
          break;
        case 'VariableDeclarator':
          name = referenceName(node.id);
          value = node.init;
          break;
        case 'AssignmentExpression':
          if (node.operator !== '=') continue;
          name = referenceName(node.left);
          value = node.right;
          break;
        case 'FunctionDeclaration':
          name = node.id?.name;
          invocable = true;
          break;
        case 'ObjectMethod':
        case 'ClassMethod':
          if (node.kind !== 'method') continue;
          name = keyName(node.key, node.computed);
          invocable = true;
          break;
        case 'CallExpression':
        case 'OptionalCallExpression':
          name = referenceName(node.callee);
          invocable = true;
          break;
        case 'MemberExpression':
        case 'OptionalMemberExpression':
          name = referenceName(node);
          break;
        default: continue;
      }
      if (name === 'protocol_version') protocolVersion = true;
      if (lifecycle.includes(name) && (invocable || callable(value))) found.add(name);
      value = runtimeExpression(value);
      if (name === 'operations' && value?.type === 'ArrayExpression') {
        for (const element of value.elements) {
          if (element?.type === 'StringLiteral' && lifecycle.includes(element.value)) found.add(element.value);
        }
      }
      if (protocolVersion && found.size === lifecycle.length) break;
    }
  }
  return {operations: lifecycle.filter(operation => found.has(operation)), protocolVersion};
}

module.exports = {inspectBinding, inspectAdapter, bindingIdentifier};
