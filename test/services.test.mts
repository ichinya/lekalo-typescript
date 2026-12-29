import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const request_id = 'sha256:' + '1'.repeat(64);
function run(
  service: string,
  operation: string,
  input: unknown,
  replacement?: string,
) {
  const script = fileURLToPath(
    new URL('../services/' + service + '.mts', import.meta.url),
  );
  let text = JSON.stringify({
    protocol: 'lekalo/runtime/v1',
    request_id,
    operation,
    input,
  });
  if (replacement) text = text.replace('"integer"', replacement);
  return spawnSync(process.execPath, [script], {
    input: text,
    encoding: 'utf8',
  });
}

test('discovery keeps workspace members, lockfile priority and manifest order', () => {
  const files = [
    {
      path: 'package.json',
      value: {
        name: 'app',
        workspaces: ['libs/*', '', 1],
        dependencies: { react: '1', unknown: '1' },
        devDependencies: { typescript: '1' },
        peerDependencies: { vue: '1' },
        scripts: { test: 'never-execute', build: { unexpected: true } },
      },
    },
    { path: 'libs/deno.jsonc' },
    { path: 'z/yarn.lock' },
    { path: 'pnpm-lock.yaml' },
  ];
  const schema = 'lekalo/discovery/v1';
  const inspect = (files: unknown[]) =>
    run('lekalo-typescript-discovery', 'discovery.inspect', { schema, files });
  const reply = inspect(files);
  assert.equal(reply.status, 0, reply.stderr);
  const { result, request_id: id } = JSON.parse(reply.stdout);
  assert.equal(id, request_id);
  assert.deepEqual(
    result.manifests.map((m: { detail: string }) => m.detail),
    ['node', 'deno'],
  );
  assert.deepEqual(result.workspaces[0].members, ['libs/*']);
  assert.equal(result.workspaces[0].path, '.');
  assert.equal(result.managers.length, 2);
  assert.deepEqual(
    result.hints.map((h: { label: string; field: string }) => [
      h.label,
      h.field,
    ]),
    [
      ['react', 'dependencies'],
      ['typescript', 'devDependencies'],
      ['vue', 'peerDependencies'],
    ],
  );
  assert.deepEqual(
    result.gates.map((g: { command: string }) => g.command),
    ['pnpm run build', 'pnpm run test'],
  );
  const nested = inspect([
    { path: 'package.json', value: { workspaces: { packages: ['api'] } } },
  ]);
  assert.deepEqual(JSON.parse(nested.stdout).result.workspaces[0].members, [
    'api',
  ]);
  assert.equal(inspect([{}]).status, 1);
  assert.equal(inspect(Array(10001).fill({ path: 'x' })).status, 1);
});

test('render preserves signed 64-bit literals without rounding', () => {
  function render(integer: string) {
    return run(
      'lekalo-expressions-node',
      'expressions.render',
      {
        identity: 'test',
        schema: 'lekalo/expression-projection/v1',
        records: [
          {
            id: 'value',
            params: [],
            result: { Scalar: 'Int' },
            body: { Int: 'integer' },
          },
        ],
      },
      integer,
    );
  }
  for (const n of [
    '9007199254740993',
    '9223372036854775807',
    '-9223372036854775808',
  ]) {
    const reply = render(n);
    assert.equal(reply.status, 0, reply.stderr);
    assert.ok(JSON.parse(reply.stdout).result.program.includes('(' + n + 'n)'));
  }
  for (const n of [
    '-0',
    '1e0',
    '1.2',
    '9223372036854775808',
    '-9223372036854775809',
  ]) {
    const reply = render(n);
    assert.equal(reply.status, 1);
    assert.equal(reply.stdout, '');
  }
});
