import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';

const expected = new URL('../../../host-tests/tests/fixtures/managed/planner/expected/', import.meta.url);
const renderer = fileURLToPath(new URL('../../../runtime/managed-render.cjs', import.meta.url));

function invoke(operation, input, entry = renderer, cwd) {
  const request = {protocol: 'lekalo/runtime/v1', request_id: 'renderer-test', operation, input};
  const response = JSON.parse(execFileSync(process.execPath, [entry], {
    cwd, input: JSON.stringify(request), encoding: 'utf8',
  }));
  assert.equal(response.protocol, request.protocol);
  assert.equal(response.request_id, request.request_id);
  return response.result;
}

function plannerRequest(extensions = []) {
  const values = {focus_task: {id: 't-1', title: 'Focus'}, complete_task: {done: true, id: 't-2'}};
  const requirements = Object.entries(values).map(([name, sample]) => {
    const fields = Object.entries(sample).map(([key, value]) => ({from: key, to: key, type: typeof value}));
    const pairs = Object.entries(sample).map(([key, value]) => [key, JSON.stringify(value)]);
    return {id: 'planner.' + name, name, fields, sample: {input: pairs, output: pairs}};
  });
  return {
    module: 'planner', target: 'node-typescript', recipe: {id: 'planner-basic', version: '1', digest: 'sha256:' + '3'.repeat(64)},
    generatedRoot: 'apps/planner/gen', extensions, requirements,
  };
}

test('managed planner returns both reviewed handlers and both tests', () => {
  const {artifacts} = invoke('managed.render', plannerRequest());
  assert.deepEqual(artifacts.map(a => [a.id, a.nativeSymbol]), [
    ['planner.focus_task', 'focusTask'],
    ['planner.complete_task', 'completeTask'],
  ]);
  const layout = invoke('managed.layout', {});
  assert.deepEqual(layout, {
    implementation: {directory: 'src', suffix: '.ts'},
    test: {directory: 'test', suffix: '.test.ts'},
  });
  for (const artifact of artifacts) {
    const stem = artifact.id.split('.')[1].replaceAll('_', '-');
    for (const role of ['implementation', 'test']) {
      const file = new URL(stem + layout[role].suffix, expected);
      assert.equal(artifact[role], readFileSync(file, 'utf8'));
    }
  }
});

test('managed integer fields use number and require safe samples on both sides', () => {
  const request = plannerRequest();
  const requirement = {
    id: 'planner.counter', name: 'counter',
    fields: [{from: 'count', to: 'total', type: 'integer'}],
    sample: {input: [['count', '42']], output: [['total', '42']]},
  };
  request.requirements = [requirement];
  const [artifact] = invoke('managed.render', request).artifacts;
  assert.match(artifact.implementation, /count: number;/);
  assert.match(artifact.implementation, /total: number;/);
  requirement.sample.output[0][1] = '9007199254740993';
  assert.throws(() => invoke('managed.render', request), {status: 2});
  requirement.sample.output[0][1] = '42';
  requirement.sample.input[0][1] = '1.5';
  assert.throws(() => invoke('managed.render', request), {status: 2});
});

