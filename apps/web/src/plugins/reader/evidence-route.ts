import {pageHash,parseEvidenceRef,parseMoteReference} from '@mote/shared/web-shell';
type Passage={offset:number;length:number};
const validPassage=({offset,length}:Passage)=>Number.isSafeInteger(offset)&&offset>=0&&Number.isSafeInteger(length)&&length>0&&length<=2000&&Number.isSafeInteger(offset+length);
function parsePassage(value:string|null){
 const match=value?.match(/^(\d{1,16}),(\d{1,4})$/);
 if(!match)return;
 const passage={offset:Number(match[1]),length:Number(match[2])};
 if(validPassage(passage))return passage;
}
export function evidenceLocation(ref:string,passage?:Passage){
 return passage&&validPassage(passage)&&parseEvidenceRef(ref)?.kind==='capture'?`${ref}?passage=${passage.offset},${passage.length}`:ref;
}
export function readEvidenceLocation(value:string){
 const [target,search]=value.split('?'),ref=parseMoteReference(target);
 if(!ref)return;
 const passage=parseEvidenceRef(ref)?.kind==='capture'?parsePassage(new URLSearchParams(search).get('passage')):undefined;
 return {ref,passage};
}
export function readEvidenceRoute(hash:string):string|null {
 const query=new URLSearchParams(hash.split('?')[1]),ref=parseMoteReference(query.get('evidence')??'');
 return ref?evidenceLocation(ref,parsePassage(query.get('passage'))):null;
}
export function evidenceRoute(hash:string,id:string|null):string {
 const [base,search]=hash.split('?'),query=new URLSearchParams(search);
 query.delete('passage');
 if(id){
  const location=readEvidenceLocation(id);if(!location)throw new Error('A typed evidence reference is required');
  query.set('evidence',location.ref);
  if(location.passage)query.set('passage',`${location.passage.offset},${location.passage.length}`);
 }else query.delete('evidence');
 return (base||pageHash('chat'))+(query.size?'?'+query:'');
}
/** One reversible detail entry retains its origin route and other query filters. */
export function changeEvidenceRoute(browser:Pick<Window,'location'|'history'>,id:string|null,options?:{returnToCurrent?:boolean}):string|null {
 const current=browser.location.hash,next=evidenceRoute(current,id),state=browser.history.state;
 if(next===current)return readEvidenceRoute(next);
 if(id){
  if(readEvidenceRoute(current)&&options?.returnToCurrent)browser.history.pushState({...state,moteEvidenceParent:current},'',next);
  else if(readEvidenceRoute(current))browser.history.replaceState(state,'',next);
  else browser.history.pushState({...state,moteEvidenceReturn:current},'',next);
 }else if(typeof state?.moteEvidenceParent==='string'&&readEvidenceRoute(state.moteEvidenceParent)&&evidenceRoute(current,null)===evidenceRoute(state.moteEvidenceParent,null)){
  browser.history.back();return readEvidenceRoute(state.moteEvidenceParent);
 }else if(typeof state?.moteEvidenceReturn==='string'&&evidenceRoute(current,null)===evidenceRoute(state.moteEvidenceReturn,null)){browser.history.back();}
 else browser.history.replaceState(state,'',next);
 return readEvidenceRoute(next);
}
