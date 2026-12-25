import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {textSearch,broadenedTextSearch} from '../src/text-search.js';
import {isCjk,isCjkText,cjkContentRuns,broadenCjkTerm,queryTerms,literalTerms,broadenedTerms,rankDocuments,LEXICAL_MAX_TERMS,type LexicalDocument} from '../src/lexical-bm25.js';

const BASE=Date.parse('2026-09-18T00:00:00.000Z');
const at=(seconds:number)=>new Date(BASE+seconds*1000).toISOString();
const index={text:'items.search_text'};

async function fixture(t:any){
  const directory=await mkdtemp(join(tmpdir(),'mote-lexical-bm25-')),store=await openTestStore(join(directory,'vault'));
  t.after(async()=>{await store.close();await rm(directory,{recursive:true,force:true});});
  return store;
}
function note(store:Store,seconds:number,ocrText:string,extra:Record<string,unknown>={}){
  const id=randomUUID();
  return store.ingest({id,deviceId:'generated-device',deviceName:'Generated device',platform:'import',source:'note',capturedAt:at(seconds),durationMs:0,ocrText,...extra}).then(()=>id);
}

test('CJK detection covers BMP ideographs and kana and rejects separators',()=>{
  assert.equal(isCjk('退'.charCodeAt(0)),true);
  assert.equal(isCjk('あ'.charCodeAt(0)),true);
  assert.equal(isCjk('ア'.charCodeAt(0)),true);
  assert.equal(isCjk('a'.charCodeAt(0)),false);
  assert.equal(isCjk(' '.charCodeAt(0)),false);
  assert.equal(isCjkText('退票规则'),true);
  assert.equal(isCjkText('退票规则A'),false);
  assert.equal(isCjkText(''),false,'an empty run is not a CJK term');
  assert.equal(isCjkText('𠀀'),false,'surrogate-pair extensions stay separators');
});

test('stopword stripping keeps real short content words and drops function words',()=>{
  assert.deepEqual(cjkContentRuns('价格'),['价格']);
  assert.deepEqual(cjkContentRuns('订单'),['订单']);
  assert.deepEqual(cjkContentRuns('约好'),['约好']);
  assert.deepEqual(cjkContentRuns('请问一下'),[]);
  assert.deepEqual(cjkContentRuns('我想知道退票规则'),['退票规则']);
  assert.deepEqual(cjkContentRuns('昨天的订单价格'),['订单价格']);
  assert.deepEqual(cjkContentRuns('为什么'),[]);
});

test('only long CJK runs broaden; short terms and ASCII terms are never rewritten',()=>{
  assert.deepEqual(broadenCjkTerm('价格'),[]);
  assert.deepEqual(broadenCjkTerm('退票规则'),[],'a four-character term stays literal');
  assert.deepEqual(broadenCjkTerm('qwen3'),[]);
  assert.deepEqual(broadenCjkTerm('iphone15'),[]);
  const grams=broadenCjkTerm('退票规则帖子');
  assert.ok(grams.includes('退票规'));
  assert.ok(grams.includes('退票'));
  assert.ok(grams.indexOf('退票规')<grams.indexOf('退票'),'trigrams precede bigrams');
  assert.equal(new Set(grams).size,grams.length,'grams are deduplicated');
  assert.ok(grams.length<=LEXICAL_MAX_TERMS);
  assert.ok(broadenCjkTerm('字'.repeat(400)).length<=LEXICAL_MAX_TERMS,'a long run stays bounded');
});

test('query term boundaries match the recall predicate exactly',()=>{
  assert.deepEqual(queryTerms('  qwen3   2999  iphone '),['qwen3','2999','iphone']);
  assert.deepEqual(queryTerms(''),[]);
  assert.deepEqual(queryTerms('   '),[]);
  assert.equal(queryTerms(Array.from({length:30},(_,i)=>'term'+i).join(' ')).length,12);
  assert.equal(queryTerms('字'.repeat(2000))[0]!.length,1000);
  assert.deepEqual(literalTerms('Qwen3 价格'),[{text:'qwen3',weight:1,ngram:false},{text:'价格',weight:1,ngram:true}]);
});

