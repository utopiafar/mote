// Local generated-source load fixture. Only the producer crosses this proxy.
// Never persist an authorization header, a request body, or a response body.
import {createServer,request} from 'node:http';
import {mkdirSync,renameSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {once} from 'node:events';

const controls=new Map();
function record(path,data){
  writeFileSync(path+'.tmp',JSON.stringify(data),{mode:0o600,flag:'wx'});
  renameSync(path+'.tmp',path);
}

export async function command(control,action){
  const update=controls.get(control);
  if(!update)throw Error('No active generated producer for this control');
  update(action);
}

export async function startProxy({upstream,control,sourceBatchAck=false,timeoutMs=5000}){
  const destination=new URL(upstream);
  if(destination.protocol!=='http:'||destination.hostname!=='127.0.0.1'||!destination.port||
     destination.username||destination.password||destination.href!==destination.origin+'/')
    throw Error('A disposable loopback Central is required');
  if(controls.has(control))throw Error('Generated producer control is already active');
  const directory=dirname(control),statePath=join(directory,'state.json'),receiptPath=join(directory,'dropped.json');
  mkdirSync(directory,{mode:0o700,recursive:true});
  let offline=false,armed=false;
  const update=action=>{
    if(action==='arm'&&sourceBatchAck)armed=true;
    else if(action==='offline'||action==='recover')offline=action==='offline';
    else throw Error('Unknown producer command');
    const appliedAt=Date.now();
    record(control,{action,appliedAt});
    record(statePath,{mode:offline?'offline':'online',appliedAt});
  };
  update('recover');
  const server=createServer((incoming,outgoing)=>{
    if(offline){outgoing.destroy();return;}
    const path=incoming.url;
    const batch=incoming.method==='POST'&&/^\/api\/sources\/[a-zA-Z0-9._-]+\/items\/batch$/.test(path);
    if(!batch&&!(incoming.method==='GET'&&path==='/api/fixture/state')){
      outgoing.writeHead(404).end();return;
    }
    const headers={};
    for(const key of ['authorization','content-type','content-length','x-mote-ingress-version'])
      if(incoming.headers[key])headers[key]=incoming.headers[key];
    const forward=request({host:destination.hostname,port:destination.port,method:incoming.method,path,headers},response=>{
      response.on('error',()=>outgoing.destroy());
      if(batch&&armed&&response.statusCode>=200&&response.statusCode<300){
        armed=false;
        response.on('end',()=>{
          record(receiptPath,{status:response.statusCode,at:Date.now()});
          outgoing.destroy();
        });
        response.resume();
      }else{
        outgoing.writeHead(response.statusCode,{'content-type':response.headers['content-type']??'application/json'});
        response.pipe(outgoing);
      }
    });
    incoming.on('error',()=>forward.destroy());
    forward.setTimeout(timeoutMs,()=>forward.destroy());
    forward.on('error',()=>outgoing.destroy());
    incoming.pipe(forward);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  controls.set(control,update);
  return {url:'http://127.0.0.1:'+server.address().port,receiptPath,statePath,
    async close(){
      controls.delete(control);
      const stopped=once(server,'close');
      server.close();
      server.closeAllConnections();
      await stopped;
    }};
}
