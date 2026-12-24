import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,mkdir,writeFile,readdir,cp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {mediaInstallerEnvironment,downloadMediaBootstrap,runMediaCommand,prepareNativeMediaRuntime,nativeMediaPlatform,MEDIA_UV_VERSION} from '../src/media-native-runtime.mjs';

test('installer environment isolates profile cache and never forwards credentials or package injection',()=>{
 const env=mediaInstallerEnvironment('/generated/profile',{PATH:'/usr/bin',HTTPS_PROXY:'http://127.0.0.1:9999',HOME:'/private/user',OPENAI_API_KEY:'secret',MOTE_TOKEN:'secret',PIP_EXTRA_INDEX_URL:'https://untrusted.invalid',PYTHONPATH:'/injected',UV_EXTRA_INDEX_URL:'https://untrusted.invalid'});
 assert.equal(env.PATH,'/usr/bin');assert.equal(env.HTTPS_PROXY,'http://127.0.0.1:9999');assert.equal(env.UV_CACHE_DIR,'/generated/profile/cache');assert.equal(env.UV_INDEX_URL,'https://pypi.org/simple');
 for(const name of ['HOME','OPENAI_API_KEY','MOTE_TOKEN','PIP_EXTRA_INDEX_URL','PYTHONPATH','UV_EXTRA_INDEX_URL'])assert.equal(env[name],undefined);
});
test('bootstrap validates digest and bytes before executable extraction and rejects credentialed or non-HTTP redirects',async()=>{
 const data=Buffer.from('generated archive'),spec={target:'generated',bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')};
 assert.deepEqual(await downloadMediaBootstrap(spec,{fetchImpl:async()=>new Response(data)}),data);
 await assert.rejects(downloadMediaBootstrap({...spec,sha256:'0'.repeat(64)},{fetchImpl:async()=>new Response(data)}),/download_checksum/);
 await assert.rejects(downloadMediaBootstrap(spec,{fetchImpl:async()=>new Response(Buffer.concat([data,Buffer.from('x')]))}),/download_size/);
 await assert.rejects(downloadMediaBootstrap(spec,{fetchImpl:async()=>new Response(null,{status:302,headers:{location:'https://user:pass@mirror.invalid/uv'}})}),/download_source/);
 await assert.rejects(downloadMediaBootstrap(spec,{fetchImpl:async()=>new Response(null,{status:302,headers:{location:'file:///tmp/uv'}})}),/download_source/);
});
test('cancelled dependency subprocess exits before caller is released, without publishing a late receipt',async t=>{
 const folder=await mkdtemp(join(tmpdir(),'mote-dependency-cancel-'));t.after(()=>rm(folder,{recursive:true,force:true}));
 const marker=join(folder,'late'),controller=new AbortController();
 const running=runMediaCommand(process.execPath,['-e',"setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'late'),4000)",marker],{signal:controller.signal});
 controller.abort();await assert.rejects(running);await assert.rejects(readFile(marker));
});
test('restart probes never bootstrap or download missing dependencies without an explicit prepare action',async t=>{
 const folder=await mkdtemp(join(tmpdir(),'mote-dependency-restart-'));t.after(()=>rm(folder,{recursive:true,force:true}));let commands=0,requests=0;
 await assert.rejects(prepareNativeMediaRuntime({repository:new URL('../../../',import.meta.url).pathname,directory:folder,role:'ocr',allowInstall:false,run:async()=>{commands++;},fetchImpl:async()=>{requests++;}}),/not_prepared/);
 assert.equal(commands,0);assert.equal(requests,0);await assert.rejects(readFile(join(folder,'current.json')));
});
test('an explicit base Python publishes the same runtime receipt used by Central and failed replacement preserves it',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-explicit-python-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const repository=new URL('../../../',import.meta.url).pathname,roleDirectory=join(directory,'dialogue'),platform=nativeMediaPlatform(),bootstrap=join(roleDirectory,'bootstrap',MEDIA_UV_VERSION,platform.target),binary=Buffer.from('generated bootstrap');
 await mkdir(bootstrap,{recursive:true});await writeFile(join(bootstrap,'uv'),binary);await writeFile(join(bootstrap,'receipt.json'),JSON.stringify({archiveSha256:platform.sha256,binarySha256:createHash('sha256').update(binary).digest('hex')}));
 const calls:{command:string;args:string[]}[]=[],sourcePython='/generated Python/bin/python';let target='',failInstall=false;
 const run=async(command:string,args:string[])=>{
  calls.push({command,args});
  if(args[0]==='venv'){target=args.at(-1)!;await mkdir(join(target,'bin'),{recursive:true});await mkdir(join(target,'lib'));await writeFile(join(target,'lib','ffmpeg'),'generated');}
  if(args[0]==='pip'&&failInstall)throw Error('generated package failure');
  if(args[0]==='-c')return Buffer.from(JSON.stringify({python:'3.11.17',ffmpeg:join(target,'lib','ffmpeg')}));
  return Buffer.alloc(0);
 };
 const fetchImpl=async()=>{throw Error('unexpected network');};
 const first=await prepareNativeMediaRuntime({repository,directory,role:'dialogue',sourcePython,run,fetchImpl});assert.equal(first.created,true);
 assert.deepEqual(calls.find(call=>call.args[0]==='venv')?.args,['venv','--no-python-downloads','--python',sourcePython,'--seed',join(roleDirectory,first.generation)]);
 assert.equal(calls.some(call=>call.args[0]==='python'),false,'explicit Python must never trigger a managed Python download');
 const marker=await readFile(join(roleDirectory,'current.json'),'utf8');assert.equal(JSON.parse(marker).sourcePython,sourcePython);
 calls.length=0;const central=await prepareNativeMediaRuntime({repository,directory,role:'dialogue',allowInstall:false,run,fetchImpl});assert.equal(central.python,first.python);assert.equal(central.created,false);assert.equal(calls.length,2,'Central only probes the CLI-prepared environment');
 failInstall=true;await assert.rejects(prepareNativeMediaRuntime({repository,directory,role:'dialogue',sourcePython:'/generated other/python',run,fetchImpl}),/generated package failure/);
 assert.equal(await readFile(join(roleDirectory,'current.json'),'utf8'),marker);assert.deepEqual((await readdir(roleDirectory)).filter(name=>name.startsWith('environment-')),[first.generation]);
});
test('cancellation also reaps a detached-output descendant that ignores TERM after its parent exits',async t=>{
 if(process.platform==='win32'){t.skip('POSIX process groups');return;}
 const folder=await mkdtemp(join(tmpdir(),'mote-dependency-descendant-'));t.after(()=>rm(folder,{recursive:true,force:true}));
 const ready=join(folder,'ready'),late=join(folder,'late'),controller=new AbortController();
 const descendant="const fs=require('node:fs');process.on('SIGTERM',()=>{});const ready=process.argv[1];fs.writeFileSync(ready+'.tmp',String(process.pid));fs.renameSync(ready+'.tmp',ready);setTimeout(()=>fs.writeFileSync(process.argv[2],'late'),700);setInterval(()=>{},1000)";
 const parent="require('node:child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2],process.argv[3]],{stdio:'ignore'});setInterval(()=>{},1000)";
 const running=runMediaCommand(process.execPath,['-e',parent,descendant,ready,late],{signal:controller.signal});
 let pid;try{
  for(let i=0;i<200;i++){try{pid=Number(await readFile(ready,'utf8'));break;}catch{await delay(10);}}
  assert.ok(typeof pid==='number'&&Number.isSafeInteger(pid)&&pid>1,'generated child became ready');controller.abort();await assert.rejects(running);await delay(800);await assert.rejects(readFile(late));
 }finally{controller.abort();await running.catch(()=>{});if(pid&&Number.isSafeInteger(pid)&&pid>1)try{process.kill(pid,'SIGKILL');}catch(error){if(!(error instanceof Error&&'code' in error&&error.code==='ESRCH'))throw error;}}
});