test('broadened scoring terms are exactly the broadened recall terms',()=>{
  const query='昨天看过的退票规则帖子';
  const recall=broadenedTextSearch(query,index);
  const scored=broadenedTerms(query);
  const recallTerms=new Set(recall.values.map(value=>value.slice(1,-1).toLowerCase()));
  assert.deepEqual(new Set(scored.map(value=>value.text)),recallTerms);
  assert.ok(scored.length<=LEXICAL_MAX_TERMS);
  assert.equal(new Set(scored.map(value=>value.text)).size,scored.length);
});

test('literal recall keeps hard AND and binds literal substrings, quotes and LIKE metacharacters',()=>{
  const literal=textSearch('qwen3 价格',index);
  assert.equal(literal.sql,'items.search_text ILIKE $1 AND items.search_text ILIKE $2');
  assert.deepEqual(literal.values,['%qwen3%','%价格%']);
  for(const query of ['', '   '])assert.deepEqual(textSearch(query,index),{sql:'TRUE',values:[],terms:[]});
  const quoted=textSearch('say "hi"',index);
  assert.deepEqual(quoted.values,['%say%','%"hi"%']);
  const escaped=textSearch('50%_off',{text:'body'});
  assert.equal(escaped.sql,'body ILIKE $1');
  assert.deepEqual(escaped.values,['%50\\%\\_off%']);
});

test('broadened recall keeps short explicit terms required and ORs only long CJK grams',()=>{
  const broadened=broadenedTextSearch('价格 昨天看过的退票规则帖子',index);
  assert.ok(broadened.sql.startsWith('items.search_text ILIKE $1 AND ('));
  assert.ok(broadened.sql.includes(' OR '));
  assert.equal(broadened.values[0],'%价格%');
  assert.equal(textSearch('价格 昨天看过的退票规则帖子',index).sql.includes(' OR '),false,'the literal plan never broadens');
  assert.deepEqual(broadenedTextSearch('qwen3',index),textSearch('qwen3',index));
});

test('BM25 prefers a selective term over a term that matches every candidate',()=>{
  const documents:LexicalDocument[]=[
    {id:'a',at:at(3),body:'退票规则 退票规则 退票规则',meta:''},
    {id:'b',at:at(2),body:'退票规则 无关内容',meta:''},
    {id:'c',at:at(1),body:'无关内容 无关内容',meta:''},
  ];
  const ranked=rankDocuments(documents,[{text:'退票规则',weight:1,ngram:true}]);
  assert.deepEqual(ranked.map(value=>value.id),['a','b','c']);
  assert.ok(ranked[0]!.score>ranked[1]!.score);
  assert.ok(ranked[1]!.score>ranked[2]!.score,'a non-matching document scores only the recency prior');
});

test('term frequency saturates and document length normalizes',()=>{
  const terms=[{text:'alpha',weight:1,ngram:false}];
  const once=rankDocuments([{id:'a',at:at(1),body:'alpha beta gamma delta',meta:''}],terms)[0]!.score;
  const twice=rankDocuments([{id:'a',at:at(1),body:'alpha alpha beta gamma delta',meta:''}],terms)[0]!.score;
  const many=rankDocuments([{id:'a',at:at(1),body:'alpha '.repeat(40),meta:''}],terms)[0]!.score;
  assert.ok(twice>once);
  assert.ok((many-twice)/38<twice-once,'BM25 saturates: each extra occurrence adds progressively less');
  assert.ok(many<twice*20,'keyword stuffing never scales the score linearly');
  const short=rankDocuments([
    {id:'short',at:at(1),body:'alpha',meta:''},
    {id:'long',at:at(1),body:'alpha '+'filler '.repeat(60),meta:''},
  ],terms);
  assert.equal(short[0]!.id,'short');
});