test('generated handler and test execute hooks from local and nested directories', t => {
  const root = mkdtempSync(join(tmpdir(), 'lekalo-managed-bindings-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const request = plannerRequest();
  request.requirements = request.requirements.slice(0, 1);
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const generated = join(root, request.generatedRoot);
  for (const dir of ['src/hooks', 'test/hooks']) mkdirSync(join(generated, dir), {recursive: true});
  for (const [file, symbol] of [
    ['src/local.ts', 'localHook'], ['src/hooks/nested.ts', 'nestedHook'],
    ['test/local.ts', 'testHook'], ['test/hooks/nested.ts', 'nestedTestHook'],
  ]) {
    writeFileSync(join(generated, file), 'export function ' + symbol + '(input: object) { return input; }\n');
    request.extensions.push({symbol, binding: request.generatedRoot + '/' + file, validated: true});
  }
  const {artifacts: [artifact]} = invoke('managed.render', request);
  writeFileSync(join(generated, 'src/focus-task.ts'), artifact.implementation);
  const entry = join(generated, 'test/focus-task.test.ts');
  writeFileSync(entry, artifact.test);
  execFileSync(process.execPath, [entry], {cwd: root, timeout: 30_000});
});

function managedExamples() {
  const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
  const section = readme.split('### Managed planner renderer\n')[1];
  return [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
}

test('the README command configuration locks the standalone renderer', {
  skip: !process.env.LEKALO_OBSERVED_TEST_BIN && 'requires the host CLI',
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'lekalo-managed-config-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const [, example] = managedExamples();
  const command = example.services['managed/node-typescript'].command;
  assert.deepEqual(command, ['node', '/opt/lekalo-typescript/runtime/managed-render.cjs']);
  command[1] = renderer;
  writeFileSync(join(root, 'lekalo.yaml'), JSON.stringify(example));
  execFileSync(process.env.LEKALO_OBSERVED_TEST_BIN, ['runtime', 'lock', '--project', '.'], {cwd: root, timeout: 120_000});
  const lock = JSON.parse(readFileSync(join(root, 'lekalo.runtime.lock'), 'utf8'));
  const service = lock.services['managed/node-typescript'];
  assert.equal(service.description.id, 'lekalo-typescript-managed');
  assert.deepEqual(service.description.operations, ['managed.inspectAdapter', 'managed.inspectBinding',
    'managed.layout', 'managed.nativeSymbol', 'managed.render']);
});

test('a path package serves managed operations and portable component rules from the same entry', {
  skip: !process.env.LEKALO_OBSERVED_TEST_BIN && 'requires the host CLI',
}, t => {
  const cli = process.env.LEKALO_OBSERVED_TEST_BIN;
  const root = mkdtempSync(join(tmpdir(), 'lekalo-managed-package-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const project = join(root, 'project');
  const env = {...process.env, LEKALO_PACKAGE_HOME: join(root, 'cache')};
  delete env.LEKALO_PROJECT;
  delete env.LEKALO_SERVICES;
  for (const dir of ['app', 'policy']) mkdirSync(join(project, dir), {recursive: true});
  const write = (path, value) => writeFileSync(join(project, path), JSON.stringify(value));
  const fixture = JSON.parse(readFileSync(new URL('../../../test/portable-contract.json', import.meta.url)));
  const [config] = managedExamples();
  assert.equal(config.services['managed/node-typescript'], 'gh/ichinya/lekalo-typescript');
  const runtime = 'path:' + fileURLToPath(new URL('../../../', import.meta.url));
  config.services['managed/node-typescript'] = runtime;
  config.components = {app: {path: 'app', runtime, rules: ['path:' + join(project, 'policy')]}};
  write('lekalo.yaml', config);
  write('policy/lekalo.package.json', {schema:'lekalo/package/v1', id:'test-rules', version:'1.0.0', kind:'rules', rules:'rules.json', files:['rules.json']});
  write('policy/rules.json', fixture.rules);
  writeFileSync(join(project, 'app', fixture.path), fixture.valid);
  const run = command => execFileSync(cli, ['runtime', command, '--project', '.'], {cwd: project, env, timeout: 180_000});
  run('lock');
  run('check');
  const lock = JSON.parse(readFileSync(join(project, 'lekalo.runtime.lock')));
  const service = lock.services['managed/node-typescript'];
  assert.equal(service.description.id, 'lekalo-typescript');
  assert.deepEqual(Object.keys(service.description).sort(), ['binding_apis','capabilities','id','operations','rules_api','version']);
  assert.deepEqual(service.description.binding_apis, ['lekalo-typescript.queries/v1','typescript.exported-factories/v1','typescript.static-router/v1']);
  assert.deepEqual([...service.description.operations].sort(), ['check','managed.inspectAdapter','managed.inspectBinding','managed.layout','managed.nativeSymbol','managed.render','target.version']);
  assert.equal(service.package.digest, lock.components.app.runtime.package.digest);
  const installed = join(env.LEKALO_PACKAGE_HOME, service.package.digest.slice('sha256:'.length), 'runtime', 'entry.cjs');
  for (const version of ['4.5', '5.0', '5.9', '7.0.2', 'es2020', 'es2024', 'esnext']) {
    assert.deepEqual(invoke('target.version', {version}, installed, root), {version, supported: true}, version);
  }
  for (const version of ['4.4', '8.0', '5', 'es5']) {
    assert.deepEqual(invoke('target.version', {version}, installed, root), {version, supported: false}, version);
  }
  const bytes = Buffer.from('export const hook = () => true;');
  writeFileSync(join(root, 'lekalo-source'), bytes);
  const input = {path:'app/hook.ts', sourceFile:'lekalo-source', sourceDigest:'sha256:'+createHash('sha256').update(bytes).digest('hex'),
    symbol:'hook', exportName:null};
  assert.deepEqual(invoke('managed.inspectBinding', input, installed, root), {callable:true});
});

function stagedService(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lekalo-managed-syntax-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const entry = join(dir, 'service.cjs');
  copyFileSync(renderer, entry);
  const handle = (operation, input) => invoke(operation, input, entry, dir);
  function source(text, path = 'src/hooks.ts') {
    const bytes = Buffer.from(text);
    writeFileSync(join(dir, 'lekalo-source'), bytes);
    return {path, sourceFile: 'lekalo-source', sourceDigest: 'sha256:' + createHash('sha256').update(bytes).digest('hex')};
  }
  function checkBinding(text, path) {
    return handle('managed.inspectBinding', {...source(text, path), symbol: 'hook', exportName: null}).callable;
  }
  return {source, handle, checkBinding};
}

test('managed binding qualification resolves named local values in each module', t => {
  const {checkBinding, handle, source} = stagedService(t);
  for (const text of [
    'export function hook(value: unknown) { return value }',
    'export async function hook() {}',
    'export let unused = 0, hook = async (x: string): Promise<string> => x;',
    'export const hook = (function (v) { return v });',
    'const local = () => 1; export {local as hook};',
    'function hook() { return 1 } export {hook};',
    'export {local as hook}; function local() {}',
    'void 0; export function hook() {}',
    'function local(x) { return x }; export {\n local as hook\n};',
    'export const hook = ((): number => 0) as () => number;',
  ]) assert.equal(checkBinding(text), true, text);

  for (const text of [
    'export default function hook() {}',
    'export class hook {}',
    'class hook {}; export {hook};',
    'export declare function hook(): void;',
    'function hook() {}; export type {hook};',
    'function hook() {}; export {type hook};',
    'export {hook} from "./other.js";',
    'function hook() {}; export {hook} from "./other.js";',
    'export {hook};',
    'export const hook = (7);',
    'const hook = "function hook() {}"; export {hook};',
    'function f() {function hook() {}} export {hook};',
    'export const unrelated = 7; function hook() {}',
    'export function outer() {function hook(){}} export const hook = 7;',
    'const f = function hook() {}; export {hook};',
    'const f = (function hook() {}); export {hook};',
    'function f(){ return /function hook(x)/ } export {hook};',
    '/* export function hook() {} */ export {};',
    'const s = `export function hook() {}`; export {};',
    'export const hook = unknownValue;',
    'export function hook( {',
  ]) assert.equal(checkBinding(text), false, text);

  assert.equal(checkBinding('export const hook = () => <div/>;', 'src/View.tsx'), true);
  assert.equal(checkBinding('export const hook = () => <div/>;', 'src/View.jsx'), true);
  assert.equal(checkBinding('export function hook(value: number) {}', 'src/view.js'), false);
  assert.equal(checkBinding('export function hook() {}', 'src/view.mjs'), true);
  assert.equal(checkBinding('export function hook() {}', 'src/view.d.ts'), false);
  assert.equal(checkBinding('export function hook() {}', 'src/view.unknown'), false);
  assert.equal(handle('managed.inspectBinding', {...source('const f=()=>0; export {f as "bad-name"}'),
    symbol: 'anything', exportName: 'bad-name'}).callable, false);
  assert.equal(handle('managed.inspectBinding', {...source([255]), symbol: 'hook', exportName: null}).callable, false);
  const binding = {...source('export const hook = () => true;'), symbol: 'hook', exportName: null};
  assert.throws(() => handle('managed.inspectBinding', {...binding, sourceFile: 'src/hooks.ts'}));
  assert.throws(() => handle('managed.inspectBinding', {...binding, sourceDigest: 'sha256:' + '0'.repeat(64)}));
});

test('managed adapter inspection recognizes lifecycle declarations and the handshake', t => {
  const {source, handle} = stagedService(t);
  const operations = ['describe', 'validate', 'verify', 'generate'];
  const manifest = 'operations: ["describe", "validate", "verify", "generate"]';
  const inspect = text => handle('managed.inspectAdapter', source(text, 'adapters/entry.mjs'));
  for (const text of [
    'const capabilities = {' + manifest + ', protocol_version: "0.3.2"};',
    'export const operations = ["describe","validate","verify","generate"]; const result={protocol_version: 1};',
    'export function describe() {}; export function validate() {}; export function verify() {}; export function generate() {}; const response={protocol_version: 1};',
    'const handler = {describe(){}, async validate(){}, verify: ()=>true, generate: function(){}}; const result={protocol_version: 1};',
  ]) assert.deepEqual(inspect(text), {operations, protocolVersion: true});
  for (const text of [
    '// describe validate verify generate protocol_version\nexport {};',
    'const s="describe validate verify generate protocol_version";',
    'const ops = {describe: 1, validate: 1, verify: 1, generate: 1};',
    'const ops = ["describe", "validate", "verify", "generate"];',
    'console.log("describe"); const regex = /generate\\(\\)/;',
    'const data = `operations: ["describe", "validate", "verify", "generate"]`;',
    'const obj = {' + manifest + ', protocol_version: 1;',
  ]) assert.deepEqual(inspect(text), {operations: [], protocolVersion: false}, text);
  assert.deepEqual(inspect('const c = {' + manifest + ', protocol_versions: []}'), {operations, protocolVersion: false});
  assert.deepEqual(inspect('console.log("describe"); const c = { operations:["validate","verify","generate"], protocol_version: 1 }'),
    {operations: ['validate', 'verify', 'generate'], protocolVersion: true});
  assert.deepEqual(handle('managed.inspectAdapter', source('const result={ ' + manifest + ' as const, protocol_version: 1 }')),
    {operations, protocolVersion: true});
  assert.deepEqual(handle('managed.inspectAdapter', source('type API={describe():void;protocol_version:string}')),
    {operations: [], protocolVersion: false});
});

test('the isolated managed service parses pinned bytes without running or resolving project sources', t => {
  const {source, handle} = stagedService(t);
  const binding = source('throw Error("project code ran"); export const legacyHook = async () => 1;', 'absent/hook.ts');
  for (const [symbol, exportName] of [['legacy_hook', null], ['logical_name', 'legacyHook']]) {
    assert.deepEqual(handle('managed.inspectBinding', {...binding, symbol, exportName}), {callable: true});
  }
  assert.deepEqual(handle('managed.nativeSymbol', {symbol: 'planner.complete_task'}), {nativeSymbol: 'completeTask'});
  assert.deepEqual(handle('managed.inspectAdapter', source('throw Error(); const c={operations:["generate"],protocol_version:"1"};', 'absent/adapter.mjs')),
    {operations: ['generate'], protocolVersion: true});
});

test('the full staged adapter reports its declared managed operations', t => {
  const {source, handle} = stagedService(t);
  const bytes = readFileSync(new URL('../adapter.mjs', import.meta.url));
  const manifest = JSON.parse(readFileSync(new URL('../adapter.manifest.json', import.meta.url)));
  const operations = ['describe', 'validate', 'verify', 'generate'].filter(op => manifest.capabilities.operations.includes(op));
  assert.deepEqual(handle('managed.inspectAdapter', source(bytes, 'adapters/entry.mjs')), {operations, protocolVersion: true});
});

test('host replay cases match the packaged managed service', t => {
  const cases = JSON.parse(readFileSync(new URL('../../../test/managed-host.json', import.meta.url), 'utf8'));
  const {source, handle} = stagedService(t);
  const seen = new Set();
  for (const {operation, input, result} of cases) {
    const key = JSON.stringify([operation, input]);
    assert.ok(!seen.has(key), 'duplicate managed request');
    seen.add(key);
    if (input.sourceFile !== undefined) {
      const fixture = input.path === 'adapters/managed.mjs'
        ? readFileSync(new URL('../adapters/managed.mjs', expected))
        : 'export function legacyHook(input) { return input; }\n';
      assert.deepEqual({...input, ...source(fixture, input.path)}, input);
    }
    if (result === null) {
      assert.throws(() => handle(operation, input), error => error.status === 2);
    } else {
      assert.deepEqual(handle(operation, input), result, operation);
    }
  }
  assert.deepEqual(new Set(cases.map(row => row.operation)), new Set(['describe', ...invoke('describe', {}).operations]));
});
