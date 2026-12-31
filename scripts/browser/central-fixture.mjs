import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {browserCentral} from '../../apps/server/test/helpers/browser-central.ts';

// A loopback transport between Chrome and a real, disposable Central. Only
// source write replies can be disturbed. No token, invitation or full request
// headers are recorded. All reads used for assertions bypass the transport.
export async function endpoint(t,suffix='one'){
  const central=await browserCentral(t);
  const sourceId='generated-browser-'+suffix,deviceId='generated-profile-'+suffix;
  const attempts=[],receipts=[],redemptions=[],errors=[];
  let unauthorized=false;
  let mode='online',release,held=false;
  function setMode(value){
    release?.();
    release=undefined;
    mode=value;
  }
  const server=createServer((req,res)=>{
    void forward(req,res).catch(error=>{errors.push(error.message);res.destroy();});
  });
  async function forward(req,res){
    const {method,url}=req;
    if(!url.startsWith('/api/')){res.writeHead(404).end();return;}
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const body=chunks.length?Buffer.concat(chunks):undefined;
    const items=method!=='OPTIONS'&&/^\/api\/sources\/[^/]+\/items(\/batch)?$/.test(url)&&body;
    if(items){
      const data=JSON.parse(body);
      for(const item of data.items??[data])attempts.push({item,version:req.headers['x-mote-ingress-version'],mode});
      if(mode==='offline'){res.destroy();return;}
      // Inject failure only for the selected synthetic item. A healthy site
      // still has to obtain its own authentic, matching Central receipt.
      if([400,503].includes(mode?.status)&&(data.items??[data]).some(item=>item.uri===mode.uri)){
        res.writeHead(mode.status,{'content-type':'application/json'}).end(JSON.stringify({message:'Fixture rejection'}));
        return;
      }
    }
    if(method==='POST'&&url==='/api/connections/redeem'){
      const {deviceId,expectedCollectorSourceId}=JSON.parse(body);
      redemptions.push({deviceId,expectedCollectorSourceId});
    }
    const headers={...req.headers};
    for(const name of ['host','connection','content-length','accept-encoding'])delete headers[name];
    const response=await fetch(central.serverUrl+url,{method,headers,body,redirect:'error'});
    if(response.status===401)unauthorized=true;
    const bytes=Buffer.from(await response.arrayBuffer());
    let payload=bytes;
    if(items&&response.ok){
      const result=JSON.parse(bytes);
      for(const row of result.receipts??[result]){
        assert.equal(row.receipt.version,2);
        receipts.push(structuredClone(row.receipt));
        if(mode==='mismatch')row.receipt.revision='wrong-'+row.receipt.revision;
      }
      if(mode==='mismatch')payload=Buffer.from(JSON.stringify(result));
      if(mode==='hold'){
        assert.ok(!held,'Expected a single in-flight write');
        held=true;
        await new Promise(resolve=>{release=resolve;});
        held=false;
      }
    }
    const outgoing=Object.fromEntries(response.headers);
    for(const name of ['content-length','content-encoding','transfer-encoding','connection'])delete outgoing[name];
    res.writeHead(response.status,outgoing).end(payload);
  }
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    setMode('online');
    const closed=once(server,'close');
    server.close();
    server.closeAllConnections();
    await closed;
    assert.deepEqual(errors,[]);
  });
  const serverUrl='http://127.0.0.1:'+server.address().port;
  async function pairing(scope='collector'){
    const grant=await central.invite({deviceId,serverUrl,...(scope==='collector'?{allowedSourceIds:[sourceId]}:{})},scope);
    return {format:'mote.browser',version:1,deviceId,sourceId,uri:grant.uri};
  }
  const read=path=>central.owner('GET',path);
  const rows=async()=> (await read('/api/source-items?limit=200&sourceId='+sourceId)).items;
  const inventory=async()=> (await read('/api/connections')).items;
  const history=async row=> (await read('/api/sources/'+sourceId+'/history?externalId='+encodeURIComponent(row.externalId))).items;
  const organize=async()=>{
    await central.service.materialOrganizer.tick(100);
    return (await read('/api/library/browse?sourceId='+sourceId)).items;
  };
  return {central,sourceId,deviceId,serverUrl,attempts,receipts,redemptions,read,rows,inventory,history,organize,
    pairing,setMode,held:()=>held,unauthorized:()=>unauthorized};
}
