// Independent, manifest-only rules distribution. Never load the legacy compiler bundle.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
const root = fileURLToPath(new URL('..', import.meta.url));
const parse = path => JSON.parse(readFileSync(path, 'utf8'));
const envPaths = ['LEKALO_HONO_PACK', 'LEKALO_ZOD_PACK', 'LEKALO_DRIZZLE_PACK'];
for (const name of [...envPaths, 'LEKALO_PARSER_SDK']) assert.ok(process.env[name], `${name} required`);
const manifests = envPaths.map(name => resolve(process.env[name]));
const expectedPins = ['36576dbde5bad8fc5f4e05d41eb8b8520754f20c','229fc7321a7290ef39d10ed23f9955fae9e1d591','9e10e2948dfc5ab1a6575cea8fe58f0cb2e44c88'];
const parserPin = '1fd977e83e5aea28135ac6ad428cbb4aea491652';
assert.equal(parse(join(root,'lekalo.package.json')).libraries.parser, 'gh/ichinya/lekalo-adapter-sdk#' + parserPin);
for (const [source,pin] of [...manifests.map((p,i)=>[p,expectedPins[i]]),[process.env.LEKALO_PARSER_SDK,parserPin]]) {
  const r = spawnSync('git',['-C',source,'rev-parse','HEAD'],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr); assert.equal(r.stdout.trim(),pin,source);
  const diff = spawnSync('git',['-C',source,'status','--porcelain'],{encoding:'utf8'});
  assert.equal(diff.status,0,diff.stderr);assert.equal(diff.stdout,'',source);
}
function stage(source, destination) {
  const manifest = parse(join(source, 'lekalo.package.json'));
  mkdirSync(destination, {recursive:true});
  for (const path of ['lekalo.package.json', ...manifest.files]) {
    mkdirSync(dirname(join(destination,path)), {recursive:true});
    cpSync(join(source,path), join(destination,path));
  }
  return manifest;
}
const files = [
  {path:'app.ts', content:"import {Hono as Router} from 'hono'; const app = new Router(); app.get('/health', c => c.text('ok'));"},
  {path:'schemas.ts', content:"import {z as validator} from 'zod'; export const Cat = validator.object({});"},
  {path:'tables.ts', content:"import {pgTable as table} from 'drizzle-orm/pg-core'; export const cat = table('cat', {});"}
];
const write = (p,v) => writeFileSync(p, JSON.stringify(v));
function setup(t) {
  const temp = mkdtempSync(join(tmpdir(), 'lekalo-ts-portable-'));
  t.after(() => rmSync(temp,{recursive:true,force:true}));
  const runtime = join(temp,'runtime'), parser = join(runtime,'parser');
  stage(root,runtime);
  cpSync(join(process.env.LEKALO_PARSER_SDK,'runtime/tree-sitter'),join(parser,'runtime/tree-sitter'),{recursive:true});
  const packs = manifests.map((path,i) => {
    const destination = join(temp,`pack-${i}`), manifest = stage(path,destination);
    assert.equal(manifest.kind,'rules');
    assert.equal(manifest.command,undefined);
    assert.deepEqual(readdirSync(destination).sort(), ['contracts','lekalo.package.json']);
    return {path:destination, manifest, wire:{id:manifest.id,version:manifest.version,rules:parse(join(destination,manifest.rules))}};
  });
  assert.deepEqual(readdirSync(runtime).sort(),['lekalo.package.json','parser','runtime']);
  function request(operation,input) {
    return spawnSync(process.execPath,[join(runtime,'runtime/entry.cjs')],{cwd:temp,input:JSON.stringify({protocol:'lekalo/runtime/v1',request_id:'fixture',operation,input}),encoding:'utf8'});
  }
  function call(operation,input) {
    const r=request(operation,input);
    assert.equal(r.status,0,r.stderr); const v=JSON.parse(r.stdout);
    assert.equal(v.request_id,'fixture'); return v.result;
  }
  return {temp,runtime,packs,call,request};
}
test('target.version accepts only the version field', t => {
  const {call,request}=setup(t);
  assert.deepEqual(call('target.version',{version:'5.9'}),{version:'5.9',supported:true});
  assert.deepEqual(call('target.version',{version:'8.0'}),{version:'8.0',supported:false});
  const invalid=request('target.version',{version:'5.9',extra:true});
  assert.ifError(invalid.error);
  assert.equal(invalid.status,2);
  assert.equal(invalid.stdout,'');
});
test('manifest-only runtime composes selected packs, without compiler dependencies',t=>{
  const {packs,call}=setup(t), rules=packs.map(p=>p.wire);
  const described=call('describe',{});
  assert.equal(described.id,'lekalo-typescript');
  assert.ok(described.binding_apis.includes('typescript.static-router/v1'));
  const expected=[{routes:[{method:'GET',path:'/health'}]},{schemas:[{path:'schemas.ts',name:'Cat'}]},{tables:[{path:'tables.ts',name:'cat'}]}];
  for(const selection of [[],[0],[1],[2],[0,2],[0,1,2],[2,1,0]]) {
    const result=call('check',{files,rules:selection.map(i=>rules[i])});
    assert.equal(result.state,'complete');
    assert.deepEqual(Object.keys(result.facts).sort(),selection.map(i=>rules[i].id).sort());
    for (const i of selection) assert.deepEqual(result.facts[rules[i].id][rules[i].rules.checks[0].id],expected[i]);
  }
  // Pure policy is supported only with one explicitly selected compatible provider.
  const unbound=structuredClone(rules[0]);unbound.id='unbound';delete unbound.rules.bindings;
  assert.deepEqual(call('check',{files,rules:[unbound]}),{state:'partial',facts:{}});
  assert.deepEqual(call('check',{files,rules:[rules[1],unbound]}),{state:'partial',facts:{}});
  for (const selection of [[rules[0],unbound],[unbound,rules[0]]]) {
    const result=call('check',{files,rules:selection});
    assert.equal(result.state,'complete');
    assert.deepEqual(result.facts.unbound['health-route'],expected[0]);
  }
  const conflicting=structuredClone(rules[0]);conflicting.id='conflicting';
  assert.deepEqual(call('check',{files,rules:[rules[0],conflicting,unbound]}),{state:'partial',facts:{}});
  const factoryPolicy=structuredClone(rules[1]);factoryPolicy.id='schema-policy';delete factoryPolicy.rules.bindings;
  assert.deepEqual(call('check',{files,rules:[factoryPolicy,rules[1],rules[2]]}).facts['schema-policy']['exported-schema'],expected[1]);
  assert.deepEqual(call('check',{files,rules:[factoryPolicy,rules[2]]}),{state:'partial',facts:{}});
  const typeOnly=files.map((f,i)=>i===0?{...f,content:f.content.replace('import {Hono','import type {Hono')}:f);
  assert.deepEqual(call('check',{files:typeOnly,rules:[rules[0]]}),{state:'partial',facts:{}});
  const invalidRouter=structuredClone(rules[0]);invalidRouter.rules.bindings['typescript.static-router/v1'].methods.get=['GET'];
  assert.deepEqual(call('check',{files,rules:[invalidRouter]}),{state:'partial',facts:{}});
  const invalid=structuredClone(rules[1]);invalid.rules.bindings['typescript.exported-factories/v1'].module=42;
  assert.deepEqual(call('check',{files,rules:[invalid]}),{state:'partial',facts:{}});
  // A differently named provider can supply a typed descriptor without changing the runtime.
  const custom=structuredClone(rules[1]);custom.id='custom-schemas';
  custom.rules.bindings['typescript.exported-factories/v1'].module='another';
  const customSource=files.map((f,i)=>i===1?{...f,content:f.content.replace("'zod'","'another'")}:f);
  assert.deepEqual(call('check',{files:customSource,rules:[custom]}).facts[custom.id]['exported-schema'],expected[1]);
  const unrelated=files.map((f,i)=>i===1?{...f,content:f.content.replace("'zod'","'unrelated'")}:f);
  assert.deepEqual(call('check',{files:unrelated,rules:[rules[1]]}).facts[rules[1].id]['exported-schema'],{schemas:[]});
});
test('escaped module suffixes cannot impersonate a framework import', t => {
  const {packs,call}=setup(t);
  for (const [i, name] of ['hono', 'zod', 'drizzle-orm/pg-core'].entries()) {
    const rule=packs[i].wire;
    const source={...files[i], content:files[i].content.replace(name, name + '\\x2dfake')};
    const result=call('check',{files:[source], rules:[rule]});
    if (i===0) assert.deepEqual(result,{state:'partial',facts:{}});
    else assert.deepEqual(result.facts[rule.id][rule.rules.checks[0].id], i===1 ? {schemas:[]} : {tables:[]});
  }
});

