import test from 'node:test';
import assert from 'node:assert/strict';
import {estimateSerializedTokens,type ContextReader} from '@mote/agent';
import {openingMemoryContext,openingMemoryStandingIndexEntry,FULL_STANDING_INLINE_MAX_CARDS,FULL_STANDING_INLINE_MAX_TOKENS,STANDING_INDEX_MAX_ENTRIES,STANDING_INDEX_MAX_TOKENS} from '../src/opening-memory.js';

const createdAt='2026-09-18T00:00:00Z';
const originalId='6f28159f-242b-5442-9a0c-a17958985a52';
const reader=(details:Record<string,unknown>[]):ContextReader=>({
  search:async()=>[],timeline:async()=>({items:[],nextCursor:null}),evidence:async()=>[],activity:async()=>({}),devices:async()=>[],
  memories:async args=>({items:args.id?details.filter(item=>item.id===args.id):details}),
});
const card=(id:string,extra:Record<string,unknown>={})=>({id,title:'Generated account',statement:'The source narrator planned a visit.',uncertainty:'The outcome is unknown.',status:'published',tier:'episode',createdAt,evidenceIds:[originalId],...extra});

test('opening leads preserve derived limits without disclosing original evidence or owner statements',async()=>{
 const detail=card('generated-card',{admission:{layer:'memory',reason:'Generated reason',scope:'Only the source narrator and this dated plan',attribution:'observed'},validFrom:'2026-09-18T00:00:00+08:00',validUntil:'2026-10-01T00:00:00+08:00',
  evidence:[{id:originalId,quote:'GENERATED ORIGINAL QUOTE',attributionContext:{version:1,ownerRelation:'owner',basis:'owner_source',itemAnnotations:[{targetId:'generated-owner',revision:1,fingerprint:'a'.repeat(64),note:'GENERATED OWNER STATEMENT'}]}}]});
 const result=await openingMemoryContext(reader([detail]),'What was planned?',{contextTime:'2026-09-20T00:00:00Z'});
 assert.equal(result.leads.length,1,'duplicate catalog candidates disclose one lead');
 assert.deepEqual(result.leads[0].admission,{scope:'Only the source narrator and this dated plan',attribution:'observed'});
 assert.equal(result.leads[0].validFrom,detail.validFrom);assert.equal(result.leads[0].validUntil,detail.validUntil);
 assert.deepEqual(result.evidenceDependencies,{version:1,complete:true,ids:['generated-card',originalId]});
 const serialized=JSON.stringify(result.leads);
 for(const privateValue of [originalId,'GENERATED ORIGINAL QUOTE','GENERATED OWNER STATEMENT','ownerRelation','itemAnnotations','Generated reason'])assert.ok(!serialized.includes(privateValue));
});

test('malformed optional metadata and legacy missing fields never manufacture a lead identity or validity',async()=>{
 const result=await openingMemoryContext(reader([
  card('legacy'),
  card('invalid',{admission:{layer:'memory',scope:'Generated',attribution:{toString:()=> 'user'}},validFrom:'2026-09-18',validUntil:'not-a-date'}),
 ]),'Generated question',{});
 assert.equal(result.leads.length,2);
 for(const lead of result.leads){assert.equal(lead.admission,undefined);assert.equal(lead.validFrom,undefined);assert.equal(lead.validUntil,undefined);}
 assert.deepEqual(result.evidenceDependencies.ids,['legacy',originalId,'invalid']);
});

