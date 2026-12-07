import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import renderer from '../../../runtime/managed-render.cjs';

const expected = new URL('../../../host-tests/tests/fixtures/managed/planner/expected/', import.meta.url);

test('managed planner handlers and tests retain their reviewed bytes', () => {
  const values = {focus_task: {id:'t-1', title:'Focus'}, complete_task:{done:true, id:'t-2'}};
  const request = {
    module:'planner', target:'node-typescript', recipe:{id:'planner-basic', version:'1', digest:'sha256:' + '3'.repeat(64)},
    generatedRoot:'apps/planner/gen', extensions:[],
    requirements:Object.entries(values).map(([name, sample]) => {
      const pairs = Object.entries(sample).map(([key,value]) => [key,JSON.stringify(value)]);
      return {id:'planner.' + name, name, fields:Object.entries(sample).map(([key,value]) => ({
        from:key, to:key, type:typeof value})), sample:{input:pairs,output:pairs}};
    }),
  };
  const {artifacts} = renderer.handle('managed.render', request);
  const layout = renderer.handle('managed.layout', {});
  for (const artifact of artifacts) {
    const stem = artifact.id.split('.')[1].replaceAll('_','-');
    for (const role of ['implementation','test']) {
      const file = new URL(stem + layout[role].suffix, expected);
      assert.equal(artifact[role], readFileSync(file, 'utf8'));
    }
  }
});
