import {createOfficialReadPacks} from '../dist/tools/official-read-packs.js';
const special=new Set(createOfficialReadPacks().filter(tool=>tool.exposure==='catalog'&&tool.name!=='action_catalog').map(tool=>tool.name));
const manifests=new WeakMap();
/** Fixture clients use the actual on-demand gateway, never hidden endpoints. */
export async function catalogRequest(bridge,tool,args={}){
 const send=(name,body)=>fetch(bridge.url+'/'+name,{method:'POST',headers:{authorization:'Bearer '+bridge.token,'content-type':'application/json'},body:JSON.stringify(body)});
 if(!special.has(tool))return send(tool,args);
 const direct=await send(tool,args);
 if(direct.status!==400)return direct;
 const body=await direct.clone().json().catch(()=>null);
 if(!String(body?.error??'').includes('use the discovered capability gateway'))return direct;
 let pinned=manifests.get(bridge);if(!pinned){pinned=new Map();manifests.set(bridge,pinned);}
 if(!pinned.has(tool)){const discovery=await send('capability_discover',{name:tool});if(!discovery.ok)return direct;pinned.set(tool,(await discovery.json()).data.version);}
 return send('capability_execute',{name:tool,version:pinned.get(tool),argumentsJson:JSON.stringify(args)});
}
