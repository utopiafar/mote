#!/usr/bin/env node
// Explicit profiles only. Ambient MOTE_* variables never choose a target or supply credentials.
import {parseMoteArguments} from './mote-options.mjs';
import { writeFile,stat } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import { profilePaths, initialize, loadProfile, isolatedEnvironment, inheritedProxyEnvironment, withProfileLock, startNative, startProfile as start, stopProfile as stop, nativeIdentity, health, compose, execute, backupProfile, restoreProfile, atomicJson, launchdXml, effectiveConfiguration, updateProfileConfiguration, migrateStorageOwner, setDevLogRetentionDefaults } from './profile-lib.mjs';
const help = `Mote central profiles (Node 24+, default: dev; prod requires --profile prod)
  init [--profile dev|test|prod] [--home PATH] [--runtime native|docker] [--port N] [--image TAG] [--image-variant core|full] [--media-workers none|ocr|asr|ocr,asr] [--data-dir NATIVE_PATH | --volume DOCKER_VOLUME]
  start|run|stop|status|config|token|connectors-prepare [--profile NAME] [--home PATH]
  config <get <path> | set <path> <json> | validate> [--profile NAME] [--home PATH] [--file PATH]
  log-retention --defaults [--profile dev] [--home PATH] (adopt DEV per-file default; restart separately)
  exec [--profile NAME] [--home PATH] -- COMMAND ARG...
  compose [--profile NAME] [--home PATH] -- build|ps|...
  backup [--profile NAME] [--home PATH] [--out NEW_DIRECTORY]
  restore --from BACKUP [--profile NAME] [--home PATH]
  launchd [--profile NAME] [--home PATH] [--node ABSOLUTE_NODE]
  migrate-storage-owner [--profile NAME] [--home PATH] (Docker only, stopped; preserve a backup first)
  migrate-v2 [--profile NAME] [--home PATH] [--dry-run] (Native profile, stopped; creates .pre-v2.bak backup first)
  media-runtime --role ocr|dialogue|local-image [--profile NAME] [--home PATH] [--python PYTHON_BINARY] (Native profile, stopped)
  media-import --role ocr|dialogue|speaker-wespeaker|local-image --from DIRECTORY [--profile NAME] [--home PATH] (verified offline model bundle)
  tls --enable|--disable [--profile NAME] [--home PATH]
  plugin-pack --manifest FILE --payload DIR --out DIR
  plugin-validate --manifest FILE --zip FILE [--host central] [--host-dependencies JSON]
Prefix commands with: node scripts/mote.mjs`;
if (process.argv[2] === 'config' && ['get', 'set', 'validate'].includes(process.argv[3])) {
  const rest = process.argv.slice(3);
  const fileIdx = rest.indexOf('--file');
  let targetFile = fileIdx >= 0 ? rest[fileIdx + 1] : undefined;
  const subArgs = [];
  let prof = 'dev', home;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--file') { i++; continue; }
    if (rest[i] === '--profile') { prof = rest[++i]; continue; }
    if (rest[i] === '--home') { home = rest[++i]; continue; }
    subArgs.push(rest[i]);
  }
  try {
    if (!targetFile) {
      const loaded = await loadProfile(profilePaths(prof, home));
      targetFile = loaded.configFile;
    }
    const script = fileURLToPath(new URL('./config-cli.ts', import.meta.url));
    await execute(process.execPath, ['--import', 'tsx', script, '--file', resolve(targetFile), ...subArgs], { cwd: process.cwd() });
  } catch (error) {
    console.error(`Mote: ${error.message}`);
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}
if (['plugin-pack','plugin-validate'].includes(process.argv[2])) {
  const script = fileURLToPath(new URL(`./${process.argv[2]}.mjs`, import.meta.url));
  try { await execute(process.execPath,[script,...process.argv.slice(3)],{cwd:process.cwd()}); }
  catch (error) { console.error(`Mote: ${error.message}`); process.exitCode = 1; }
  process.exit(process.exitCode ?? 0);
}
let values,positionals,tail;
try{({values,positionals,tail}=parseMoteArguments(process.argv.slice(2)));}catch{console.error('Mote: Invalid arguments; use --help. Credentials are never accepted as argument values.');process.exit(1);}
const command = positionals[0] ?? 'help';
const print = value => console.info(JSON.stringify(value));
async function main() {
  if (values.help || command === 'help') { console.info(help); return; }
  if (Number(process.versions.node.split('.')[0]) < 24) throw Error('Node.js 24 or newer is required');
  if (positionals.length > 1) throw Error('Unexpected arguments; use -- before exec/compose arguments');
  const paths = profilePaths(values.profile, values.home);
  if (command === 'init') { print(await initialize(paths, values)); return; }
  const p = await loadProfile(paths);
  if (command === 'config') { print(effectiveConfiguration(p)); return; }
  if (command === 'log-retention') {
    if (!values.defaults) throw Error('log-retention requires the explicit --defaults flag');
    print(await withProfileLock(p, async () => setDevLogRetentionDefaults(await loadProfile(paths)))); return;
  }
  if (command === 'media-runtime') {
    if (!['ocr','dialogue','local-image'].includes(values.role)) throw Error('media-runtime requires --role ocr|dialogue|local-image');
    if (p.meta.runtime !== 'native') throw Error('Docker media dependencies require the full image and explicitly selected media.dockerWorkers');
    const result=await withProfileLock(p,async()=>{
      if((await nativeIdentity(p)).running)throw Error('Stop this profile before installing the Native media runtime');
      const {prepareNativeMediaRuntime}=await import(pathToFileURL(join(resolve(p.meta.release),'apps/server/dist/media-native-runtime.mjs')).href);
      const controller=new AbortController(),cancel=()=>controller.abort();process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
      try{
        const sourcePython=values.python?.includes('/')?resolve(values.python):values.python;
        const prepared=await prepareNativeMediaRuntime({repository:resolve(p.meta.release),directory:join(p.directory,'media-runtime'),role:values.role,env:isolatedEnvironment(p),sourcePython,signal:controller.signal});
        return {profile:p.profile,role:values.role,installed:true,changed:prepared.created,python:prepared.python,runtimeReady:false};
      }finally{process.off('SIGINT',cancel);process.off('SIGTERM',cancel);}
    });print(result);return;
  }
  if (command === 'media-import') {
    if(!['ocr','dialogue','speaker-wespeaker','local-image'].includes(values.role)||!values.from)throw Error('media-import requires --role ocr|dialogue|speaker-wespeaker|local-image and --from DIRECTORY');
    const source=resolve(values.from),info=await stat(source);if(!info.isDirectory())throw Error('Model source must be a directory');
    await withProfileLock(p,async()=>{
      if(p.meta.runtime==='native'){
        const script=fileURLToPath(new URL('media-import.mjs',import.meta.url));
        await execute(process.execPath,[script,p.modelDirectory,values.role,source],{env:isolatedEnvironment(p),timeoutMs:10*60*1000});
      }else{
        if(/[,:]/.test(source))throw Error('Docker model import source path cannot contain comma or colon');
        await compose(p,['run','--rm','--no-deps','storage-init'],{capture:true});
        await execute('docker',['run','--rm','--network','none','--user',p.configUser,'--mount',`type=volume,source=${p.meta.modelsVolume || p.meta.volume+'-models'},target=${p.modelDirectory},volume-nocopy`,'--mount',`type=bind,source=${source},target=/import,readonly`,p.meta.image,'node','scripts/media-import.mjs',p.modelDirectory,values.role,'/import'],{env:isolatedEnvironment(p),timeoutMs:10*60*1000});
      }
    });return;
  }
  if (command === 'token') { console.info(p.env.MOTE_TOKEN); return; }
  if (command === 'status') {
    const state = p.meta.runtime === 'native' ? await nativeIdentity(p) : { compose: await compose(p, ['ps', '--all', '--format', 'json'], { capture: true }) };
    print({ profile: p.profile, runtime: p.meta.runtime, configurationFile: p.configFile, dataDir: p.meta.runtime === 'native' ? p.dataDir : p.meta.volume, port: p.port, url: p.url, healthy: await health(p), ...state }); return;
  }
  if (command === 'exec') {
    if (!tail.length) throw Error('exec requires -- COMMAND ARG...');
    await execute(tail[0], tail.slice(1), { env: isolatedEnvironment(p), timeoutMs: 24 * 60 * 60 * 1000 }); return;
  }
  if (command === 'compose') {
    if (p.meta.runtime !== 'docker' || !tail.length) throw Error('compose requires a Docker profile and -- SUBCOMMAND ARG...');
    await withProfileLock(p, () => compose(p, tail, { timeoutMs: 20 * 60 * 1000 })); return;
  }
  if (command === 'launchd') {
    if (p.meta.runtime !== 'native') throw Error('launchd requires a native profile');
    const { label, contents } = launchdXml(p, values.node);
    const path = join(p.directory, 'generated', `${label}.plist`); await writeFile(path, contents, { mode: 0o600 });
    print({ generated: path, label, installed: false, configurationFile: p.configFile }); return;
  }
  if (command === 'tls') {
    if (p.meta.runtime !== 'docker' || values.enable === values.disable) throw Error('tls requires a Docker profile and exactly one of --enable / --disable');
    p.meta.tls = Boolean(values.enable);
    if (p.meta.tls && !/^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/i.test(p.env.MOTE_TLS_DOMAIN ?? '')) throw Error('Set server.tls.domain in this private mote.yaml first');
    await withProfileLock(p, async () => { await updateProfileConfiguration(p, document => { document.server.tls.enabled = p.meta.tls; }); await atomicJson(p.metaFile, p.meta); }); print({ tls: p.meta.tls, applyWith: `start --profile ${p.profile}` }); return;
  }
  let result;
  await withProfileLock(p, async () => {
    if (command === 'connectors-prepare') {
      if (p.meta.runtime !== 'native') throw Error('Optional connector CLIs require the full Docker image; core retains their missing-runtime readiness');
      const environment = { ...Object.fromEntries(['PATH','HOME','TMPDIR','LANG'].filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]])), ...inheritedProxyEnvironment(), NODE_USE_ENV_PROXY: '1' };
      await execute(process.execPath, [join(resolve(p.meta.release), 'scripts/connector-runtime.mjs')], { cwd: resolve(p.meta.release), env: environment, capture: false, timeoutMs: 15 * 60 * 1000 });
      return;
    }
    if (command === 'start') result = await start(p);
    else if (command === 'run') { if (p.meta.runtime !== 'native') throw Error('Use start for a Docker profile'); result = await startNative(p, true); }
    else if (command === 'stop') result = await stop(p);
    else if (command === 'migrate-storage-owner') result = await migrateStorageOwner(p);
    else if (command === 'migrate-v2') {
      if (p.meta.runtime !== 'native') throw Error('migrate-v2 requires a native profile');
      if ((await nativeIdentity(p)).running) throw Error('Stop this profile before migrating to v2');
      const script = fileURLToPath(new URL('./migrate-v2.ts', import.meta.url));
      await execute(process.execPath, ['--import', 'tsx', script, '--data', p.dataDir, ...(values['dry-run'] ? ['--dry-run'] : [])], { cwd: resolve(p.meta.release), env: isolatedEnvironment(p), capture: false, timeoutMs: 30 * 60 * 1000 });
      return;
    }
    else if (command === 'backup') result = { backup: await backupProfile(p, values.out) };
    else if (command === 'restore') { if (!values.from) throw Error('restore requires --from BACKUP'); result = await restoreProfile(p, values.from); }
    else throw Error('Unknown command; use --help');
  });
  if (result?.wait) { const finished = await result.wait(); process.exitCode = finished.code ?? 1; }
  else print({ profile: p.profile, ...result });
}
await main().catch(error => { console.error(`Mote: ${error.message}`); process.exitCode = 1; });
