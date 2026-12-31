export class DeliveryFailure extends Error {
  constructor(reason,status){super(reason);this.status=status;}
}

async function call(server,path,{token,method='GET',data,signal,version}={}){
  const timeout=AbortSignal.timeout(12000);
  let response;
  try{
    response=await fetch(server+path,{
      method,signal:signal?AbortSignal.any([timeout,signal]):timeout,
      credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',redirect:'error',
      headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{}),
        ...(version?{'x-mote-ingress-version':'2'}:{})},
      body:data?JSON.stringify(data):undefined,
    });
  }catch{throw new DeliveryFailure('offline');}
  if(!response.ok){
    const code=response.status;
    throw new DeliveryFailure(code===401||code===403?'revoked':
      code===408||code===429||code>=500?'temporary':'rejected',code);
  }
  try{return await response.json();}catch{throw new DeliveryFailure('invalid');}
}

export async function logout(grant){
  try{
    const result=await call(grant.serverUrl,'/api/login/logout',{method:'POST',token:grant.token});
    return result.revoked===true;
  }catch(e){return e.status===401;}
}

export async function verifyCollector({serverUrl,credentialId,deviceId,token},signal){
  const {credential,capabilities}=await call(serverUrl,'/api/connections/self',{token,signal});
  if(credential?.scope!=='collector'||credential.deviceId!==deviceId||credential.id!==credentialId||credential.serverUrl!==serverUrl||
     credential.platform!=='other'||capabilities?.ingest!==true||capabilities.archiveRead!==false||capabilities.ingressVersion!==2)
    throw new DeliveryFailure('invalid');
}

export async function redeem({serverUrl,sourceId,deviceId,code}){
  const name='Mote Browser';
  const grant=await call(serverUrl,'/api/connections/redeem',{method:'POST',
    data:{code,deviceId,deviceName:name,platform:'other',expectedCollectorSourceId:sourceId}});
  if(grant.scope!=='collector'||grant.serverUrl!==serverUrl||!grant.credentialId||typeof grant.token!=='string'||!grant.token)
    throw new DeliveryFailure('invitation');
  const {token,credentialId}=grant;
  try{
    await verifyCollector({serverUrl,credentialId,deviceId,token});
    const registration={id:sourceId,kind:'custom',platform:'import',deviceId,name,initialSync:'new_only',retention:'snapshot'};
    const source=await call(serverUrl,'/api/sources',{method:'POST',token,data:registration});
    if(!source.enabled||!Object.entries(registration).every(([k,v])=>source[k]===v))throw new DeliveryFailure('invitation');
    return {token,credentialId,sourceId,deviceId,serverUrl};
  }catch(error){await logout(grant);throw error;}
}

export function verifiedReceipt(reply,sourceId,item){
  const r=reply?.receipt;
  return r?.version===2&&r.kind==='source-item'&&r.state==='received'&&
    r.id===reply.id&&typeof r.id==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(r.id)&&
    typeof r.duplicate==='boolean'&&reply.duplicate===r.duplicate&&
    r.sourceId===sourceId&&r.externalId===item.externalId&&r.revision===item.revision;
}

export async function deliver(grant,item,signal){
  // Revalidate before sending the body, including after a cold restart.
  // Never send a queued item to a replacement Central or another credential.
  await verifyCollector(grant,signal);
  let result;
  try{
    result=await call(grant.serverUrl,'/api/sources/'+encodeURIComponent(grant.sourceId)+'/items',
      {method:'PUT',data:item,token:grant.token,version:true,signal});
  }catch(error){
    if(error.status===410)throw new DeliveryFailure('removed');
    // Only an item-specific rejection of the actual PUT can retire this
    // revision from automatic retry. A paused source (409) can resume.
    if([400,413,415,422].includes(error.status))throw new DeliveryFailure('permanent',error.status);
    throw error;
  }
  if(!verifiedReceipt(result,grant.sourceId,item))throw new DeliveryFailure('invalid');
  return {id:result.receipt.id,at:new Date().toISOString()};
}