async function isolatedInstaller(t:import('node:test').TestContext){
 const root=await mkdtemp(join(tmpdir(),'mote-role-runtime-')),repository=join(root,'repository'),directory=join(root,'runtime');
 t.after(()=>rm(root,{recursive:true,force:true}));await mkdir(join(repository,'workers'),{recursive:true});
 for(const role of ['ocr','audio','vlm'])await writeFile(join(repository,'workers',`requirements-${role}.txt`),`# Generated ${role} dependencies\n`);
 const platform=nativeMediaPlatform(),binary=Buffer.from('generated verified bootstrap, never executed');
 for(const role of ['ocr','dialogue','local-image']){
  const bootstrap=join(directory,role,'bootstrap',MEDIA_UV_VERSION,platform.target);await mkdir(bootstrap,{recursive:true});
  await writeFile(join(bootstrap,'uv'),binary);await writeFile(join(bootstrap,'receipt.json'),JSON.stringify({archiveSha256:platform.sha256,binarySha256:createHash('sha256').update(binary).digest('hex')}));
 }
 const calls:{command:string;args:string[]}[]=[],targets=new Set<string>();
 // Only the unavailable package-manager boundary is generated. The production
 // preparer selects requirements, probes, verifies and atomically publishes.
 const run=async(command:string,args:string[])=>{
  calls.push({command,args});
  if(args[0]==='venv'){
   const target=args.at(-1)!;targets.add(target);await mkdir(join(target,'bin'),{recursive:true});await mkdir(join(target,'lib'));await writeFile(join(target,'lib','ffmpeg'),'generated ffmpeg');
  }
  if(args[0]==='-c')return Buffer.from(JSON.stringify({python:'3.11.17',ffmpeg:join(command.replace(/\/bin\/python$/,''),'lib','ffmpeg')}));
  return Buffer.alloc(0);
 };
 return {repository,directory,calls,targets,run,fetchImpl:async()=>{throw Error('A generated runtime test must not use the network');}};
}

