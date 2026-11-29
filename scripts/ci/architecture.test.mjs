import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync,realpathSync,copyFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {moduleReferences,checkArchitecture} from './architecture.mjs';
import {ownershipInventory,sqlStatements,issueKey} from './sql-ownership.mjs';
import {installations,sharedReads,sharedObservations,projections,finiteInstallations,schemaMaintenance,nonSqlCalls} from './sql-ownership-policy.mjs';
import * as sqlPolicy from './sql-ownership-policy.mjs';

const cli=fileURLToPath(new URL('./architecture.mjs',import.meta.url));
const repository=fileURLToPath(new URL('../..',import.meta.url));
const productionSql=ownershipInventory(repository);
const productionOwners=new Map(productionSql.owners.map(item=>[item.declaration,item.owner]));
const fixtureSqlPolicy={...sqlPolicy,storageConstructions:[],importedHelpers:[],consumerScopes:{},nonSqlCalls:nonSqlCalls.filter(proof=>proof.from==='apps/server/src/config-service.ts'),schemaMaintenance:schemaMaintenance.filter(grant=>grant.installer!=='AssistantTasks.constructor')};
function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-architecture-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const write=(path,text)=>{mkdirSync(join(root,path,'..'),{recursive:true});writeFileSync(join(root,path),text);};
  write('tsconfig.json',JSON.stringify({compilerOptions:{module:'ESNext',moduleResolution:'Bundler',baseUrl:'.',paths:{'@agent-entry':['packages/agent/src/index.ts'],'@host/*':['apps/server/src/*']}}}));
  write('packages/agent/src/index.ts','export const value=1; export interface Shape {}');
  write('packages/agent/src/consumer.ts','export const ready=true;');
  write('apps/server/src/index.ts',"import {buildApp} from './app.js'; buildApp();");
  write('apps/server/src/app.ts','export interface QueryAgent {} export const buildApp=()=>{};');
  write('apps/server/src/domain.ts',"const domainSql='DELETE FROM domain_rows WHERE id = ?'; export {domainSql};");
  write('apps/desktop/src/contracts.ts',"export type {AskCommand} from './contracts/ask';");
  write('apps/desktop/src/contracts/ask.ts',"export type AskCommand='start';");
  write('apps/desktop/src/ask.ts',"export const run=()=>{}; export type AskCommand='start';");
  write('apps/web/src/main.tsx',"import './features/bootstrap';");
  write('apps/web/src/features/bootstrap.tsx',"import {view} from './runtime'; export const ready=Promise.resolve(view);");
  write('apps/web/src/features/runtime.tsx','export const view=()=>null;');
  write('apps/web/src/features/entries.ts','export const entries=[];');
  write('apps/web/src/consumer.ts',"import {view} from './features/runtime'; export {view};");
  const current=JSON.parse(readFileSync(new URL('../../packages/shared/package.json',import.meta.url),'utf8'));
  const exports=Object.fromEntries(Object.keys(current.exports).map(name=>[name,{import:name==='./config-file'?'./dist/config-file.js':'./dist/index.js'}]));
  write('packages/shared/package.json',JSON.stringify({name:'@mote/shared',exports}));
  write('packages/shared/src/index.ts',"export * from './browser-helper.js'; export type {Configuration} from './config-file.js';");
  write('packages/shared/src/browser-helper.ts','export const browserValue=1;');
  write('packages/shared/src/config-file.ts',"import {readFileSync} from 'node:fs'; export interface Configuration {} export {readFileSync};");
  write('scripts/ci/architecture-baseline.json','[]');
  // The real CLI includes SQL ownership. Isolate its production installer
  // inventory here so the import-boundary negatives still test the real CLI.
  for(const [file,names] of Object.entries(installations))write('apps/server/src/'+file,names.map((name,index)=>{
    const tables=Object.entries(productionSql.tables).filter(([,table])=>table.installer===name).map(([table])=>`CREATE TABLE ${table}(id TEXT);`).join('');
    return `export const ${name}={owner:'${productionOwners.get(name)}',install:install${index}}; function install${index}(db){db.exec(${JSON.stringify(tables)});}`;
  }).join('\n'));
  for(const [file,names] of Object.entries(installations))if(names.some(name=>finiteInstallations.includes(name)))
    write('apps/server/src/'+file,readFileSync(join(repository,'apps/server/src/'+file),'utf8').replace(/^import .*;\n/gm,''));
  for(const projection of projections){
    const source=readFileSync(join(repository,'apps/server/src/'+projection.file),'utf8').replace(/^import .*;\n/gm,'');
    write('apps/server/src/'+projection.file,source);
    write('apps/server/src/'+projection.activationFile,`export const ${projection.activation}={activation:{featureId:${JSON.stringify(projection.feature)}}};`);
  }
  for(const proof of fixtureSqlPolicy.nonSqlCalls)write(proof.from,readFileSync(join(repository,proof.from),'utf8'));
  const catalog='apps/server/src/material-catalog.ts',catalogSource=readFileSync(join(repository,catalog),'utf8');
  const facet=sqlStatements(catalog,catalogSource).find(statement=>statement.fingerprint===sharedReads.find(grant=>grant.from===catalog).symbol);
  write(catalog,readFileSync(join(root,catalog),'utf8')+`\nfunction fixtureFacet(db){db.prepare(${facet.expression});}`);
  const sql=ownershipInventory(root,fixtureSqlPolicy),known=new Map(sql.issues.map(issue=>[issueKey(issue),issue]));
  const matching=(grants,rule,kind)=>grants.filter(grant=>{
    const exact=known.get(issueKey({...grant,rule,...(kind?{kind}:{})}));
    return exact&&(!grant.scope||grant.scope===exact.scope)&&(!grant.scopeFingerprint||grant.scopeFingerprint===exact.scopeFingerprint);
  });
  const configuration={...fixtureSqlPolicy,
    sharedReads:matching(sharedReads,'sql-cross-owner','read'),
    sharedObservations:matching(sharedObservations,'sql-cross-owner','observe'),
    schemaMaintenance:matching(fixtureSqlPolicy.schemaMaintenance,'sql-schema-maintenance')};
  const grants=new Set([...configuration.sharedReads.map(item=>({...item,rule:'sql-cross-owner',kind:'read'})),...configuration.sharedObservations.map(item=>({...item,rule:'sql-cross-owner',kind:'observe'})),...configuration.schemaMaintenance.map(item=>({...item,rule:'sql-schema-maintenance'}))].map(issueKey));
  const debt=sql.issues.filter(issue=>!grants.has(issueKey(issue))).map(({line,...issue})=>({...issue,reason:'Generated architecture fixture'}));
  write('scripts/ci/sql-ownership-baseline.json',JSON.stringify(debt));
  write('scripts/ci/sql-ownership-map.json',JSON.stringify({owners:sql.owners,tables:sql.tables}));
  // Run the identical entrypoint code with generated-fixture policy. Production
  // Task/class/import proofs belong to the full production-copy tests.
  for(const file of ['architecture.mjs','sql-ownership.mjs'])copyFileSync(join(repository,'scripts/ci',file),join(root,'scripts/ci',file));
  write('scripts/ci/sql-ownership-policy.mjs',Object.entries(configuration).map(([name,value])=>`export const ${name}=${JSON.stringify(value)};`).join('\n'));
  symlinkSync(join(repository,'node_modules'),join(root,'node_modules'),'dir');
  return {root,write,check:baseline=>checkArchitecture(root,baseline??[]),run:()=>spawnSync(process.execPath,[join(root,'scripts/ci/architecture.mjs')],{cwd:root,encoding:'utf8'})};
}
const rule=result=>result.violations.map(issue=>issue.rule);

