import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod,mkdtemp,readFile,writeFile,rm,mkdir,stat,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
const composeAvailable = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status === 0;
import {profilePaths,initialize,loadProfile,effectiveConfiguration,isolatedEnvironment,setPublicUrl,compose,composeEnvironment,dockerConfigurationUser,health,withProfileLock} from '../profile-lib.mjs';
import {parseConfigDocument,serializeConfigDocument} from '../../packages/shared/src/config-file.ts';
async function fixture(t) {const directory=await mkdtemp(join(tmpdir(),'mote-yaml-profile-'));t.after(()=>rm(directory,{recursive:true,force:true}));return directory;}
test('native init and config share a private profile without allowing new literal credentials',async t=>{
 const home=await fixture(t),paths=profilePaths('r2test',home),profile=['--profile',paths.profile,'--home',home];
 const run=(args,status=0)=>{
  const result=spawnSync(process.execPath,['scripts/mote.mjs',...args],{cwd:new URL('../../',import.meta.url),encoding:'utf8',timeout:30000});
  assert.equal(result.status,status,result.stderr);
  if(status){assert.match(result.stderr,/literal secret/i);return result.stderr;}
  return JSON.parse(result.stdout);
 };
 run(['init',...profile,'--port','48934']);
 const config=(...args)=>run(['config',...args,...profile]);
 assert.equal(config('validate').revision,0);
 assert.equal(config('get','server.port'),48934);
 const before=await readFile(paths.configFile,'utf8'),initial=parseConfigDocument(before).savedDocument;
 assert.equal(config('get','server.token'),'[redacted]');
 assert.equal(config('get','media').workerToken,'[redacted]');
 assert.equal(config('set','execution.interactiveConcurrency','3').revision,1);
 assert.equal(config('get','execution.interactiveConcurrency'),3);
 assert.equal(run(['config','validate','--file',paths.configFile]).revision,1);
 const after=await readFile(paths.configFile,'utf8'),saved=parseConfigDocument(after).savedDocument;
 assert.match(after,/# Private isolated profile/);
 assert.equal((await stat(paths.configFile)).mode&0o777,0o600);
 assert.equal(saved.server.token,initial.server.token);
 assert.equal(saved.media.workerToken,initial.media.workerToken);
 for(const [key,value] of [['models.deployment.apiKey','generated-private-value'],['models.deployment','{"apiKey":"generated-private-value"}'],['server.token','generated-private-value'],['media','{"workerToken":"generated-private-value"}']]){
  const error=run(['config','set',key,value,...profile],1);
  assert.ok(!error.includes('generated-private-value'));
 }
 assert.equal(await readFile(paths.configFile,'utf8'),after);
 const copy=join(home,'copy.yaml');
 await writeFile(copy,after,{mode:0o600});
 run(['config','validate','--file',copy],1);
 await chmod(paths.configFile,0o644);
 run(['config','validate',...profile],1);
 run(['config','set','execution.interactiveConcurrency','2',...profile],1);
 assert.equal(await readFile(paths.configFile,'utf8'),after);
 await chmod(paths.configFile,0o600);
 saved.models={deployment:{apiKey:'generated-private-value'}};
 await writeFile(paths.configFile,serializeConfigDocument(saved));
 run(['config','validate',...profile],1);
 run(['config','set','execution.interactiveConcurrency','2',...profile],1);
});
test('interrupted lifecycle recovery fails closed and ordinary stale PID recovery leaves no claim',async t=>{
 const directory=await fixture(t),p={directory},path=join(directory,'lifecycle.lock'),recovery=path+'.recovery';let entered=false;
 await writeFile(recovery,'generated-interrupted-recovery',{mode:0o600});
 await assert.rejects(withProfileLock(p,async()=>{entered=true;}),/Lifecycle recovery is active or interrupted/);
 assert.equal(entered,false);assert.equal(await stat(path).then(()=>true,()=>false),false);assert.equal(await readFile(recovery,'utf8'),'generated-interrupted-recovery');
 await rm(recovery);await writeFile(path,'2147483647',{mode:0o600});
 await withProfileLock(p,async()=>{entered=true;assert.equal(await readFile(path,'utf8'),String(process.pid));assert.equal(await stat(recovery).then(()=>true,()=>false),false);});
 assert.equal(entered,true);assert.equal(await stat(path).then(()=>true,()=>false),false);
});
function changedPaths(before,after,path=[]) {
 if(Object.is(before,after))return [];
 if(!before||!after||typeof before!=='object'||typeof after!=='object'||Array.isArray(before)!==Array.isArray(after))return [path];
 const keys=new Set([...Object.keys(before),...Object.keys(after)]);
 return [...keys].flatMap(key=>changedPaths(before[key],after[key],[...path,key]));
}
test('CLI accepts a busy authenticated Central beyond 1.5 seconds while stalled, unauthorized and redirected probes remain unhealthy',{timeout:10000},async t=>{
 let mode='busy',received,reply;
 const requested=new Promise(resolve=>received=resolve),server=createServer((req,res)=>{
  assert.equal(req.url,'/api/health');assert.equal(req.headers.authorization,'Bearer generated-health-owner');
  if(mode==='busy'){reply=res;received();}
  else if(mode==='unauthorized'){res.writeHead(401);res.end();}
  else if(mode==='redirect'){res.writeHead(302,{location:'/generated-redirect'});res.end();}
  // A stalled server deliberately holds its response until the probe aborts.
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const p={url:`http://127.0.0.1:${server.address().port}`,env:{MOTE_TOKEN:'generated-health-owner'}};
 const busy=health(p);await requested;await delay(1800);reply.writeHead(200,{'content-type':'application/json'});reply.end('{"ok":true}');assert.equal(await busy,true,'normal bounded backlog work must not make the CLI report a healthy Central as failed');
 for(mode of ['unauthorized','redirect','stalled'])assert.equal(await health(p),false,mode+' must never be reported healthy');
});
test('init creates one private YAML without a model, preserves secret references during atomic edits, and rejects ambient server overrides',async t=>{
 const home=await fixture(t),paths=profilePaths('test',home);await initialize(paths);let p=await loadProfile(paths);
 assert.equal((await stat(paths.configFile)).mode&0o777,0o600);assert.equal(await stat(paths.legacyEnvFile).then(()=>true,()=>false),false);
 const initialized=await readFile(paths.configFile,'utf8');assert.deepEqual(p.savedDocument.models,{});assert.equal(initialized.includes('codex'),false);assert.equal(initialized.includes('gpt-6.1-sol'),false);
 for(const key of ['maxStorageBytes','retentionDays'])assert.equal(Object.hasOwn(p.savedDocument.storage,key),false);
 for(const key of ['MOTE_MAX_STORAGE_MB','MOTE_RETENTION_DAYS'])assert.equal(Object.hasOwn(p.env,key),false);
 const source=parseConfigDocument(initialized).savedDocument;source.server.token='${GENERATED_OWNER}';
 source.models={deployment:{provider:'deepseek',protocol:'deepseek',baseUrl:'https://generated-model.invalid/anthropic',model:'generated-model',reasoningEffort:'high',maxTokens:4096,modelRequestTimeoutMs:10000,agentTimeoutMs:20000,allowUnauthenticatedLocal:false,apiKey:'${GENERATED_OWNER}',headers:{},extraBody:{private:'${GENERATED_BODY}'}}};
 const oldOwner=process.env.GENERATED_OWNER,oldBody=process.env.GENERATED_BODY;process.env.GENERATED_OWNER='generated-owner-'.repeat(4);process.env.GENERATED_BODY='generated-body-secret';
 t.after(()=>{if(oldOwner===undefined)delete process.env.GENERATED_OWNER;else process.env.GENERATED_OWNER=oldOwner;if(oldBody===undefined)delete process.env.GENERATED_BODY;else process.env.GENERATED_BODY=oldBody;});
 await writeFile(paths.configFile,serializeConfigDocument(source));p=await loadProfile(paths);await setPublicUrl(p,'https://generated.invalid');
 assert.equal(p.savedDocument.server.token,'${GENERATED_OWNER}');assert.equal(p.savedDocument.models.deployment.apiKey,'${GENERATED_OWNER}');assert.equal(p.savedDocument.models.deployment.extraBody.private,'${GENERATED_BODY}');assert.equal(p.savedDocument.revision,1);
 assert.equal(p.document.models.deployment.apiKey,'generated-owner-'.repeat(4));assert.equal(p.document.models.deployment.extraBody.private,'generated-body-secret');
 const env=isolatedEnvironment(p,{MOTE_UNUSED:'client-only'});assert.equal(env.MOTE_CONFIG_FILE,paths.configFile);assert.equal(env.MOTE_PORT,undefined);assert.equal(env.MOTE_LOG_DIR,undefined);assert.equal(env.GENERATED_BODY,'generated-body-secret');
 const offline=JSON.stringify(effectiveConfiguration(p));for(const secret of [p.env.MOTE_TOKEN,p.env.MOTE_MODEL_API_KEY,'generated-body-secret',p.document.media.workerToken])assert.equal(offline.includes(secret),false);
 await assert.rejects(initialize(paths),/already exists/);
 const replaced=join(p.directory,'replacement.yaml');await writeFile(replaced,serializeConfigDocument({...p.savedDocument,revision:2,server:{...p.savedDocument.server,port:47953}}));await rename(replaced,p.configFile);
 assert.equal((await loadProfile(paths)).port,47953);
});
test('init changes only the model domain and keeps listener, port and origin defaults',async t=>{
 const home=await fixture(t),paths=profilePaths('test',home);await initialize(paths,{port:49160});
 const current=parseConfigDocument(await readFile(paths.configFile,'utf8')).savedDocument;
 assert.deepEqual(current.models,{});assert.equal(current.server.host,'127.0.0.1');assert.equal(current.server.port,49160);
 assert.deepEqual(current.server.allowedOrigins,['http://localhost:5174','http://127.0.0.1:5174']);
 const previous=structuredClone(current);previous.models={deployment:{provider:'codex',protocol:'codex-app-server',model:'gpt-6.1-sol',reasoningEffort:'high',serviceTier:'fast'}};
 const differences=changedPaths(previous,current);assert.ok(differences.length>0);assert.ok(differences.every(path=>path[0]==='models'),JSON.stringify(differences));
 const portChanged=structuredClone(current);portChanged.server.port+=1;
 assert.deepEqual(changedPaths(current,portChanged),[['server','port']],'the comparison must report a deliberate port change');
});
test('legacy profile refusal leaves the selected old configuration and data untouched',async t=>{
 const home=await fixture(t),paths=profilePaths('test',home);await mkdir(join(paths.directory,'data'),{recursive:true});const body='MOTE_TOKEN=generated-old-private-token';await writeFile(paths.legacyEnvFile,body);await writeFile(join(paths.directory,'data/sentinel'),'generated archive');
 await assert.rejects(loadProfile(paths),/Legacy mote.env profiles are unsupported/);await assert.rejects(initialize(paths),/already exists/);
 assert.equal(await readFile(paths.legacyEnvFile,'utf8'),body);assert.equal(await readFile(join(paths.directory,'data/sentinel'),'utf8'),'generated archive');assert.equal(await stat(paths.configFile).then(()=>true,()=>false),false);
});
test('Docker uses the same parent-mounted YAML, declared paths and private file owner without ordinary env injection',{skip: !composeAvailable ? 'Docker Compose CLI is unavailable' : false},async t=>{
 const home=await fixture(t),paths=profilePaths('test',home);await initialize(paths,{runtime:'docker',port:47954,'image-variant':'full','media-workers':'ocr,asr'});const p=await loadProfile(paths);
 assert.equal(p.document.server.port,47954);assert.equal(p.document.server.host,'0.0.0.0');assert.equal(p.document.storage.dataDir,'/data');assert.equal(p.document.diagnostics.directory,'/data/logs');
 const config=JSON.parse(await compose(p,['config','--format','json'],{capture:true}));assert.deepEqual(config.services.mote.environment,{MOTE_CONFIG_FILE:'/config/mote.yaml',MOTE_DATABASE_URL:''});
 const owner=await stat(p.configFile);
 for(const service of ['mote','ocr-worker','asr-worker'])assert.equal(config.services[service].user,`${owner.uid}:${owner.gid}`);
 for(const worker of ['ocr-worker','asr-worker'])assert.equal('MOTE_DATABASE_URL' in config.services[worker].environment,false);
 assert.equal(config.services.mote.healthcheck,undefined,'Central retains the image healthcheck with its local PID check');
 for(const [name,role] of [['ocr-worker','ocr'],['asr-worker','asr']])assert.deepEqual(config.services[name].healthcheck.test,['CMD','node','scripts/media-worker-health.mjs',role],'each media worker reports its own idle or listening health instead of probing the Central listener');
 assert.equal(config.services.mote.ports[0].target,47954);assert.equal(config.services.mote.volumes.find(value=>value.target==='/config').source,p.directory);assert.equal(config.services.mote.volumes.find(value=>value.target==='/config').read_only,undefined);
 for(const [name,role,runtime] of [['ocr-worker','ocr','ocr'],['asr-worker','asr','dialogue']])assert.deepEqual(config.services[name].command,['node','scripts/media-worker-entry.mjs',role,`/opt/mote-media/${runtime}/bin/python`],'each worker selects its own bundled interpreter');
 assert.equal(config.services['storage-init'].network_mode,'none');
 for(const name of ['mote','ocr-worker','asr-worker','storage-init']) {
  for(const volume of config.services[name].volumes) {
   if(volume.type==='volume')assert.equal(volume.volume.nocopy,true,`${name} must preserve initialized volume ownership`);
   else assert.equal(volume.volume,undefined,'Configuration bind mounts retain their existing options');
  }
 }
 assert.equal(await readFile(join(p.directory,'generated/secrets.env'),'utf8'),'\n');
 const clean={...process.env};delete process.env.DOCKER_CONTEXT;delete process.env.DOCKER_HOST;t.after(()=>{if(clean.DOCKER_CONTEXT!==undefined)process.env.DOCKER_CONTEXT=clean.DOCKER_CONTEXT;if(clean.DOCKER_HOST!==undefined)process.env.DOCKER_HOST=clean.DOCKER_HOST;else delete process.env.DOCKER_HOST;});
 const engine=security=>async(_name,args)=>JSON.stringify(args[0]==='context'?'unix:///generated/docker.sock':security);
 const metadata=await stat(p.configFile);assert.equal(await dockerConfigurationUser(p,engine([])),`${metadata.uid}:${metadata.gid}`);await assert.rejects(dockerConfigurationUser(p,engine(['name=rootless'])),/rootless/);await assert.rejects(dockerConfigurationUser(p,engine(['name=userns'])),/userns-remap/);
 process.env.DOCKER_HOST='ssh://generated.invalid';await assert.rejects(dockerConfigurationUser(p,engine([])),/local Unix/);
 assert.equal(composeEnvironment(p).MOTE_CONFIG_DIRECTORY,p.directory);
});

test('offline configuration hides credentials embedded in invalid endpoint edits', async t => {
 const home = await fixture(t), paths = profilePaths('test', home); await initialize(paths);
 const raw = parseConfigDocument(await readFile(paths.configFile, 'utf8')).savedDocument;
 raw.server.publicUrl = 'https://generated:private-password@fixture.invalid/?key=private-query';
 raw.models.deployment = { baseUrl: 'https://generated:private-model-password@fixture.invalid/?key=private-model-query' };
 raw.models.embedding = { baseUrl: 'https://generated:private-embedding-password@fixture.invalid/?key=private-embedding-query' };
 raw.connectors.googleRedirectUri = 'https://generated:private-google-password@fixture.invalid/?key=private-google-query';
 await writeFile(paths.configFile, serializeConfigDocument(raw));
 const output = JSON.stringify(effectiveConfiguration(await loadProfile(paths)));
 for (const value of ['private-password', 'private-query', 'private-model-password', 'private-model-query', 'private-embedding-password', 'private-embedding-query', 'private-google-password', 'private-google-query']) assert.equal(output.includes(value), false);
});

test('Docker model paths share the YAML mount target and reject collisions with product mounts', {skip: !composeAvailable ? 'Docker Compose CLI is unavailable' : false}, async t => {
 const home = await fixture(t), paths = profilePaths('test', home); await initialize(paths,{runtime:'docker','image-variant':'full','media-workers':'ocr,asr'});
 const raw = parseConfigDocument(await readFile(paths.configFile,'utf8')).savedDocument;
 raw.media.modelDirectory='/generated-model-resources'; await writeFile(paths.configFile,serializeConfigDocument(raw));
 const p=await loadProfile(paths),config=JSON.parse(await compose(p,['config','--format','json'],{capture:true}));
 assert.equal(p.modelDirectory,raw.media.modelDirectory);
 for (const service of ['mote','ocr-worker','asr-worker','storage-init']) {const volume=config.services[service].volumes.find(volume=>volume.source==='mote-models');assert.equal(volume.target,raw.media.modelDirectory);assert.equal(volume.volume.nocopy,true);}
 assert.equal(config.services['storage-init'].command.at(-1),raw.media.modelDirectory);
 for (const path of ['/','/config','/config/models','/data','/data/models','/app','/app/models','relative-models']) {raw.media.modelDirectory=path;await writeFile(paths.configFile,serializeConfigDocument(raw));await assert.rejects(loadProfile(paths),/media.modelDirectory/);}
});

test('native profile passes the PostgreSQL tool directory without selecting an inherited database', t=>{
 const saved={...process.env};
 t.after(()=>{process.env=saved;});
 process.env.MOTE_PG_BIN_DIR='/generated/custom-tools';
 process.env.MOTE_DATABASE_URL='postgres:///never-inherit';
 const env=isolatedEnvironment({profile:'test',env:{}});
 assert.equal(env.MOTE_DATABASE_URL,undefined);
 assert.equal(env.MOTE_PG_BIN_DIR,process.env.MOTE_PG_BIN_DIR);
});
test('Docker preflight rejects rootless mapping before starting PostgreSQL', async t=>{
 const configFile=join(await fixture(t),'mote.yaml');
 await writeFile(configFile,'',{mode:0o600});
 const engine=async(_name,args)=>JSON.stringify(args[0]==='context'?'unix:///generated/docker.sock':['name=rootless']);
 await assert.rejects(dockerConfigurationUser({configFile},engine),/rootless/);
});