test('recency only decides when relevance carries no information',()=>{
  const terms=[{text:'alpha',weight:1,ngram:false}];
  const flat=rankDocuments([
    {id:'new',at:at(3),body:'alpha',meta:''},
    {id:'old',at:at(1),body:'alpha',meta:''},
  ],terms);
  assert.deepEqual(flat.map(value=>value.id),['new','old'],'a non-discriminative query stays chronological');
  const selective=rankDocuments([
    {id:'new',at:at(3),body:'alpha',meta:''},
    {id:'other',at:at(2),body:'beta',meta:''},
    {id:'old',at:at(1),body:'alpha alpha alpha alpha',meta:''},
  ],terms);
  assert.equal(selective[0]!.id,'old','a selective term outranks the recency prior');
});

test('IDF is measured over the authorized collection, not the recalled pool',()=>{
  const terms=[{text:'alpha',weight:1,ngram:false}];
  const documents:LexicalDocument[]=[
    ...Array.from({length:4},(_,position)=>({id:'meta'+position,at:at(13-position),body:'unrelated text',meta:'alpha'})),
    {id:'body',at:at(1),body:'alpha '+'filler '.repeat(60),meta:''},
  ];
  const pooled=rankDocuments(documents,terms);
  const collected=rankDocuments(documents,terms,1000);
  assert.ok(pooled[0]!.id.startsWith('meta'),'a pool-local DF flattens relevance and leaves only recency');
  assert.equal(collected[0]!.id,'body','the collection DF restores the body-over-metadata ordering');
});

test('app identity is low-weight metadata and never outranks body content',()=>{
  const terms=[{text:'alpha',weight:1,ngram:false}];
  const ranked=rankDocuments([
    {id:'meta',at:at(9),body:'unrelated generated text',meta:'Alpha Browser'},
    {id:'body',at:at(1),body:'alpha discussed in depth alpha',meta:'Other App'},
  ],terms);
  assert.equal(ranked[0]!.id,'body');
  assert.ok(ranked[0]!.score>ranked[1]!.score);
});

test('ranking is deterministic for tied scores and empty pools',()=>{
  assert.deepEqual(rankDocuments([],[]),[]);
  const documents:LexicalDocument[]=[
    {id:'b',at:at(1),body:'alpha',meta:''},
    {id:'a',at:at(1),body:'alpha',meta:''},
  ];
  const terms=[{text:'alpha',weight:1,ngram:false}];
  assert.deepEqual(rankDocuments(documents,terms).map(value=>value.id),['b','a'],'tied scores fall back to descending id, matching the SQL order');
  assert.deepEqual(rankDocuments(documents,terms),rankDocuments([...documents].reverse(),terms));
});

test('a natural Chinese sentence recalls the record it describes instead of zero hits',async t=>{
  const store=await fixture(t);
  const target=await note(store,10,'退票规则说明：开车前均可办理退票，手续费按票价计算。');
  await note(store,20,'今天天气不错，适合出门散步。');
  await note(store,30,'订单价格已经确认，等待发货。');
  const literal=textSearch('昨天看过的退票规则帖子',index);
  assert.equal(literal.values.filter(value=>value!=='capture').length,1,'the baseline treats the whole sentence as one phrase');
  const page=await store.searchPage({query:'昨天看过的退票规则帖子',limit:8});
  assert.ok(page.items.length>=1,'the sentence must not degenerate into an impossible phrase');
  assert.equal(page.items[0]!.id,target);
  assert.equal(page.totalCount,1);
  assert.equal(page.retrieval.degraded,false);
});