test('comments neither supply a handler nor shift the route path', t => {
  const {packs,call}=setup(t);
  const rule=packs[0].wire;
  const check=args=>call('check',{rules:[rule],files:[{path:'app.ts', content:
    `import {Hono} from 'hono'; const app = new Hono(/* default */); app.get(${args});`}]});
  assert.deepEqual(check("'/health' /* no handler */"), {state:'partial',facts:{}});
  assert.deepEqual(check("/* note */ '/health', c => c.text('ok')").facts[rule.id]['health-route'],
    {routes:[{method:'GET',path:'/health'}]});
});

test('public CLI locks and checks exact selected external packages', {skip:!process.env.LEKALO_BIN},t=>{
  const {temp,runtime,packs}=setup(t), project=join(temp,'project'), app=join(project,'app');
  mkdirSync(app,{recursive:true}); for(const f of files) writeFileSync(join(app,f.path),f.content);
  // Parser is resolved by its original immutable Git pin, not by an unmanifested copy.
  rmSync(join(runtime,'parser'),{recursive:true,force:true});
  function run(op,code) {
    const r=spawnSync(resolve(process.env.LEKALO_BIN),['--json','runtime',op],{cwd:project,env:{...process.env,LEKALO_PACKAGE_HOME:join(temp,'cache')},encoding:'utf8',timeout:180000});
    assert.ifError(r.error); assert.equal(r.status,code,r.stderr||r.stdout);return JSON.parse(code===0?r.stdout:r.stderr);
  }
  const portablePolicy=join(temp,'policy');mkdirSync(portablePolicy);
  const policy=structuredClone(packs[0].wire.rules);delete policy.bindings;
  write(join(portablePolicy,'lekalo.package.json'),{schema:'lekalo/package/v1',id:'health-policy',version:'1.0.0',kind:'rules',files:['rules.json'],rules:'rules.json'});
  write(join(portablePolicy,'rules.json'),policy);
  for(const selection of [[],[0],[1],[2],[0,1,2],[0,1,2,'policy']]) {
    rmSync(join(project,'lekalo.runtime.lock'),{force:true});
    write(join(project,'lekalo.yaml'),{schema:'lekalo/runtime-config/v1',components:{app:{path:'app',runtime:`path:${runtime}`,rules:selection.map(i=>`path:${i==='policy'?portablePolicy:packs[i].path}`)}}});
    run('lock',0);run('check',0);
  }
  for(const i of [0,1,2]) {
    const f=files[i];writeFileSync(join(app,f.path),'// no matching declaration');
    const result=run('check',1);
    assert.ok(result.diagnostics.some(d=>d.id==='runtime.rule-failed'&&d.data.component==='app'&&d.data.package===packs[i].manifest.id),JSON.stringify(result));
    writeFileSync(join(app,f.path),f.content);
  }
  run('check',0);
});
