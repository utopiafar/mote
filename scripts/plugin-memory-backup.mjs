import {lstat,readdir,readFile,realpath} from 'node:fs/promises';
import {join} from 'node:path';

const hasTable=(db,name)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const safeSegment=part=>Boolean(part)&&!['.','..'].includes(part)&&!/[\\\x00-\x1f\x7f]/.test(part);
export const safePluginBackupPath=name=>{
 const packageFile=/^plugins\/packages\/[a-f0-9]{64}\/(.+)$/.exec(name);
 if(packageFile)return safeSegment(packageFile[1])&&packageFile[1].split('/').every(safeSegment);
 return false;
};
async function plainDirectory(path){const info=await lstat(path);if(!info.isDirectory()||await realpath(path)!==path)throw Error('Plugin backup links and special files are not allowed');}
async function ordinary(path){const info=await lstat(path);if(!info.isFile()||info.nlink!==1||await realpath(path)!==path)throw Error('Plugin backup links and special files are not allowed');}
async function artifactFiles(source,relative){await plainDirectory(join(source,relative));const result=[];for(const name of await readdir(join(source,relative))){const file=relative+'/'+name;if(!safePluginBackupPath(file))throw Error('Invalid plugin artifact path');const info=await lstat(join(source,file));if(info.isDirectory()){await plainDirectory(join(source,file));result.push(...await artifactFiles(source,file));}else{await ordinary(join(source,file));result.push(file);}}return result;}
/** Collects installed fixed plugin package artifacts for offline vault backup. */
export async function pluginMemoryBackup(source,db){
 const paths=[],databases=[],providers=[];
 const builds=hasTable(db,'plugin_build_instances')?db.prepare('SELECT json FROM plugin_build_instances ORDER BY rowid').all().map(row=>JSON.parse(String(row.json))):[];
 const packages=[...new Map(builds.filter(value=>value.kind==='package'&&value.package).map(value=>value.package).map(value=>[value.view.id+':'+value.view.source.digest,value])).values()];
 const instances=builds.filter(value=>value.kind==='instance'&&value.instance).map(value=>value.instance.view);
 for(const instance of instances){const pkg=packages.find(value=>value.view.id===instance.packageId);if(!pkg)throw Error('A retained plugin instance has no package');}
 for(const pkg of packages){if(pkg.view.state!=='installed')continue;const digest=pkg.view.source?.digest;if(!/^[a-f0-9]{64}$/.test(digest))throw Error('Invalid fixed plugin artifact digest');const relative='plugins/packages/'+digest;await plainDirectory(join(source,relative));const lock=JSON.parse(await readFile(join(source,relative,'mote-install-lock.json'),'utf8'));if(lock.digest!==digest||JSON.stringify(lock.source)!==JSON.stringify(pkg.view.source))throw Error('The fixed plugin artifact lock does not match its retained package');paths.push(...await artifactFiles(source,relative));}
 return {paths:[...new Set(paths)],databases,providers};
}
