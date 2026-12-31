import {browserEvidenceSchema,isBrowserEvidenceUrl} from '@mote/shared/browser-evidence';
import {cleanPage,conversation,key,pageKind} from './policy.js';

export async function observation(state,sender,body){
  const current=cleanPage(sender.url);
  if(!current||!body||typeof body.text!=='string'||!body.text.trim()||typeof body.title!=='string')return;
  const url=new URL(current),origin=url.origin;
  const {text}=body;
  const title=Array.from(body.title).slice(0,250).join('');
  let uri=current,identity,browser,thread;
  const kind=pageKind(url);
  if(kind==='article'&&body.kind==='article'){
    identity=[sender.documentId,body.visit,uri];
    browser={kind:'article',version:1,foregroundMs:body.foregroundMs};
  }else if(kind==='answers'&&body.kind==='answer'){
    const question=url.pathname.match(/^\/question\/(\d+)(?:\/answer\/(\d+))?\/?$/);
    if(!question||!/^\d+$/.test(body.answerId))return;
    uri=origin+'/question/'+question[1]+'/answer/'+body.answerId;
    identity=[sender.documentId,body.visit,uri];
    browser={kind:'answer',version:1,answerId:body.answerId,foregroundMs:body.foregroundMs};
  }else if(conversation(url)&&body.kind==='message'){
    uri=conversation(url);
    if(!body.final||!body.id||!body.turn||typeof body.id!=='string'||typeof body.turn!=='string'||
        body.id.length>256||body.turn.length>256)return;
    thread=await key(uri);
    if(state.excluded.includes(thread))return;
    identity=[thread,body.role,body.id];
    browser={kind:'message',version:1,sessionId:thread,turnId:await key(thread,body.turn),
      role:body.role,order:body.order,final:body.final};
  }else return;
  if(!browserEvidenceSchema.safeParse(browser).success||!isBrowserEvidenceUrl(uri))return;
  const externalId='browser-'+await key(origin,...identity);
  const item={externalId,revision:crypto.randomUUID(),observedAt:new Date().toISOString(),
    kind:thread?'message':'event',layer:'snapshot',title,text,uri,
    ...(thread?{document:{contentRole:'transcript'}}:{}),providerMeta:{browser}};
  return {origin,owner:state.grant.credentialId,epoch:state.sites[origin],thread,item,
    fingerprint:await key(externalId,text,kind==='answers'?body.foregroundMs:null)};
}