test('all explicitly standing cards survive pagination and newer ordinary cards without clipping their limits',async()=>{
 const standing=Array.from({length:7},(_,index)=>card('standing-'+index,{contextPriority:'standing',title:'Generated standing title '.repeat(10)+index,
  statement:'Generated scoped constraint. '.repeat(40)+'EXACT APPLICABILITY TAIL',uncertainty:'Generated uncertainty. '.repeat(20)+'UNCERTAINTY TAIL',
  admission:{layer:'memory',reason:'Generated standing choice',scope:'Only this generated project',attribution:index===0?'third_party':'user'}}));
 const ordinary=Array.from({length:12},(_,index)=>card('recent-'+index,{title:'Newer generated ordinary card',createdAt:'2026-09-19T00:00:00Z'})),details=[...standing,...ordinary],calls:any[]=[];
 const pageTurns:string[]=[];
 const scoped:ContextReader={...reader(details),memories:async args=>{
  calls.push(args);
  if(args.id)return {items:details.filter(item=>item.id===args.id)};
  if(args.contextPriority==='standing'){
   const offset=Number(args.cursor??0);
   pageTurns.push('read '+offset);
   if(offset+3<standing.length)setImmediate(()=>pageTurns.push('yield '+offset));
   return {items:standing.slice(offset,offset+3),nextCursor:offset+3<standing.length?String(offset+3):null};
  }
  return {items:ordinary.slice(0,args.limit)};
 }};
 const result=await openingMemoryContext(scoped,'Generated request',{deviceId:'generated',contextTime:'2026-09-20T00:00:00Z'});
 const inline=result.leads.filter(item=>item.contextPriority==='standing');
 assert.ok(inline.length<standing.length&&estimateSerializedTokens(inline).tokens<=FULL_STANDING_INLINE_MAX_TOKENS);
 assert.deepEqual(result.standingIndex,{total:7,inlineCount:inline.length,entries:standing.slice(inline.length).map(openingMemoryStandingIndexEntry),omittedCount:0});
 assert.deepEqual([...inline,...result.standingIndex!.entries].map(item=>item.id),standing.map(item=>item.id));
 assert.equal(result.leads.length,inline.length+5,'all standing items coexist with five optional ordinary leads');
 assert.equal(result.leads[0].title,standing[0].title);assert.equal(result.leads[0].statement,standing[0].statement);assert.equal(result.leads[0].uncertainty,standing[0].uncertainty);assert.equal(result.leads[0].admission?.attribution,'third_party');
 assert.equal(calls.filter(call=>call.contextPriority==='standing').length,3);
 assert.deepEqual(pageTurns,['read 0','yield 0','read 3','yield 3','read 6']);
 assert.equal(calls.filter(call=>call.id).length,0,'complete cards do not need another disclosure round trip');
 assert.ok(calls.every(call=>call.deviceId==='generated'&&call.asOf==='2026-09-20T00:00:00Z'));
 assert.ok(standing.every(item=>result.evidenceDependencies.ids.includes(item.id)));assert.equal(result.evidenceDependencies.complete,true);
});

test('an overview missing the statement or evidence ids still requires a detail read',async()=>{
 const details=[card('missing-statement'),card('missing-ids')],expanded:string[]=[];
 const result=await openingMemoryContext({memories:async args=>{
  if(args.id){expanded.push(args.id);return {items:details.filter(item=>item.id===args.id)};}
  return {items:args.contextPriority?[]:[{...details[0],statement:undefined},{...details[1],evidenceIds:undefined}]};
 }},'Generated request',{});
 assert.deepEqual(expanded,details.map(item=>item.id));
 assert.deepEqual(result.evidenceDependencies,{version:1,complete:true,ids:['missing-statement',originalId,'missing-ids']});
});

test('a repeated standing cursor fails explicitly instead of returning a partial standing set',async()=>{
 const scoped={...reader([]),memories:async()=>({items:[],nextCursor:'repeated'})};
 await assert.rejects(openingMemoryContext(scoped,'Generated request',{}),/pagination changed/);
});