test('two-character Chinese content words recall without a trigram index entry',async t=>{
  const store=await fixture(t);
  const dense=await note(store,10,'价格比较：价格区间与价格波动都需要记录。');
  const sparse=await note(store,20,'这次价格略有变化。');
  await note(store,30,'完全无关的生成内容。');
  const page=await store.searchPage({query:'价格',limit:8});
  assert.deepEqual(page.items.map(item=>item.id),[dense,sparse]);
  assert.equal(page.totalCount,2);
  for(const word of ['订单','约好']){
    const id=await note(store,40,`这里讨论${word}的细节。`);
    assert.equal((await store.searchPage({query:word,limit:8})).items[0]!.id,id,`${word} must stay recallable`);
  }
});

test('ASCII and number tokens stay lowercase and literal',async t=>{
  const store=await fixture(t);
  const target=await note(store,10,'Qwen3 评测：2999 元的 iPhone 15 值得考虑。');
  await note(store,20,'iPhone 16 的发布消息。');
  const page=await store.searchPage({query:'qwen3 2999',limit:8});
  assert.deepEqual(page.items.map(item=>item.id),[target]);
  assert.equal((await store.searchPage({query:'QWEN3',limit:8})).items[0]!.id,target);
});

test('an exact literal query keeps hard AND semantics and never broadens',async t=>{
  const store=await fixture(t);
  const both=await note(store,10,'退票规则与价格说明。');
  await note(store,20,'只有退票规则，没有别的。');
  await note(store,30,'只有价格，没有别的。');
  const page=await store.searchPage({query:'退票规则 价格',limit:8});
  assert.deepEqual(page.items.map(item=>item.id),[both]);
  assert.equal(page.totalCount,1);
  assert.equal((await store.searchPage({query:'退票规则 不存在词',limit:8})).items.length,0,'a literal AND miss stays empty');
});

test('a literal hit set is never widened by the broadened fallback',async t=>{
  const store=await fixture(t);
  const exact=await note(store,10,'退票规则帖子内容。');
  await note(store,20,'规则讨论区。');
  await note(store,30,'帖子集合。');
  const page=await store.searchPage({query:'退票规则帖子',limit:8});
  assert.deepEqual(page.items.map(item=>item.id),[exact]);
  assert.equal(page.totalCount,1);
});

test('app-name metadata cannot flood Top-K ahead of a body-content match',async t=>{
  const store=await fixture(t);
  const body=await note(store,1,'退票规则的完整讨论与比较。',{appId:'generated.other',appName:'Generated Other'});
  const noise:string[]=[];
  for(let index=0;index<60;index++)noise.push(await note(store,100+index,'完全无关的生成内容。',{appId:'generated.refund',appName:'退票规则助手'}));
  for(let index=0;index<60;index++)await note(store,300+index,'另一段无关生成内容。',{appId:'generated.unrelated',appName:'Generated Unrelated'});
  const page=await store.searchPage({query:'退票规则',limit:8});
  assert.equal(page.items[0]!.id,body,'a newer app-name-only match must not outrank body content');
  assert.ok(page.items.length<=8);
  assert.equal(page.totalCount,61,'app identity still recalls its records, but at metadata weight');
  assert.ok(!page.items.slice(1).some(item=>item.id===body));
  assert.ok(noise.includes(page.items[1]!.id));
});

test('an explicit appId filter still narrows recall and total',async t=>{
  const store=await fixture(t);
  const wanted=await note(store,10,'价格说明。',{appId:'generated.want',appName:'Generated Want'});
  await note(store,20,'价格说明。',{appId:'generated.other',appName:'Generated Other'});
  const page=await store.searchPage({query:'价格',appId:'generated.want',limit:8});
  assert.deepEqual(page.items.map(item=>item.id),[wanted]);
  assert.equal(page.totalCount,1);
  const device=await store.searchPage({query:'价格',deviceId:'absent-device',limit:8});
  assert.equal(device.items.length,0);
  assert.equal(device.totalCount,0);
});