test('parallel roles publish independent verified environments and an audio dependency change cannot replace OCR',async t=>{
 const f=await isolatedInstaller(t);
 const [ocr,audio]=await Promise.all((['ocr','dialogue'] as const).map(role=>prepareNativeMediaRuntime({...f,role,sourcePython:'/generated/python'})));
 assert.notEqual(ocr.python,audio.python);assert.notEqual(ocr.version,audio.version);
 for(const role of ['ocr','dialogue']){
  const pip=f.calls.find(call=>call.args[0]==='pip'&&call.command.includes(`/runtime/${role}/`))!;
  assert.equal(pip.args.filter(arg=>arg==='-r').length,1,'each feature installs only its requirements');
  assert.equal(pip.args.at(-1),join(f.repository,'workers',role==='ocr'?'requirements-ocr.txt':'requirements-audio.txt'));
  const strategy=pip.args.indexOf('--index-strategy');
  if(role==='dialogue')assert.equal(pip.args[strategy+1],'unsafe-first-match','the fixed audio lock needs pinned PyPI fallback after the official CPU index');
  else assert.equal(strategy,-1,'single-index OCR keeps the default resolver policy');
 }
 const probes=f.calls.filter(call=>call.args[0]==='-c');
 assert.match(probes.find(call=>call.command===audio.python)!.args[1],/funasr/);assert.doesNotMatch(probes.map(call=>call.args[1]).join('\n'),/faster_whisper|sherpa_onnx/);
 const ocrMarker=await readFile(join(f.directory,'ocr/current.json'),'utf8');
 await writeFile(join(f.repository,'workers/requirements-audio.txt'),'# Generated changed audio lock\n');
 const changed=await prepareNativeMediaRuntime({...f,role:'dialogue',sourcePython:'/generated/python'});assert.notEqual(changed.version,audio.version);
 assert.equal(await readFile(join(f.directory,'ocr/current.json'),'utf8'),ocrMarker);
 assert.equal((await prepareNativeMediaRuntime({...f,role:'ocr',allowInstall:false})).created,false);
});

