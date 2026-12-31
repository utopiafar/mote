import assert from 'node:assert/strict';
import type {browserCentral} from './browser-central.js';

export type BrowserHost=Pick<Awaited<ReturnType<typeof browserCentral>>,'serverUrl'|'owner'|'client'>;

export async function connectBrowser({serverUrl,owner,client}:BrowserHost,suffix='generated'){
  const sourceId='browser-'+suffix,deviceId='profile-'+suffix;
  const invite=await owner('POST','/api/connections/collector-invitations',{
    label:'Mote Browser',serverUrl,browser:true,deviceId,allowedSourceIds:[sourceId],
  });
  const redeem={deviceName:'Synthetic browser',deviceId,platform:'other',code:invite.invitation.code};
  const endpoint='/api/connections/redeem';
  await client()('POST',endpoint,redeem,403);
  const grant=await client()('POST',endpoint,{...redeem,expectedCollectorSourceId:sourceId});
  assert.equal(grant.scope,'collector');
  const collector=client(grant.token);
  const source={id:sourceId,deviceId,name:'Mote Browser',kind:'custom',platform:'import',initialSync:'new_only',retention:'snapshot'};
  assert.equal((await collector('POST','/api/sources',source)).id,sourceId);
  const path='/api/sources/'+sourceId+'/items';
  async function put(item:object,expected=200){
    const result=await collector('PUT',path,item,expected);
    if(expected===200){
      assert.equal(result.receipt.sourceId,sourceId);
      assert.equal(result.receipt.id,result.id);
      assert.equal(result.receipt.state,'received');
    }
    return result;
  }
  return {collector,source,sourceId,deviceId,put,credentialId:grant.credentialId as string};
}

export function reading(id:string,uri:string,text:string,at=new Date().toISOString()){
  return {externalId:id,revision:'r1',observedAt:at,layer:'snapshot',kind:'event',title:'Synthetic optics',uri,text,
    providerMeta:{browser:{kind:'article',version:1,foregroundMs:5600}}};
}

export type BrowserScope={sourceId:string;origin:string|null;version:string;count:number;lastReceivedAt:string};
export async function historyScope(owner:BrowserHost['owner'],sourceId:string,origin:string|null){
  const scopes:BrowserScope[]=(await owner('GET','/api/browser/history')).items;
  const scope=scopes.find(s=>s.sourceId===sourceId&&s.origin===origin);
  assert.ok(scope,'Missing preview for the exact source and site');
  const {version,count}=scope;
  assert.match(version,/^[a-f0-9]{64}$/);
  return {count,selection:{origin,sourceId,version}};
}