test('relevance ordering survives pagination with a stable total and no duplicates',async t=>{
  const store=await fixture(t);
  const ids:string[]=[];
  for(let index=0;index<12;index++)ids.push(await note(store,index,`alpha ${'alpha '.repeat(index%4)}discussion ${index}`));
  const first=await store.searchPage({query:'alpha',limit:5});
  assert.equal(first.items.length,5);
  assert.equal(first.totalCount,12);
  assert.ok(first.nextCursor);
  const second=await store.searchPage({query:'alpha',limit:5,cursor:first.nextCursor!});
  assert.equal(second.items.length,5);
  assert.equal(second.totalCount,12);
  const third=await store.searchPage({query:'alpha',limit:5,cursor:second.nextCursor!});
  assert.equal(third.items.length,2);
  assert.equal(third.nextCursor,null);
  const seen=[...first.items,...second.items,...third.items].map(item=>item.id);
  assert.equal(new Set(seen).size,12,'paging never repeats or drops a record');
  assert.deepEqual([...seen].sort(),[...ids].sort());
  const whole=await store.searchPage({query:'alpha',limit:50});
  assert.deepEqual(whole.items.map(item=>item.id),seen,'page size does not change the relevance order');
  await assert.rejects(async ()=>await store.searchPage({query:'alpha',cursor:'not-a-cursor'}),{statusCode:400,message:'Invalid capture cursor'});
});

test('a cursor whose record left the result set yields an empty page, not a restart',async t=>{
  const store=await fixture(t);
  const first=await note(store,10,'alpha one');
  await note(store,20,'alpha two');
  const page=await store.searchPage({query:'alpha',limit:1});
  assert.equal(page.items[0]!.id,(await store.searchPage({query:'alpha',limit:2})).items[0]!.id);
  const stale=Buffer.from(JSON.stringify({t:at(0),id:first})).toString('base64url');
  const resumed=await store.searchPage({query:'alpha',limit:5,cursor:stale});
  assert.ok(resumed.items.length<=2);
  assert.ok(!resumed.items.some(item=>item.id===first),'the cursor record is never delivered twice');
});

test('the candidate pool stays bounded while the total still reports every match',async t=>{
  const store=await fixture(t);
  const total=4200;
  for(let offset=0;offset<total;offset+=600){
    await store.ingestBatch(Array.from({length:Math.min(600,total-offset)},(_,position)=>({
      id:randomUUID(),deviceId:'generated-device',deviceName:'Generated device',platform:'import',source:'note' as const,
      capturedAt:at(offset+position),durationMs:0,ocrText:`POOL_ANCHOR generated record ${offset+position}`,
    })));
  }
  const page=await store.searchPage({query:'POOL_ANCHOR',limit:20});
  assert.equal(page.items.length,20);
  assert.equal(page.totalCount,total,'the bounded pool never shrinks the reported match count');
  assert.ok(page.nextCursor);
  const next=await store.searchPage({query:'POOL_ANCHOR',limit:20,cursor:page.nextCursor!});
  assert.equal(next.items.length,20);
  assert.ok(!next.items.some(item=>page.items.some(previous=>previous.id===item.id)));
});

