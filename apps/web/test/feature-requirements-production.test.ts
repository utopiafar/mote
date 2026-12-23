import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {FeatureInventory} from '@mote/shared';
import {buildApp} from '../../server/src/app.js';
import {setAgentView} from '../../server/test/fixtures/agent-view.js';
import type {ConfigurationPlatformOptions} from '../../server/src/config.js';

const webSource=new URL('../src/',import.meta.url);

async function sourceFiles(directory:URL):Promise<URL[]>{
  const files:URL[]=[];
  for(const entry of await readdir(directory,{withFileTypes:true})){
    const child=new URL(entry.name+(entry.isDirectory()?'/':''),directory);
    if(entry.isDirectory())files.push(...await sourceFiles(child));
    else if(/\.(?:ts|tsx)$/.test(entry.name))files.push(child);
  }
  return files;
}

/** Every remote requirement the Web declares, including the `supports('/api/…')`
 * helper calls used by reads that are not authored as literal http ids. */
async function declaredHttpRequirements():Promise<string[]>{
  const requirements=new Set<string>();
  for(const file of await sourceFiles(webSource)){
    const source=await readFile(file,'utf8');
    for(const match of source.matchAll(/['"`](http:(?:GET|POST|PUT|PATCH|DELETE):\/[^'"`\s]+)['"`]/g))requirements.add(match[1]!);
    for(const match of source.matchAll(/supports\(['"`]([^'"`]+)['"`]\)/g))requirements.add('http:GET:'+match[1]);
  }
  return [...requirements].sort();
}

test('every declared Web HTTP requirement resolves against the real feature inventory',async t=>{
  const requirements=await declaredHttpRequirements();
  assert.ok(requirements.includes('http:GET:/api/owner-questions'));
  assert.ok(requirements.includes('http:GET:/api/materials/:id/read'));
  assert.ok(requirements.includes('http:POST:/api/owner-questions/:id/reply'));
  const directory=await mkdtemp(join(tmpdir(),'mote-web-feature-requirements-'));
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-web-feature-owner-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
  const node=await buildApp(config,{backgroundWorker:false});
  t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
  await node.app.ready();
  const headers={authorization:'Bearer '+config.privateCredential!.token};
  const optional=['http:GET:/api/agent-view/catalog','http:GET:/api/agent-view/runs'];
  for(const requirement of optional)assert.ok(requirements.includes(requirement));
  for(const enabled of [false,true]){
    if(enabled)await setAgentView(node.app,headers);
    const response=await node.app.inject({url:'/api/features',headers});
    assert.equal(response.statusCode,200,response.body);
    const inventory=response.json() as FeatureInventory;
    for(const requirement of requirements){
      const capability=inventory.capabilities.find(value=>value.id===requirement);
      assert.ok(capability,requirement+' is not projected by the live host');
      assert.equal(capability.state,!enabled&&optional.includes(requirement)?'unavailable':'active',requirement);
    }
  }
});