test('audio runtime survives release relocation, probes the current scripts and still rejects changed dependencies',async t=>{
 const f=await isolatedInstaller(t);
 await writeFile(join(f.repository,'workers/requirements-audio.txt'),'-r audio-dependencies.txt\n# Generated audio entry\n');
 await writeFile(join(f.repository,'workers/audio-dependencies.txt'),'# Generated audio dependency v1\n');
 const probeSource=join(f.directory,'probe-source');
 await writeFile(join(f.repository,'workers/mote_asr_contract.py'),`SDK_VERSION='generated-sdk'\nfrom pathlib import Path\nPath(${JSON.stringify(probeSource)}).write_text(__file__)\n`);
 // Execute the actual probe and generated contract module with only unavailable
 // managed Python/package dependencies substituted at the subprocess boundary.
 const probeRuntime=[
  'import sys,types,importlib.metadata,pathlib',
  'probe=sys.argv.pop(1); ffmpeg=sys.argv.pop(); sys.version_info=(3,11)',
  "for name in ('funasr','torch','numpy','imageio_ffmpeg','mlx','mlx.core','mlx_audio','mlx_audio.stt','mlx_audio.stt.utils'): sys.modules[name]=types.ModuleType(name)",
  "importlib.metadata.version=lambda name:'generated-sdk'",
  "sys.modules['imageio_ffmpeg'].get_ffmpeg_exe=lambda:ffmpeg",
  'exec(probe)',
 ].join('\n');
 const run=async(command:string,args:string[])=>{
  const result=await f.run(command,args);if(args[0]!=='-c')return result;
  return runMediaCommand('python3',['-c',probeRuntime,args[1],...args.slice(2),join(command.replace(/\/bin\/python$/,''),'lib/ffmpeg')],{timeoutMs:5000});
 };
 const first=await prepareNativeMediaRuntime({...f,run,role:'dialogue',sourcePython:'/generated/python'});
 assert.equal(await readFile(probeSource,'utf8'),join(f.repository,'workers/mote_asr_contract.py'));
 const firstProbe=f.calls.find(call=>call.command===first.python&&call.args[0]==='-c')!;
 const markerPath=join(f.directory,'dialogue/current.json'),saved=await readFile(markerPath,'utf8');
 const repository=join(f.repository,'..','relocated release');await cp(f.repository,repository,{recursive:true});
 f.calls.length=0;
 const reused=await prepareNativeMediaRuntime({...f,repository,run,role:'dialogue',allowInstall:false});
 assert.equal(await readFile(probeSource,'utf8'),join(repository,'workers/mote_asr_contract.py'));
 assert.equal(reused.version,first.version);assert.equal(reused.python,first.python);assert.equal(reused.generation,first.generation);assert.equal(reused.created,false);
 assert.equal(f.targets.size,1);assert.equal(await readFile(markerPath,'utf8'),saved);
 assert.deepEqual(f.calls.map(call=>call.command),[first.python,join(f.directory,'dialogue',first.generation,'bin/ffmpeg')],'restart only probes the existing Python and ffmpeg');
 const currentProbe=f.calls[0];
 assert.equal(currentProbe.args[1],firstProbe.args[1],'probe source is independent of the release directory');
 assert.equal(currentProbe.args[1].includes(f.repository),false);assert.equal(currentProbe.args[1].includes(repository),false);
 assert.deepEqual(firstProbe.args.slice(2),[join(f.repository,'workers')]);assert.deepEqual(currentProbe.args.slice(2),[join(repository,'workers')]);
 for(const name of ['requirements-audio.txt','audio-dependencies.txt']){
  const path=join(repository,'workers',name),bytes=await readFile(path);await writeFile(path,Buffer.concat([bytes,Buffer.from('# Generated dependency change\n')]));
  f.calls.length=0;
  await assert.rejects(prepareNativeMediaRuntime({...f,repository,run,role:'dialogue',allowInstall:false}),/not_prepared/);
  assert.equal(f.calls.length,0,'changed dependencies cannot probe or install the prior environment on restart');
  assert.equal(await readFile(markerPath,'utf8'),saved);await writeFile(path,bytes);
 }
 await writeFile(join(repository,'workers/audio-dependencies.txt'),'# Generated audio dependency v2\n');
 const changed=await prepareNativeMediaRuntime({...f,repository,run,role:'dialogue',sourcePython:'/generated/python'});
 assert.notEqual(changed.version,first.version);assert.notEqual(changed.generation,first.generation);assert.notEqual(changed.python,first.python);
 assert.equal(f.targets.size,2);
 assert.equal(f.calls.find(call=>call.args[0]==='pip')!.args.at(-1),join(repository,'workers/requirements-audio.txt'));
 assert.deepEqual(f.calls.find(call=>call.command===changed.python&&call.args[0]==='-c')!.args.slice(2),[join(repository,'workers')]);
});