test('a completed screenshot OCR stays discoverable and expands to its exact original',async t=>{
  const store=await fixture(t);
  const image=(await sharp({create:{width:8,height:8,channels:3,background:'#806b96'}}).png().toBuffer()).toString('base64');
  const id=randomUUID();
  await store.ingest({id,deviceId:'generated-screen',deviceName:'Generated screen',platform:'android',capturedAt:at(10),durationMs:0,appId:'generated.app',appName:'Generated App',windowTitle:'Generated window',source:'screen',imageMime:'image/png',imageBase64:image,ocrText:'',ocr:{status:'pending'},privacy:{collection:'content',mode:'none'}});
  assert.equal((await store.searchPage({query:'退票手续费',limit:8})).items.length,0,'pending OCR is not yet searchable text');
  await store.savePerception(id,'ocr',{id:randomUUID(),text:'退票手续费按票价百分之五收取。',fingerprint:'a'.repeat(64)});
  const fingerprint=async ()=>await store.db.get('SELECT fingerprint,original_fingerprint FROM items WHERE id=$1', [id]) as {fingerprint:string;original_fingerprint:string};
  const before=await fingerprint();
  const page=await store.searchPage({query:'退票手续费',limit:8});
  assert.deepEqual(page.items.map(item=>item.id),[id]);
  assert.equal(page.totalCount,1);
  const completed=await store.searchPage({query:'退票手续费',ocrStatus:'completed',limit:8});
  assert.deepEqual(completed.items.map(item=>item.id),[id]);
  assert.equal((await store.searchPage({query:'退票手续费',ocrStatus:'pending',limit:8})).items.length,0);
  const [record]=await store.evidence([id]);
  assert.equal(record!.id,id,'the discovered id expands to the same original');
  assert.ok(record!.ocrText.includes('退票手续费'));
  assert.deepEqual(await fingerprint(),before,'discovery and expansion are read-only for evidence fingerprints');
  assert.ok((await store.imageReference(id))?.blobHash,'the screenshot asset reference survives retrieval');
});

test('the cached relevance corpus size follows inserts and deletes instead of going stale',async t=>{
  const store=await fixture(t);
  const body=await note(store,1,'退票规则的完整讨论与比较。',{appId:'generated.other',appName:'Generated Other'});
  const noise:string[]=[];
  for(let index=0;index<40;index++)noise.push(await note(store,100+index,'完全无关的生成内容。',{appId:'generated.refund',appName:'退票规则助手'}));
  for(let index=0;index<60;index++)await note(store,200+index,'第三种无关生成内容。',{appId:'generated.neutral',appName:'Generated Neutral'});
  const relevance=async ()=>await store.searchPage({query:'退票规则',limit:8});
  assert.equal((await relevance()).items[0]!.id,body);
  const cached=await relevance();
  assert.deepEqual(cached.items.map(item=>item.id),(await relevance()).items.map(item=>item.id),'an unchanged collection reuses its corpus size');
  for(let index=0;index<120;index++)await note(store,300+index,'另一段无关生成内容。',{appId:'generated.unrelated',appName:'Generated Unrelated'});
  assert.equal((await relevance()).items[0]!.id,body,'growing the collection must not leave a stale IDF denominator');
  assert.equal((await relevance()).totalCount,41);
  for(const id of noise)await store.delete(id);
  const shrunk=await relevance();
  assert.deepEqual(shrunk.items.map(item=>item.id),[body],'deleting the app-name matches removes them from recall and ranking');
  assert.equal(shrunk.totalCount,1);
});

test('an empty or blank query browses instead of scoring',async t=>{
  const store=await fixture(t);
  await note(store,10,'内容一');
  await note(store,20,'内容二');
  assert.equal((await store.searchPage({limit:8})).items.length,2);
  assert.equal((await store.searchPage({query:'   ',limit:8})).items.length,2);
  assert.equal((await store.searchPage({query:'不存在的词',limit:8})).items.length,0);
  assert.equal((await store.searchPage({query:'不存在的词',limit:8})).totalCount,0);
});

