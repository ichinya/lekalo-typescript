import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const expected = new URL('../../../host-tests/tests/fixtures/managed/planner/expected/', import.meta.url);
const renderer = fileURLToPath(new URL('../../../runtime/managed-render.cjs', import.meta.url));

function invoke(operation, input) {
  const request = {protocol: 'lekalo/runtime/v1', request_id: 'renderer-test', operation, input};
  const response = JSON.parse(execFileSync(process.execPath, [renderer], {
    input: JSON.stringify(request), encoding: 'utf8',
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

test('the README service configuration locks the packaged renderer', {
  skip: !process.env.LEKALO_OBSERVED_TEST_BIN && 'requires the host CLI',
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'lekalo-managed-config-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
  const section = readme.split('### Managed planner renderer\n')[1];
  const example = JSON.parse(section.match(/```json\n([\s\S]*?)\n```/)[1]);
  const command = example.services['managed/node-typescript'].command;
  assert.deepEqual(command, ['node', '/opt/lekalo-typescript/runtime/managed-render.cjs']);
  command[1] = renderer;
  writeFileSync(join(root, 'lekalo.yaml'), JSON.stringify(example));
  execFileSync(process.env.LEKALO_OBSERVED_TEST_BIN, ['runtime', 'lock', '--project', '.'], {cwd: root, timeout: 120_000});
  const lock = JSON.parse(readFileSync(join(root, 'lekalo.runtime.lock'), 'utf8'));
  const service = lock.services['managed/node-typescript'];
  assert.equal(service.description.id, 'lekalo-typescript-managed');
  assert.deepEqual(service.description.operations, ['managed.layout', 'managed.render']);
});