test('AST classifies explicit type dependencies separately from runtime aliases, exports, require and dynamic import',()=>{
  const source=`
    import type {Shape as Renamed} from './one';
    import {type Shape,type Other as Alias} from './two';
    import {type Shape,value as runtimeAlias} from './three';
    import './four';
    export type * from './five';
    export {type Shape as Alias} from './six';
    export {type Shape,value as renamedValue} from './seven';
    export * as namespace from './eight';
    type Inline = typeof import('./nine').value;
    import type OldShape = require('./ten');
    import OldRuntime = require('./eleven');
    const target='./twelve' as const; const alias=target; await import(alias);
    const load=require; load('./thirteen');
    // import('./not-a-module');
    const prose="import('./also-not-a-module')";
  `;
  assert.deepEqual(moduleReferences('generated.ts',source).map(({specifier,kind})=>[specifier,kind]),[
    ['./one','type'],['./two','type'],['./three','runtime'],['./four','runtime'],['./five','type'],['./six','type'],['./seven','runtime'],['./eight','runtime'],['./nine','type'],['./ten','type'],['./eleven','runtime'],['./twelve','runtime'],['./thirteen','runtime'],
  ]);
  assert.equal(moduleReferences('generated.d.ts',"import {Shape} from './one'; export {Shape};")[0].kind,'type');
});