test('reopen rebuilds the missing GIN index once without reviving deleted Coding text or altering OCR',async t=>{
  const store=await fixture(t),id=randomUUID(),orphan=randomUUID(),term='LegacyCentralOCR';
  const image=await sharp({create:{width:8,height:8,channels:3,background:'#709591'}}).png().toBuffer();
  await store.ingest({id,deviceId:'screen',deviceName:'Screen',platform:'android',capturedAt:at(10),durationMs:0,source:'screen',imageMime:'image/png',imageBase64:image.toString('base64'),ocrText:''});
  await store.savePerception(id,'ocr',{id:randomUUID(),text:term,fingerprint:'e'.repeat(64)});
  // PostgreSQL maintains postings with the base row. Delete a real indexed
  // original, then remove the physical index to exercise startup repair.
  await note(store,11,'LegacyCodingOrphan',{id:orphan,source:'message',appId:'coding-agent',appName:'Coding Agent'});
  assert.deepEqual((await store.search({query:'LegacyCodingOrphan'})).map(row=>row.id),[orphan]);
  await store.delete(orphan);
  await store.db.exec('DROP INDEX items_search');
  const indexIdentity=async(db:Store['db'])=>db.get(`SELECT indexrelid::text id,indisvalid,pg_get_indexdef(indexrelid) definition
    FROM pg_index WHERE indexrelid=to_regclass('items_search')`);
  assert.equal(await indexIdentity(store.db),undefined);
  const reopened=await openTestStore(store.directory);
  try{
    const installed=await indexIdentity(reopened.db);
    assert.equal(installed?.indisvalid,true);
    assert.match(String(installed?.definition),/USING gin .*search_text gin_trgm_ops/);
    assert.deepEqual((await reopened.search({query:term})).map(row=>row.id),[id]);
    assert.deepEqual(await reopened.search({query:'LegacyCodingOrphan'}),[]);
    assert.deepEqual(await reopened.evidence([orphan]),[]);
    const again=await openTestStore(store.directory);
    try{assert.deepEqual(await indexIdentity(again.db),installed);}finally{await again.close();}
  }finally{await reopened.close();}
});

test('short Chinese misses issue one recall and long phrases broaden once without counting unused totals',async t=>{
  const store=await fixture(t);
  await note(store,0,'星空观察');
  const queries=t.mock.method(store.db,'query');
  for(const [query,expected,match] of [['海',1,false],['海浪',1,false],['蓝鲸游过海面',2,false],['星',1,true],['星空',1,true],['星空观察',1,true]] as const){
    queries.mock.resetCalls();
    const result=await store.searchPage({query,includeTotal:false});
    const statements=queries.mock.calls.map(c=>String(c.arguments[0]));
    const recall=statements.filter(sql=>sql.includes('ILIKE'));
    const counts=statements.filter(sql=>sql.includes('count(*) n FROM items'));
    t.diagnostic(query+' recalls='+recall.length+' corpus='+counts.length);
    assert.equal(recall.length,expected);
    assert.ok(counts.length<=1);
    assert.ok(recall.every(sql=>!sql.includes('count(*) OVER()')));
    assert.equal(result.items.length,Number(match));
    assert.equal(result.totalCount,undefined);
  }
  assert.equal((await store.searchPage({query:'星空'})).totalCount,1);
});

test('recall and browse each read their scoped counts with candidates and recheck visibility at delivery',async t=>{
  const store=await fixture(t);
  const first=await note(store,1,'星图'),second=await note(store,2,'星图');
  await note(store,3,'outside',{deviceId:'other-device'});
  const spy=t.mock.method(store.db,'query');
  for(const query of ['星图','']){
    spy.mock.resetCalls();
    const page=await store.searchPage({query,deviceId:'generated-device',limit:1});
    assert.equal(page.totalCount,2);
    assert.equal(page.items[0].id,second);
    assert.equal(spy.mock.callCount(),2);
    assert.ok(page.nextCursor);
    const next=await store.searchPage({query,deviceId:'generated-device',cursor:page.nextCursor!,limit:1});
    assert.equal(next.totalCount,2);
    assert.equal(next.items[0].id,first);
  }
  spy.mock.restore();
  const original=store.db.all.bind(store.db);
  t.mock.method(store.db,'all',async(sql:string,...rest:any[])=>{
    const rows=await original(sql,...rest);
    if(sql.includes('ILIKE'))await store.db.run('UPDATE items SET privacy_excluded=true WHERE id=$1',[second]);
    return rows;
  });
  assert.deepEqual((await store.searchPage({query:'星图'})).items.map(i=>i.id),[first]);
});
