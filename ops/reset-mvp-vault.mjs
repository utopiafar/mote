import {existsSync,lstatSync,readFileSync} from 'node:fs';
import {resolve,join,parse} from 'node:path';
import {fileURLToPath} from 'node:url';

export function resetMvpVault(directory,{confirm=false}={}){
  if(!confirm)throw Error('Legacy --confirm-clear is unavailable. Use a new empty directory.');
  const root=resolve(directory);
  if(root===parse(root).root||!existsSync(root)||!lstatSync(root).isDirectory()||lstatSync(root).isSymbolicLink())throw Error('Expected an existing, non-symlink Mote data directory.');
  const pidFile=join(root,'server.pid');
  if(existsSync(pidFile)){
    if(!lstatSync(pidFile).isFile()||lstatSync(pidFile).isSymbolicLink())throw Error('Server PID marker must be an ordinary file.');
    const pid=Number(readFileSync(pidFile,'utf8').trim());
    if(!Number.isSafeInteger(pid)||pid<=0)throw Error('Server PID marker is invalid; confirm the server is stopped before resetting.');
    {
      try{process.kill(pid,0);throw Error('Stop the Mote server before clearing its vault.');}
      catch(error){if(error.code!=='ESRCH')throw error;}
    }
  }
  const connectors=join(root,'connectors');
  if(existsSync(connectors)&&(!lstatSync(connectors).isDirectory()||lstatSync(connectors).isSymbolicLink()))throw Error('Connector storage must be an ordinary directory.');
  throw Error('Epoch 8 never resets existing vaults. Preserve this directory and start in a new empty directory.');

}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const index=process.argv.indexOf('--data-dir');
  if(index!==2||!process.argv[index+1]||process.argv.length!==5||process.argv[4]!=='--confirm-clear'){
    console.error('Usage: node ops/reset-mvp-vault.mjs --data-dir <directory> --confirm-clear');process.exitCode=2;
  }else{
    try{console.log(JSON.stringify(resetMvpVault(process.argv[index+1],{confirm:true})));}
    catch(error){console.error(error.message);process.exitCode=1;}
  }
}