test('Agent runtime import cycles are rejected while erased type cycles stay valid',t=>{
  const f=fixture(t);
  f.write('packages/agent/src/cycle-a.ts',"import './cycle-b.js'; export const a=1;");
  f.write('packages/agent/src/cycle-b.ts',"import './cycle-a.js'; export const b=1;");
  const cyclic=f.check();
  assert.deepEqual(rule(cyclic),['agent-import-cycle']);
  assert.equal(cyclic.violations[0].kind,'runtime');
  const chain=cyclic.violations[0].chain;
  assert.ok(chain.includes('packages/agent/src/cycle-a.ts')&&chain.includes('packages/agent/src/cycle-b.ts'));
  assert.equal(chain[0],chain.at(-1));
  f.write('packages/agent/src/cycle-b.ts',"import type {a} from './cycle-a.js'; export const b=1;");
  assert.deepEqual(f.check().violations,[]);
});

test('every runtime assembly syntax is rejected, including tsconfig aliases and computed constant paths',async t=>{
  const sources=[
    "import './index.js';",
    "import {value as alias} from './index.js'; alias();",
    "export * from './index.js';",
    "export {value as alias} from './index.js';",
    "export * as namespace from './index.js';",
    "await import('./index.js');",
    "const target='./ind'+'ex.js'; const alias=target; await import(alias);",
    "import {value} from '@agent-entry';",
    "require('./index.js');",
    "const load=require; load('./index.js');",
  ];
  for(const source of sources)await t.test(source,t=>{
    const f=fixture(t);f.write('packages/agent/src/consumer.ts',source);
    const result=f.check();assert.deepEqual(rule(result),['agent-no-assembly-import']);
    assert.equal(result.violations[0].to,'packages/agent/src/index.ts');
  });
});

test('erased type edges, legal Server composition and domain SQL remain valid',t=>{
  const f=fixture(t);
  f.write('packages/agent/src/consumer.ts',"import type {Shape} from '@agent-entry'; export {type Shape as Alias} from './index.js'; export type * from './index.js'; type Inline=import('./index.js').Shape;");
  f.write('apps/server/src/domain.ts',"import {type QueryAgent} from './app.js'; type Agent=typeof import('./app.js').buildApp; const sql='DELETE FROM domain_rows';");
  f.write('apps/server/src/start-server.ts',"import {buildApp} from './app.js'; buildApp();");
  assert.deepEqual(f.check().violations,[]);
});

test('Server domain aliases and re-export barrels cannot import runtime assembly',t=>{
  const f=fixture(t);
  f.write('apps/server/src/domain.ts',"export {buildApp as build} from '@host/app';");
  assert.deepEqual(rule(f.check()),['server-no-assembly-import']);
  f.write('apps/server/src/domain.ts',"export * from './index.js';");
  assert.deepEqual(rule(f.check()),['server-no-assembly-import']);
});