test('coding-scoped standing memories stay out of general chat opening context unless coding scope is requested',async()=>{
 const personalStanding=card('personal-standing',{domain:'personal',contextPriority:'standing',title:'Personal preference',
  admission:{layer:'memory',reason:'Durable preference',scope:'General personal chat',attribution:'user'}});
 const codingDomainStanding=card('coding-domain-standing',{domain:'coding',contextPriority:'standing',title:'Coding rule',
  admission:{layer:'memory',reason:'Project convention',scope:'Generated project only',attribution:'user'}});
 const scopedRefStanding=card('scoped-ref-standing',{domain:'personal',scopeRefs:[{projectKey:'generated-repo',provider:'opencode'}],contextPriority:'standing',title:'Repo-scoped rule',
  admission:{layer:'memory',reason:'Repo convention',scope:'Generated repo',attribution:'user'}});
 const details=[personalStanding,codingDomainStanding,scopedRefStanding];
 const scoped:ContextReader={...reader(details),memories:async args=>{
  if(args.id)return {items:details.filter(item=>item.id===args.id)};
  // Return all cards on both standing AND ordinary passes to ensure coding
  // standing cards cannot re-enter general chat via ordinary recent/search pages.
  return {items:details,nextCursor:null};
 }};
 const general=await openingMemoryContext(scoped,'How was my week?',{contextTime:'2026-09-20T00:00:00Z'});
 assert.deepEqual(general.leads.map(lead=>lead.id),['personal-standing']);
 const codingExplicit=await openingMemoryContext(scoped,'Check coding rules',{contextTime:'2026-09-20T00:00:00Z',includeCodingStanding:true});
 assert.deepEqual(codingExplicit.leads.map(lead=>lead.id),['personal-standing','coding-domain-standing','scoped-ref-standing']);
 const projectScoped=await openingMemoryContext(scoped,'Check repo rules',{contextTime:'2026-09-20T00:00:00Z',projectKey:'generated-repo'});
 assert.deepEqual(projectScoped.leads.map(lead=>lead.id),['personal-standing','coding-domain-standing','scoped-ref-standing']);
});

test('large standing sets paginate the ordinary recent pass instead of starving ordinary leads',async()=>{
 const standing=Array.from({length:105},(_,index)=>card('standing-'+index,{domain:'coding',contextPriority:'standing',title:'Coding rule '+index,
  admission:{layer:'memory',reason:'Generated coding rule',scope:'Generated project',attribution:'user'}}));
 const ordinary=Array.from({length:5},(_,index)=>card('ordinary-'+index,{domain:'personal',title:'Personal update '+index}));
 const all=[...standing,...ordinary];
 const scoped:ContextReader={...reader(all),memories:async args=>{
  if(args.id)return {items:all.filter(item=>item.id===args.id)};
  if(args.contextPriority==='standing'){
   const offset=Number(args.cursor??0),size=args.limit??100;
   return {items:standing.slice(offset,offset+size),nextCursor:offset+size<standing.length?String(offset+size):null};
  }
  if(args.tier==='consolidated'||args.query)return {items:[],nextCursor:null};
  const offset=Number(args.cursor??0),size=args.limit??100;
  return {items:all.slice(offset,offset+size),nextCursor:offset+size<all.length?String(offset+size):null};
 }};
 const general=await openingMemoryContext(scoped,'How was my week?',{contextTime:'2026-09-20T00:00:00Z'});
 assert.deepEqual(general.leads.map(lead=>lead.id),ordinary.map(item=>item.id));
});

const standingCard=(id:string,extra:Record<string,unknown>={})=>card(id,{
 contextPriority:'standing',admission:{layer:'memory',scope:'Generated scope',attribution:'user'},
 evidenceIds:['proof-'+id],...extra,
});

test('small standing vaults inline every complete card without an index or a tool read',async()=>{
 const cards=Array.from({length:FULL_STANDING_INLINE_MAX_CARDS},(_,i)=>standingCard('small-'+i));
 const result=await openingMemoryContext(reader(cards),'Generated',{});
 assert.equal(result.standingIndex,undefined);
 assert.deepEqual(result.leads.map(item=>item.statement),cards.map(item=>item.statement));
 assert.equal(result.evidenceDependencies.ids.length,cards.length*2);
});

