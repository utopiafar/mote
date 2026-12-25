import { configurationFromFile,configurationBootstrap,serverConfigDomain,registerBuiltinDomains,ConfigError } from './config.js';
import { buildApp } from './app.js';
import { readFileSync,writeFileSync,unlinkSync,existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeRuntimeListener, cleanupRuntimeListener } from './runtime-listener.js';
import { ConfigService } from './config-service.js';

export interface ServerStartOptions {
  /** Trusted assembly inputs supplied by the private plugin-dev host. */
  dependencies?: Parameters<typeof buildApp>[1];
}

/** Reusable Central start path for trusted hosts. `index.ts` is the executable
 * entry; importing this module never starts a process by itself. */
export async function startServer(options: ServerStartOptions = {}) {
const selected=configurationFromFile();
const configService=new ConfigService({path:selected.path});
registerBuiltinDomains(configService);
try{await configService.initialize();}catch(error){await configService.close();throw error;}
const bootstrap=configurationBootstrap(configService),server=configService.current(serverConfigDomain);
const configFile=bootstrap.configFile,instanceId=randomUUID();
process.on('exit',()=>cleanupRuntimeListener(configFile,process.pid,instanceId));
const pidPath=join(bootstrap.dataDir,'server.pid');
if(existsSync(pidPath)) {
  const pid=Number(readFileSync(pidPath,'utf8').trim());
  // We have not acquired this lock yet. A matching PID is an earlier process's
  // leftover (notably PID 1 after a container restart), rather than another node.
  if(pid!==process.pid) {
    try {process.kill(pid,0);throw Object.assign(new Error('Central data directory already in use'),{code:'MOTE_DATA_IN_USE'});}
    catch(e){if((e as NodeJS.ErrnoException).code!=='ESRCH')throw e;}
  }
  unlinkSync(pidPath);
}
writeFileSync(pidPath,String(process.pid),{mode:0o600,flag:'wx'});
process.on('exit',()=>{try{if(existsSync(pidPath)&&readFileSync(pidPath,'utf8').trim()===String(process.pid))unlinkSync(pidPath);}catch{/* Never print a filesystem exception containing private paths. */}});
const {app,startBackgroundWork}=await buildApp({...selected,privateCredential:bootstrap.owner},{...options.dependencies,backgroundWorker:true,deferBackgroundStart:options.dependencies?.deferBackgroundStart??true,configService});
app.addHook('onSend',async(req,reply,payload)=>{if(req.routeOptions.url==='/api/health')reply.header('X-Mote-Runtime-Instance',instanceId);return payload;});
let closing=false;
let backgroundStartTimer:ReturnType<typeof setTimeout>|undefined;
const signals=['SIGTERM','SIGINT'] as const;
const shutdown=async()=>{
  if(closing)return;closing=true;
  if(backgroundStartTimer){clearTimeout(backgroundStartTimer);backgroundStartTimer=undefined;}
  try{
    await app.close();
    // HTTP can already serve requests while the runtime locator is being
    // published. Join that write before exit so it cannot outlive cleanup.
    await starting;
    console.info(JSON.stringify({event:'server.stopped'}));process.exit(0);
  }catch{console.error(JSON.stringify({event:'server.stop_failed',category:'shutdown'}));process.exit(1);}
};
// Install before listen(): callers may stop Central as soon as HTTP is live,
// including on restart while old server.listening diagnostics remain on disk.
for(const signal of signals)process.on(signal,shutdown);
const starting=(async()=>{
  await app.listen({host:server.host,port:server.port});
  const address=app.server.address();
  if(!address||typeof address==='string')throw Error('Invalid server listener');
  await writeRuntimeListener(configFile,{version:1,pid:process.pid,port:address.port,address:address.address,instanceId});
  console.info(JSON.stringify({event:'server.listening',port:address.port,tokenConfigured:true}));
  if(!closing){
    backgroundStartTimer=setTimeout(()=>{
      backgroundStartTimer=undefined;
      if(!closing)startBackgroundWork();
    },1500);
    backgroundStartTimer.unref?.();
  }
})();
try{await starting;}catch(error){
  if(!closing)for(const signal of signals)process.off(signal,shutdown);
  await app.close();throw error;
}
}

/** Stable, secret-free startup failure report shared by the entry and trusted hosts. */
export function reportStartFailure(error:unknown){
  const code=(error as {code?:unknown})?.code;
  const category=code==='MOTE_EPOCH8_SQLITE_ARCHIVE_REQUIRED'?'archive_sqlite_or_use_new_directory':
    code==='MOTE_PG_TOOLS_REQUIRED'?'install_matching_postgres_or_set_mote_pg_bin_dir':
    code==='MOTE_PG_TRGM_REQUIRED'?'install_or_enable_pg_trgm':
    code==='MOTE_PG_VAULT_MISMATCH'?'verify_database_and_files_pair':
    code==='MOTE_DATA_IN_USE'?'data_directory_in_use':code==='EADDRINUSE'?'port_in_use':code==='EACCES'||code==='EPERM'?'permission':'startup';
  console.error(JSON.stringify({event:'server.start_failed',category:error instanceof ConfigError?'configuration':category,...(error instanceof ConfigError?{field:error.field}:{})}));process.exitCode=1;
}