test('server app.ts stays a host launcher and cannot import business modules',t=>{
  const f=fixture(t);
  f.write('apps/server/src/host.ts','export const buildHost=()=>{};');
  f.write('apps/server/src/app.ts',"import {buildHost} from './host.js'; export const buildApp=()=>buildHost();");
  assert.deepEqual(f.check().violations,[]);
  f.write('apps/server/src/domain.ts','export const domain=()=>{};');
  f.write('apps/server/src/app.ts',"import {domain} from './domain.js'; export const buildApp=()=>domain();");
  assert.deepEqual(rule(f.check()),['server-app-no-business-import']);
});

test('server host allows infrastructure but rejects new domain imports through every module syntax',async t=>{
  const sources=[
    "import './domain.js';",
    "import {domainSql} from '@host/domain';",
    "export * from './domain.js';",
    "export type {Domain} from '@host/domain';",
    "type Domain=import('./domain.js').Domain;",
    "const target='./domain.js'; await import(target);",
    "require('./domain.js');",
    "import './assembly/new-domain.js';",
    "import './features/new-domain.js';",
  ];
  for(const source of sources)await t.test(source,t=>{
    const f=fixture(t);
    f.write('apps/server/src/domain.ts','export const domainSql=1;export interface Domain {}');
    f.write('apps/server/src/assembly/new-domain.ts','export const domain=1;');
    f.write('apps/server/src/features/new-domain.ts','export const feature=1;');
    f.write('apps/server/src/host.ts',source);
    assert.deepEqual(rule(f.check()),['server-host-allowlist']);
  });
});

test('host exceptions pin existing edges, reject additions and become stale when removed',t=>{
  const f=fixture(t);
  f.write('apps/server/src/config.ts','export interface Config {}');
  f.write('apps/server/src/bootstrap.ts','export const bootstrap=()=>{};');
  f.write('apps/server/src/server-resources.ts','export class ServerResources {}');
  f.write('apps/server/src/host.ts',"import 'node:fs';import Fastify from 'fastify';import type {Config} from './config.js';import {bootstrap} from './bootstrap.js';import {ServerResources} from './server-resources.js';");
  assert.deepEqual(f.check().violations,[]);
  const infrastructure=readFileSync(join(f.root,'apps/server/src/host.ts'),'utf8');
  f.write('apps/server/src/host.ts',infrastructure+"import './domain.js';");
  const [{rule:issueRule,from,to,kind}]=f.check().violations;
  const baseline=[{rule:issueRule,from,to,kind,reason:'Existing domain awaits its owned activation.'}];
  assert.deepEqual(f.check(baseline).violations,[]);
  f.write('apps/server/src/new-business.ts','export const value=1;');
  f.write('apps/server/src/host.ts',infrastructure+"import './domain.js';import './new-business.js';");
  assert.deepEqual(f.check(baseline).violations.map(issue=>issue.to),['apps/server/src/new-business.ts']);
  f.write('scripts/ci/architecture-baseline.json',JSON.stringify(baseline));
  const rejected=f.run();
  assert.equal(rejected.status,1);
  assert.match(rejected.stderr,/server-host-allowlist: apps\/server\/src\/host.ts:\d+ -> apps\/server\/src\/new-business.ts/);
  f.write('apps/server/src/host.ts',infrastructure);
  assert.deepEqual(f.check(baseline).stale,baseline,'a removed host dependency must shrink the baseline');
});