test('structural priority crosses pages and an oversized card cannot crowd out smaller full leads',async()=>{
 const cards=Array.from({length:101},(_,i)=>standingCard('generated-'+i,{version:2,createdAt:'2026-09-19T00:00:00Z'}));
 const edited=standingCard('edited',{correction:{memoryId:'older'},createdAt:'2026-09-16T00:00:00Z'});
 const consolidated=standingCard('consolidated',{tier:'consolidated'});
 const oversized=standingCard('oversized',{statement:'Large claim. '.repeat(2000),validFrom:'2026-09-12T00:00:00Z',validUntil:'2026-12-20T00:00:00Z',
  admission:{layer:'memory',scope:'Only the generated narrator',attribution:'third_party'},createdAt:'2026-09-20T00:00:00Z'});
 const result=await openingMemoryContext({memories:async args=>args.contextPriority?
  args.cursor?{items:[cards[100],edited,consolidated]}:{items:[oversized,...cards.slice(0,100)],nextCursor:'next'}:{items:[]}},'Generated',{});
 assert.equal(result.leads.length,FULL_STANDING_INLINE_MAX_CARDS);
 assert.deepEqual(result.leads.slice(0,3).map(lead=>lead.id),['consolidated','edited',cards[0].id]);
 const index=result.standingIndex!;
 assert.deepEqual([index.total,index.inlineCount,index.entries.length,index.omittedCount],[104,20,84,0]);
 assert.deepEqual(index.entries[0],{id:oversized.id,title:oversized.title,scope:'Only the generated narrator',attribution:'third_party',tier:'episode',createdAt:'2026-09-20T00:00:00Z',validFrom:'2026-09-12T00:00:00Z',validUntil:'2026-12-20T00:00:00Z'});
 assert.equal(JSON.stringify(index).includes('Large claim'),false);
 assert.equal(result.evidenceDependencies.complete,true);
 assert.equal(result.evidenceDependencies.ids.length,208);
});

test('the entry count caps a compact index even when the token allowance has room',async()=>{
 const cards=Array.from({length:300},(_,i)=>standingCard(String(i),{
  title:'t',admission:{layer:'memory',scope:'s',attribution:'user'},
 }));
 const {standingIndex:index}=await openingMemoryContext(reader(cards),'Generated',{});
 assert.ok(index);
 assert.equal(index.entries.length,STANDING_INDEX_MAX_ENTRIES);
 assert.ok(estimateSerializedTokens(index).tokens<STANDING_INDEX_MAX_TOKENS);
 assert.equal(index.inlineCount,FULL_STANDING_INLINE_MAX_CARDS);
 assert.equal(index.omittedCount,30);
 assert.equal(index.total,cards.length);
});

test('large vaults count every omitted card and retain lineage only for disclosed cards',async()=>{
 const cards=Array.from({length:350},(_,i)=>standingCard('standing-'+i,{title:'Generated title '+i}));
 const result=await openingMemoryContext(reader(cards),'Generated',{});
 const index=result.standingIndex!;
 assert.equal(index.total,cards.length);
 assert.equal(index.inlineCount,FULL_STANDING_INLINE_MAX_CARDS);
 assert.ok(index.entries.length>0&&index.entries.length<=STANDING_INDEX_MAX_ENTRIES);
 assert.ok(estimateSerializedTokens(index).tokens<=STANDING_INDEX_MAX_TOKENS);
 assert.ok(index.omittedCount>0);
 assert.equal(index.omittedCount,cards.length-index.entries.length-index.inlineCount);
 const disclosed=[...result.leads,...index.entries];
 assert.deepEqual(result.evidenceDependencies.ids,disclosed.flatMap(({id})=>[id,'proof-'+id]));
 assert.equal(result.evidenceDependencies.complete,true);
});

test('missing original lineage fails closed for inline and indexed cards, but a count discloses no card',async()=>{
 for(const evidenceIds of [undefined,[]])for(const missing of ['inline','index']){
  const cards=[standingCard('full',missing==='inline'?{evidenceIds}:{}),standingCard('index',{statement:'x'.repeat(20000),...(missing==='index'?{evidenceIds}:{})})];
  const result=await openingMemoryContext(reader(cards),'Generated',{});
  assert.equal(result.standingIndex?.entries[0]?.id,'index');
  assert.deepEqual(result.evidenceDependencies,{version:1,complete:false,ids:missing==='inline'?['full','index','proof-index']:['full','proof-full','index']});
 }
 const counted=await openingMemoryContext(reader([standingCard('omitted',{title:'x'.repeat(32000),evidenceIds:[]})]),'Generated',{});
 assert.deepEqual(counted.standingIndex,{total:1,inlineCount:0,entries:[],omittedCount:1});
 assert.deepEqual(counted.evidenceDependencies,{version:1,complete:true,ids:[]});
});
