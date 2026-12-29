import { readSync } from 'node:fs';
import { strict as assert } from 'node:assert';

type ObjectValue = Record<string, unknown>;
function object(v: unknown): v is ObjectValue {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const protocol = 'lekalo/runtime/v1';
function request(): ObjectValue {
  const b = Buffer.allocUnsafe((8 << 20) + 1);
  let length = 0;
  while (length < b.length) {
    const n = readSync(0, b, length, b.length - length, null);
    if (!n) break;
    length += n;
  }
  assert(length < b.length);
  const input = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    b.subarray(0, length),
  );
  // Limit nesting before the reviver walks the document.
  let quoted = false,
    depth = 0;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '{' || c === '[')) assert(++depth < 128);
    else if (!quoted && (c === '}' || c === ']')) depth--;
  }
  const doc = JSON.parse(input, (key: string, value: unknown) => {
    assert(key.isWellFormed() && (typeof value !== 'string' || value.isWellFormed()));
    if (typeof value === 'number') assert(Number.isFinite(value));
    return value;
  });
  assert(object(doc) && doc.protocol === protocol);
  return doc;
}

const schema = 'lekalo/discovery/v1';
const locks = new Map([
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
  ['yarn.lock', 'yarn'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['pnpm-workspace.yaml', 'pnpm'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
]);
const tools = ['lerna.json', 'turbo.json', 'nx.json'];
const files = ['deno.json', 'deno.jsonc', 'package.json', 'tsconfig.json', ...locks.keys(), ...tools];
const hints = new Map(
  [
    'typescript',
    'react',
    'vue',
    'svelte',
    '@angular/core',
    'next',
    'nuxt',
    'express',
    'fastify',
    '@nestjs/core',
    'vite',
    'webpack',
    'jest',
    'vitest',
    '@playwright/test',
    'cypress',
  ].map((name) => [name, name.startsWith('@') ? name.slice(1, name.indexOf('/')) : name]),
);
const gates = new Map([
  ['build', 'build'],
  ['compile', 'build'],
  ['test', 'test'],
  ['lint', 'lint'],
  ['check', 'check'],
  ['ci', 'check'],
]);
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const keys = (v: unknown) => (object(v) ? Object.keys(v).sort(compare) : []);
const strings = (v: unknown[]) => v.filter((x): x is string => typeof x === 'string');

function discover(data: unknown) {
  assert(
    object(data) && data.schema === schema && Array.isArray(data.files) && data.files.length <= 10000,
  );
  const manifests = [],
    managers = [],
    dependencies = [],
    modules = [],
    names = [],
    refused = [],
    tooling = [];
  const roots = new Map<string, string[]>();
  const scripts: { path: string; script: string; gate: string }[] = [];
  let root = false;
  for (const file of data.files) {
    assert(object(file) && typeof file.path === 'string');
    const { path, value } = file;
    const slash = path.lastIndexOf('/');
    const name = path.slice(slash + 1),
      dir = slash < 0 ? '.' : path.slice(0, slash);
    if (name === 'deno.json' || name === 'deno.jsonc') manifests.push({ detail: 'deno', path });
    if (locks.has(name)) managers.push({ detail: locks.get(name)!, path });
    if (name === 'tsconfig.json')
      dependencies.push({
        confidence: 'medium',
        field: null,
        kind: 'language',
        label: 'typescript',
        path,
      });
    if (tools.includes(path)) tooling.push({ detail: 'monorepo-tooling', path });
    if (name === 'pnpm-workspace.yaml' && object(value) && Array.isArray(value.packages)) {
      const members = strings(value.packages);
      if (members.length && !roots.has(dir)) roots.set(dir, members);
    }
    if (name !== 'package.json') continue;
    root ||= path === 'package.json';
    manifests.push({ detail: 'node', path });
    if (!object(value)) {
      refused.push(path);
      continue;
    }
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
      for (const dep of keys(value[field])) {
        const label = hints.get(dep);
        if (label)
          dependencies.push({
            confidence: 'high',
            field,
            kind: label === 'typescript' ? 'language' : 'framework',
            label,
            path,
          });
      }
    }
    const members = object(value.workspaces) ? value.workspaces.packages : value.workspaces;
    if (Array.isArray(members) && !roots.has(dir)) roots.set(dir, strings(members).filter(Boolean));
    const moduleName = typeof value.name === 'string' ? value.name : null;
    modules.push({ manifest: path, name: moduleName, path: dir, priority: 10, standalone: true });
    if (moduleName !== null)
      names.push({ name: moduleName, path, priority: 10, source: 'package.json#name' });
    for (const script of keys(value.scripts)) {
      const gate = gates.get(script);
      if (gate) scripts.push({ path, script, gate });
    }
  }
  const manager = [...managers].sort((a, b) => compare(a.path, b.path))[0]?.detail ?? 'npm';
  const actions = scripts
    .filter(({ path }) => !root || compare(path.split('#')[0], 'package.json') <= 0)
    .map(({ path, script, gate }) => ({
      command:
        (path.startsWith('package.json#') || path === 'package.json' ? manager : 'npm') +
        ' run ' +
        script,
      confidence: 'high',
      evidence: path + '#scripts.' + script,
      gate,
      source: 'workflow',
    }));
  const workspaces = [...roots.keys()].sort(compare).map((path) => ({
    confidence: 'high',
    ecosystem: 'node',
    members: roots.get(path),
    path,
  }));
  return {
    gates: actions,
    hints: dependencies,
    managers,
    manifests,
    modules,
    names,
    refused,
    schema,
    tools: tooling,
    workspaces,
  };
}

try {
  const { request_id, operation, input } = request();
  assert(
    typeof request_id === 'string' &&
      request_id.startsWith('sha256:') &&
      Buffer.byteLength(request_id) === 71,
  );
  let result;
  switch (operation) {
    case 'describe':
      result = {
        capabilities: ['discovery/v1'],
        id: 'lekalo-typescript-discovery',
        operations: ['discovery.describe', 'discovery.inspect'],
        rules_api: [],
        version: '0.1.0',
      };
      break;
    case 'discovery.describe':
      result = { files, reads: ['package.json', 'pnpm-workspace.yaml'], schema };
      break;
    case 'discovery.inspect':
      result = discover(input);
      break;
    default:
      throw Error();
  }
  process.stdout.write(JSON.stringify({ protocol, request_id, result }));
} catch {
  process.stderr.write('Invalid discovery request\n');
  process.exitCode = 1;
}