test('Desktop contracts allow domain leaves and external DTOs, but reject implementation types and runtime imports',t=>{
  const f=fixture(t);
  f.write('apps/desktop/src/contracts/ask.ts',"import type {DiagnosticsStatus} from '@mote/diagnostics'; export type AskCommand='start';");
  assert.deepEqual(f.check().violations,[]);
  f.write('apps/desktop/src/contracts/ask.ts',"export type {AskCommand} from '../ask';");
  assert.deepEqual(rule(f.check()),['desktop-contract-leaf']);
  assert.equal(f.check().violations[0].kind,'type');
  f.write('apps/desktop/src/contracts/ask.ts',"import {run} from '../ask'; export {run};");
  assert.deepEqual(rule(f.check()),['desktop-contract-leaf']);
  assert.equal(f.check().violations[0].kind,'runtime');
});

test('Web consumers can import view runtime; bootstrap and builtin assembly stay at their owners',t=>{
  const f=fixture(t);assert.deepEqual(f.check().violations,[]);
  f.write('apps/web/src/consumer.ts',"export * from './features/bootstrap';");
  assert.deepEqual(rule(f.check()),['web-no-bootstrap-import']);
  f.write('apps/web/src/consumer.ts',"import {view} from './features/runtime'; export {view};");
  f.write('apps/web/src/features/runtime.tsx',"export * from './entries';");
  assert.deepEqual(rule(f.check()),['web-runtime-no-builtins']);
});

test('Web locale boot may load main while consumers and boot cannot bypass main assembly',t=>{
  const f=fixture(t);
  f.write('apps/web/src/boot.ts',"void import('./main');");
  assert.deepEqual(f.check().violations,[]);
  f.write('apps/web/src/consumer.ts',"void import('./main');");
  let result=f.check();
  assert.deepEqual(rule(result),['web-no-bootstrap-import']);
  assert.equal(result.violations[0].from,'apps/web/src/consumer.ts');
  f.write('apps/web/src/consumer.ts',"import './boot';");
  result=f.check();
  assert.deepEqual(rule(result),['web-no-bootstrap-import']);
  assert.equal(result.violations[0].to,'apps/web/src/boot.ts');
  f.write('apps/web/src/consumer.ts','export {};');
  f.write('apps/web/src/boot.ts',"void import('./features/bootstrap');");
  assert.deepEqual(rule(f.check()),['web-no-bootstrap-import']);
});

test('browser export graphs follow runtime barrels to Node builtins while ignoring erased and unused Node-only entries',t=>{
  const f=fixture(t);assert.deepEqual(f.check().violations,[]);
  f.write('packages/shared/src/browser-helper.ts',"export * from './barrel.js';");
  f.write('packages/shared/src/barrel.ts',"export {readFileSync} from 'fs';");
  let result=f.check();assert.deepEqual(rule(result),['browser-no-node']);
  assert.deepEqual(result.violations[0].chain,['packages/shared/src/index.ts','packages/shared/src/browser-helper.ts','packages/shared/src/barrel.ts','fs']);
  f.write('packages/shared/src/barrel.ts',"export type {Stats} from 'node:fs';");
  assert.deepEqual(f.check().violations,[]);
  f.write('apps/web/src/consumer.ts',"import type {Configuration} from '@mote/shared/config-file';");
  assert.deepEqual(f.check().violations,[]);
  f.write('apps/web/src/consumer.ts',"const selected='@mote/shared/config-file'; await import(selected);");
  result=f.check();assert.deepEqual(rule(result),['browser-no-node']);
  assert.equal(result.violations[0].from,'packages/shared/src/config-file.ts');
});

test('workspace main and conditional root exports resolve without builds; external DTO type imports stay erased',t=>{
  const f=fixture(t);
  f.write('packages/diagnostics/package.json',JSON.stringify({name:'@mote/diagnostics',main:'dist/index.js'}));
  f.write('packages/diagnostics/src/index.ts',"import {platform} from 'node:os'; export interface DiagnosticsStatus {} export {platform};");
  f.write('apps/web/src/consumer.ts',"import type {DiagnosticsStatus} from '@mote/diagnostics';");
  assert.deepEqual(f.check().violations,[]);
  f.write('apps/web/src/consumer.ts',"export {platform} from '@mote/diagnostics';");
  assert.deepEqual(rule(f.check()),['browser-no-node']);
  for(const exports of ['./dist/index.js',{import:'./dist/index.js'}]){
    f.write('packages/diagnostics/package.json',JSON.stringify({name:'@mote/diagnostics',exports}));
    assert.deepEqual(rule(f.check()),['browser-no-node']);
  }
});