test('missing packages, a corrupt Python and cancellation during dependency verification preserve the last successful marker',async t=>{
 const f=await isolatedInstaller(t),first=await prepareNativeMediaRuntime({...f,role:'ocr',sourcePython:'/generated/python'});
 const markerPath=join(f.directory,'ocr/current.json'),saved=await readFile(markerPath,'utf8');
 // Use an actual Python process to report a missing generated dependency. No
 // packages are installed and no system interpreter or environment is changed.
 const missingRun=async(command:string,args:string[])=>{
  if(args[0]==='-c')return runMediaCommand('python3',['-c','import mote_generated_missing_package'],{timeoutMs:5000});
  return f.run(command,args);
 };
 await assert.rejects(prepareNativeMediaRuntime({...f,role:'ocr',allowInstall:false,run:missingRun}),/not_prepared/);
 assert.equal(await readFile(markerPath,'utf8'),saved);
 const corruptRun=async(command:string,args:string[])=>{if(args[0]==='-c')return runMediaCommand(join(f.directory,'missing-python'),[],{timeoutMs:5000});return f.run(command,args);};
 await assert.rejects(prepareNativeMediaRuntime({...f,role:'ocr',allowInstall:false,run:corruptRun}),/not_prepared/);
 assert.equal(await readFile(markerPath,'utf8'),saved);
 const controller=new AbortController();await writeFile(join(f.repository,'workers/requirements-ocr.txt'),'# Generated replacement\n');
 await assert.rejects(prepareNativeMediaRuntime({...f,role:'ocr',sourcePython:'/generated/python',signal:controller.signal,onStage:stage=>{if(stage==='verifying_dependencies')controller.abort();}}));
 assert.equal(await readFile(markerPath,'utf8'),saved);
 assert.deepEqual((await readdir(join(f.directory,'ocr'))).filter(name=>name.startsWith('environment-')),[first.generation]);
});

test('VLM platform rejection precedes dependency installation and MLX is never treated as a Linux backend',async t=>{
 const {mediaRoleSupported}=await import('../src/media-native-runtime.mjs');
 assert.equal(mediaRoleSupported('local-image','linux','x64'),false);assert.equal(mediaRoleSupported('local-image','darwin','x64'),false);assert.equal(mediaRoleSupported('local-image','darwin','arm64'),true);
 const f=await isolatedInstaller(t);
 if(mediaRoleSupported('local-image')){
  await prepareNativeMediaRuntime({...f,role:'local-image',sourcePython:'/generated/python'});
  const pip=f.calls.find(call=>call.args[0]==='pip')!;assert.equal(pip.args.at(-1),join(f.repository,'workers/requirements-vlm.txt'));
  assert.equal(pip.args.includes('--index-strategy'),false,'VLM keeps its single-index resolver policy');
  assert.match(f.calls.find(call=>call.args[0]==='-c')!.args[1],/mlx/);
 }else{
  await assert.rejects(prepareNativeMediaRuntime({...f,role:'local-image'}),/unsupported_platform/);assert.equal(f.calls.length,0);
 }
});

test('environment identity includes selected nested requirements and never reuses OCR after its constraint changes',async t=>{
 const f=await isolatedInstaller(t);await writeFile(join(f.repository,'workers/requirements-ocr.txt'),'-c ocr-constraints.txt\n# Generated OCR entry\n');await writeFile(join(f.repository,'workers/ocr-constraints.txt'),'# Generated constraint v1\n');
 const first=await prepareNativeMediaRuntime({...f,role:'ocr',sourcePython:'/generated/python'});
 await writeFile(join(f.repository,'workers/ocr-constraints.txt'),'# Generated constraint v2\n');
 await assert.rejects(prepareNativeMediaRuntime({...f,role:'ocr',allowInstall:false}),/not_prepared/);
 const next=await prepareNativeMediaRuntime({...f,role:'ocr',sourcePython:'/generated/python'});assert.notEqual(next.version,first.version);assert.notEqual(next.python,first.python);
});
