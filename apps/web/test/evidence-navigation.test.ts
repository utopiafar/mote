import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {changeEvidenceRoute,evidenceRoute,readEvidenceRoute} from '../src/plugins/reader/index.js';
import {evidenceLocation,readEvidenceLocation} from '../src/plugins/reader/evidence-route.js';
import {containDialogFocus} from '../src/dialog-focus.js';
const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
test('detail history preserves the exact origin filters, replaces nested evidence and closes with one back',async()=>{
 const dom=new JSDOM('<!doctype html>',{url:'http://localhost/#/library?source=generated&after=2020-01-01'}),w=dom.window;
 const before=w.history.length,origin=w.location.hash;
 changeEvidenceRoute(w as unknown as Window,'capture:'+id.toUpperCase());assert.equal(w.history.length,before+1);assert.equal(readEvidenceRoute(w.location.hash),'capture:'+id);assert.match(w.location.hash,/source=generated/);
 changeEvidenceRoute(w as unknown as Window,'memory:'+id);assert.equal(w.history.length,before+1);assert.equal(readEvidenceRoute(w.location.hash),'memory:'+id);
 const closed=new Promise(resolve=>w.addEventListener('popstate',resolve,{once:true}));changeEvidenceRoute(w as unknown as Window,null);await closed;assert.equal(w.location.hash,origin);
 const reopened=new Promise(resolve=>w.addEventListener('popstate',resolve,{once:true}));w.history.forward();await reopened;assert.equal(readEvidenceRoute(w.location.hash),'memory:'+id);w.close();
});
test('a direct evidence link closes in place and oversized refs cannot enter the reader',()=>{
 const dom=new JSDOM('<!doctype html>',{url:'http://localhost/#/library?view=memories&filter=published&evidence=memory%3A'+id});const before=dom.window.history.length;
 changeEvidenceRoute(dom.window as unknown as Window,null);assert.equal(dom.window.history.length,before);assert.equal(dom.window.location.hash,'#/library?view=memories&filter=published');
 assert.equal(readEvidenceRoute('#/library?evidence='+id),null);assert.throws(()=>evidenceRoute('#/library',id),/typed evidence/);assert.equal(readEvidenceRoute('#/library?evidence='+'x'.repeat(4097)),null);assert.equal(evidenceRoute('#/memories?x=1',null),'#/memories?x=1');dom.window.close();
});
test('a cited passage survives history and applies only to the typed capture',async()=>{
 const dom=new JSDOM('<!doctype html>',{url:'http://localhost/#/library/insights?insight=generated'}),w=dom.window,origin=w.location.hash;
 const ref='capture:'+id,passage={offset:205,length:18},target=evidenceLocation(ref,passage);
 assert.equal(changeEvidenceRoute(w as unknown as Window,target),target);
 assert.deepEqual(readEvidenceLocation(readEvidenceRoute(w.location.hash)!),{ref,passage});
 assert.equal(readEvidenceRoute(evidenceRoute(w.location.hash,'memory:'+id)),'memory:'+id);
 assert.equal(readEvidenceLocation(ref+'?passage=10,2001')?.passage,undefined);
 assert.equal(readEvidenceLocation(ref+'?passage=9007199254740991,1')?.passage,undefined);
 const closed=new Promise(resolve=>w.addEventListener('popstate',resolve,{once:true}));changeEvidenceRoute(w as unknown as Window,null);await closed;assert.equal(w.location.hash,origin);
 const forward=new Promise(resolve=>w.addEventListener('popstate',resolve,{once:true}));w.history.forward();await forward;
 assert.equal(readEvidenceRoute(w.location.hash),target);w.close();
});
test('a saved-record citation returns to its exact parent reader before the originating page',async()=>{
 const dom=new JSDOM('<!doctype html>',{url:'http://localhost/#/ask?conversation=generated'}),w=dom.window,origin=w.location.hash;
 const parent='capture:'+id,child='capture:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 changeEvidenceRoute(w as unknown as Window,parent);const parentHash=w.location.hash,before=w.history.length;
 changeEvidenceRoute(w as unknown as Window,child,{returnToCurrent:true});assert.equal(w.history.length,before+1);assert.equal(readEvidenceRoute(w.location.hash),child);
 const backParent=new Promise(resolve=>w.addEventListener('popstate',resolve,{once:true}));assert.equal(changeEvidenceRoute(w as unknown as Window,null),parent);await backParent;assert.equal(w.location.hash,parentHash);
 const backOrigin=new Promise(resolve=>w.addEventListener('popstate',resolve,{once:true}));changeEvidenceRoute(w as unknown as Window,null);await backOrigin;assert.equal(w.location.hash,origin);w.close();
});
test('detail focus contains outside keyboard focus, skips hidden controls and restores the opener',()=>{
 const dom=new JSDOM('<button id="origin">open</button><section id="dialog"><button id="first">close</button><div hidden><button id="hidden">hidden</button></div><button id="last">read</button></section>');
 const d=dom.window.document;for(const element of Array.from(d.querySelectorAll<HTMLElement>('button')))element.getClientRects=()=>[{}] as unknown as DOMRectList;
 const origin=d.querySelector<HTMLElement>('#origin')!,panel=d.querySelector<HTMLElement>('#dialog')!;origin.focus();const close=containDialogFocus(panel,origin);assert.equal(d.activeElement?.id,'first');
 origin.focus();d.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Tab',shiftKey:true,cancelable:true}));assert.equal(d.activeElement?.id,'last');
 d.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Tab',cancelable:true}));assert.equal(d.activeElement?.id,'first');close();assert.equal(d.activeElement,origin);dom.window.close();
});