test('nested workspace npm declarations and JavaScript stay outside the repository source graph',t=>{
  const f=fixture(t);
  f.write('apps/server/node_modules/generated-types/package.json',JSON.stringify({name:'generated-types',types:'index.d.ts'}));
  f.write('apps/server/node_modules/generated-types/index.d.ts',"export type {ThirdParty} from './not-a-repository-source';");
  f.write('apps/server/src/domain.ts',"import type {ThirdParty} from 'generated-types';");
  f.write('packages/agent/node_modules/generated-runtime/package.json',JSON.stringify({name:'generated-runtime',main:'index.js'}));
  f.write('packages/agent/node_modules/generated-runtime/index.js','export const load=target=>import(target);');
  f.write('packages/agent/src/consumer.ts',"import 'generated-runtime';");
  f.write('apps/web/node_modules/generated-browser/package.json',JSON.stringify({name:'generated-browser',main:'index.js'}));
  f.write('apps/web/node_modules/generated-browser/index.js',"import 'node:fs';");
  f.write('apps/web/src/consumer.ts',"import 'generated-browser'; import {browserValue} from '@mote/shared';");
  assert.deepEqual(f.check().violations,[]);
});

test('exceptions apply to exact edge and kind, reject duplicates, and must be removed after the edge is fixed',t=>{
  const f=fixture(t);f.write('packages/agent/src/consumer.ts',"import './index.js';");
  const issue=f.check().violations[0],exception={rule:issue.rule,from:issue.from,to:issue.to,kind:issue.kind,reason:'Generated existing debt'};
  let result=f.check([exception]);assert.deepEqual(result.violations,[]);assert.equal(result.exceptions.length,1);
  f.write('packages/agent/src/another.ts',"import './index.js';");
  result=f.check([exception]);assert.equal(result.violations.length,1);assert.equal(result.violations[0].from,'packages/agent/src/another.ts');
  f.write('packages/agent/src/another.ts','export {};');
  f.write('packages/agent/src/consumer.ts',"export type {Shape} from './index.js';");
  result=f.check([exception]);assert.deepEqual(result.violations,[]);assert.deepEqual(result.stale,[exception]);
  assert.throws(()=>f.check([exception,exception]),/unique concrete edge/);
  assert.throws(()=>f.check([{...exception,reason:''}]),/require a reason/);
});

test('unresolved local and computed modules fail visibly; syntax errors do not become empty green graphs',t=>{
  const f=fixture(t);
  f.write('packages/agent/src/consumer.ts',"import './missing.js';");
  assert.deepEqual(rule(f.check()),['resolve-local-module']);
  f.write('packages/agent/src/consumer.ts',"export const load=(target:string)=>import(target);");
  assert.deepEqual(rule(f.check()),['analyzable-module-reference']);
  f.write('packages/agent/src/consumer.ts',"const target='./index.js'; export const load=(target:string)=>import(target);");
  assert.deepEqual(rule(f.check()),['analyzable-module-reference'],'a shadowing parameter is not a constant module target');
  f.write('packages/agent/src/consumer.ts',"import '@mote/shared/not-an-export';");
  assert.deepEqual(rule(f.check()),['resolve-local-module']);
  f.write('packages/agent/src/consumer.ts','export const = ;');
  assert.throws(()=>f.check(),/generated|consumer\.ts/);
});

test('actual CLI fails a controlled browser leak, then passes the same fixture after a type-only correction',t=>{
  const f=fixture(t);
  f.write('packages/shared/src/browser-helper.ts',"export {Stats} from 'node:fs';");
  const failed=f.run();assert.equal(failed.status,1);assert.match(failed.stderr,/browser-no-node.*node:fs/);assert.doesNotMatch(failed.stdout,/passed/);
  f.write('packages/shared/src/browser-helper.ts',"export type {Stats} from 'node:fs';");
  const passed=f.run();assert.equal(passed.status,0,passed.stderr);assert.match(passed.stdout,/Architecture boundaries passed/);
});

test('actual architecture CLI rejects a new cross-owner SQL read through the production entrypoint',t=>{
  const f=fixture(t);
  f.write('apps/server/src/material-index.ts',"db.prepare('SELECT value FROM settings WHERE key=?');");
  const failed=f.run();assert.equal(failed.status,1);assert.match(failed.stderr,/sql-cross-owner.*material-index.ts.*settings/);
  assert.doesNotMatch(failed.stdout,/Architecture boundaries passed/);
});

test('Server plugins cannot import EvidenceStore by value or type, and exceptions go stale when only EvidenceStore is removed',t=>{
  const f=fixture(t);
  f.write('apps/server/src/evidence-store.ts','export class EvidenceStore {} export class StoreError {} export const sha256=()=>"";');
  f.write('apps/server/src/plugins/example.ts',"import {StoreError,sha256} from '../evidence-store.js'; export const helpers=[StoreError,sha256];");
  assert.deepEqual(f.check().violations,[]);
  f.write('apps/server/src/plugins/example.ts',"import {EvidenceStore} from '../evidence-store.js'; export const store=new EvidenceStore();");
  let result=f.check();
  assert.deepEqual(rule(result),['server-plugins-no-store']);
  assert.equal(result.violations[0].kind,'runtime');
  f.write('apps/server/src/plugins/example.ts',"import {EvidenceStore as Borrowed} from '../evidence-store.js'; export const store=new Borrowed();");
  assert.deepEqual(rule(f.check()),['server-plugins-no-store']);
  const failed=f.run();assert.equal(failed.status,1);assert.match(failed.stderr,/server-plugins-no-store.*example.ts.*evidence-store.ts/);
  f.write('apps/server/src/plugins/example.ts',"import * as store from '../evidence-store.js'; export const concrete=store.EvidenceStore;");
  assert.equal(f.check().violations[0].symbol,'*');
  f.write('apps/server/src/plugins/example.ts',"import type {EvidenceStore as Source} from '../evidence-store.js'; export type Borrowed=Source;");
  result=f.check();
  assert.deepEqual(rule(result),['server-plugins-no-store']);
  assert.equal(result.violations[0].kind,'type');
  assert.equal(result.violations[0].symbol,'EvidenceStore');
  f.write('apps/server/src/plugins/example.ts',"export type Borrowed=import('../evidence-store.js').EvidenceStore;");
  assert.deepEqual(rule(f.check()),['server-plugins-no-store']);
  f.write('apps/server/src/plugins/example.ts',"import {StoreError,type EvidenceStore} from '../evidence-store.js'; export type Borrowed=EvidenceStore; export const error=StoreError;");
  const exception={...f.check().violations[0],reason:'Existing Vault boundary debt'};
  f.write('apps/server/src/plugins/example.ts',"import {StoreError} from '../evidence-store.js'; export const error=StoreError;");
  result=f.check([exception]);
  assert.deepEqual(result.violations,[]);
  assert.deepEqual(result.stale,[exception]);
  assert.throws(()=>f.check([exception,exception]),/unique concrete edge/);
});

test('non-Agent production code cannot import the native DSH runtime',t=>{
  const f=fixture(t);
  f.write('apps/server/src/dsh.ts',"import {DeepSeekHarness} from '@deepseek-ai/dsh-sdk-client'; export const harness=DeepSeekHarness;");
  const result=f.check();
  assert.deepEqual(rule(result),['dsh-agent-only']);
  assert.equal(result.violations[0].from,'apps/server/src/dsh.ts');
  assert.equal(result.violations[0].to,'@deepseek-ai/dsh-sdk-client');
  const failed=f.run();
  assert.equal(failed.status,1);
  assert.match(failed.stderr,/dsh-agent-only: apps\/server\/src\/dsh\.ts/);
});

test('Agent source and test files may import the native DSH runtime',t=>{
  const f=fixture(t);
  f.write('packages/agent/src/dsh.ts',"import {DeepSeekHarness} from '@deepseek-ai/dsh-sdk-client'; export const harness=DeepSeekHarness;");
  f.write('packages/agent/test/dsh.test.mjs',"import {DeepSeekHarness} from '@deepseek-ai/dsh-sdk-client'; export const harness=DeepSeekHarness;");
  f.write('apps/server/test/dsh.test.ts',"import {DeepSeekHarness} from '@deepseek-ai/dsh-sdk-client'; export const harness=DeepSeekHarness;");
  assert.deepEqual(f.check().violations,[]);
});

test('Server Context construction rejects every unregistered site and matches exact baselines',t=>{
  const f=fixture(t);
  for(let index=0;index<5;index++)f.write(`apps/server/src/context-${index}.ts`,"import {Context} from 'cordis'; export const value=new Context();");
  const present=f.check().violations.filter(issue=>issue.rule==='server-new-context');
  assert.equal(present.length,5);
  const baseline=present.map(issue=>({...issue,reason:'Existing server-owned Cordis root'}));
  const accepted=f.check(baseline);
  assert.deepEqual(accepted.violations,[]);
  assert.equal(accepted.exceptions.length,5);
  f.write('apps/server/src/context-5.ts',"import {Context} from 'cordis'; export const value=new Context();");
  const added=f.check(baseline);
  assert.deepEqual(rule(added),['server-new-context']);
  assert.equal(added.violations[0].from,'apps/server/src/context-5.ts');
  assert.equal(added.violations[0].symbol,'occurrence:1');
});

test('Existing card-number comments are registered and new ones fail, then stale when removed',t=>{
  const f=fixture(t);
  f.write('apps/server/src/existing.ts','// H04 owns cleanup; H04 stays registered once.\nexport const value=1;');
  const issue=f.check().violations.find(candidate=>candidate.rule==='comment-card-number');
  assert.equal(issue.to,'H04');
  assert.equal(issue.symbol,'count:2');
  const baseline=[{...issue,reason:'Existing card-number comment'}];
  assert.deepEqual(f.check(baseline).violations,[]);
  f.write('apps/server/src/new.ts','// G9 is a new card reference.\nexport const value=2;');
  const added=f.check(baseline);
  assert.deepEqual(rule(added),['comment-card-number']);
  assert.equal(added.violations[0].from,'apps/server/src/new.ts');
  assert.equal(added.violations[0].to,'G9');
  f.write('apps/server/src/new.ts','export const value=2;');
  f.write('apps/server/src/existing.ts','export const value=1;');
  const stale=f.check(baseline);
  assert.deepEqual(stale.violations,[]);
  assert.deepEqual(stale.stale,baseline);
});

test('card-number comments do not flag ordinary words, versions, dates or commit hashes',t=>{
  const f=fixture(t);
  f.write('apps/server/src/prose.ts',[
    '// UTF8 SHA256 HTTP2 IPv4 ABI v1.2.3 0.2.0-rc.2',
    '// released 2026-11-08 at commit 91b3f4c27 and a1c6a3202',
    '// L1/L2 layers, IDs and hashes stay prose here.',
    'export const value=1;',
  ].join('\n'));
  assert.deepEqual(f.check().violations,[]);
});

test('repository boundaries pass with only exact reviewed existing exceptions',()=>{
  const result=checkArchitecture(repository);
  assert.deepEqual(result.violations,[]);assert.deepEqual(result.stale,[]);
});
