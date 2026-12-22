/** Literal lexical retrieval helpers: CJK character n-grams, ASCII/number terms
 * and BM25 relevance over an already-recalled candidate pool. No external
 * segmenter, no intent classification and no model call: every term below is a
 * substring of the query the model itself wrote. */

const K1=1.2,B=0.75;
/** A term that matches every candidate carries almost no information (its IDF
 * approaches zero), so recency decides the order. A selective term has an IDF
 * orders of magnitude larger and always outranks this prior. */
const FRESHNESS_PRIOR=0.05;
/** App identity is metadata, not body content. Matching it still recalls the
 * record, but it must never outrank a record whose text discusses the query. */
const META_WEIGHT=0.3;
export const LEXICAL_MAX_TERMS=24;
export const LEXICAL_SCORE_TEXT_LIMIT=4000;

/** BMP CJK ideographs and kana. Surrogate-pair extensions are treated as
 * separators, which keeps the per-character scan allocation-free. */
export function isCjk(code:number){
  return (code>=0x3400&&code<=0x4dbf)||(code>=0x4e00&&code<=0x9fff)||(code>=0xf900&&code<=0xfaff)||(code>=0x3040&&code<=0x30ff);
}
export function isCjkText(text:string){
  for(let index=0;index<text.length;index++)if(!isCjk(text.charCodeAt(index)))return false;
  return text.length>0;
}

/** Function words, interrogatives, politeness fillers and relative time words.
 * They are only stripped when a long natural-language phrase is broadened;
 * an exact literal query is never rewritten. This is linguistic data, not a UI
 * message, so it stays one delimited token list rather than authored literals. */
const STOPWORDS=('为什么,什么,怎么样,怎么,怎样,如何,哪些,哪个,哪里,多少,是否,能否,可否,请问,麻烦,帮我,一下,一些,有点,看看,知道,记得,好像,大概,也许,应该,可以,需要,觉得,'
 +'我们,你们,他们,她们,它们,咱们,自己,人家,大家,'
 +'最近,昨天,今天,明天,前天,后天,上周,本周,下周,上个月,这个月,下个月,之前,之后,时候,当时,现在,刚才,去年,今年,明年,'
 +'我,你,他,她,它,的,了,着,过,吗,呢,吧,啊,呀,嘛,哦,啦,呗,么,是,在,有,和,与,或,及,就,都,也,还,又,很,太,被,把,给,对,从,向,到,为,以,之,其,此,该,而,且,但,却,让,使,请,想,要,谁,几')
 .split(',').sort((a,b)=>b.length-a.length);

/** Split one CJK run into content fragments by removing stopword fragments. */
export function cjkContentRuns(run:string):string[]{
  let rest=run;
  for(const stop of STOPWORDS){
    if(stop.length>rest.length)continue;
    rest=rest.split(stop).join('\u0000');
  }
  return rest.split('\u0000').filter(Boolean);
}

export type LexicalTerm={text:string;weight:number;ngram:boolean};

function term(text:string,weight:number):LexicalTerm{
  return {text:text.toLowerCase(),weight,ngram:(text.length===2||text.length===3)&&isCjkText(text)};
}

/** Character bigrams and trigrams of one content run. Trigrams are more
 * discriminative than bigrams, so they carry the full weight. */
function gramWeight(gram:string){return gram.length>=3?1:gram.length===2?0.6:0.3;}

/** Scoring terms for the exact literal plan: one term per whitespace-separated
 * query term, matching the recall predicate one-to-one. */
export function literalTerms(query:string):LexicalTerm[]{
  return queryTerms(query).map(value=>term(value,1));
}

export function queryTerms(query:string):string[]{
  return query.trim().slice(0,1000).split(/\s+/u).filter(Boolean).slice(0,12);
}

/** Broadened plan for a natural-language phrase that has no literal match.
 * It uses exactly the terms the broadened recall predicate uses, so a recalled
 * candidate is always scored on the terms that recalled it. */
export function broadenedTerms(query:string):LexicalTerm[]{
  const terms:LexicalTerm[]=[];
  for(const value of queryTerms(query)){
    const grams=broadenCjkTerm(value);
    if(!grams.length){terms.push(term(value,1));continue;}
    for(const gram of grams)terms.push(term(gram,gramWeight(gram)));
  }
  const seen=new Set<string>(),unique:LexicalTerm[]=[];
  for(const value of terms){
    if(seen.has(value.text))continue;
    seen.add(value.text);unique.push(value);
    if(unique.length>=LEXICAL_MAX_TERMS)break;
  }
  return unique;
}

/** The character n-grams of one long CJK query term, most selective first.
 * Short terms and non-CJK terms are never rewritten. */
export function broadenCjkTerm(value:string):string[]{
  if(!isCjkText(value)||[...value].length<5)return [];
  const grams:string[]=[];
  for(const run of cjkContentRuns(value)){
    if(run.length===1){grams.push(run);continue;}
    for(let index=0;index+3<=run.length;index++)grams.push(run.slice(index,index+3));
    for(let index=0;index+2<=run.length;index++)grams.push(run.slice(index,index+2));
  }
  return [...new Set(grams)].slice(0,LEXICAL_MAX_TERMS);
}

export type LexicalDocument={id:string;at:string;body:string;meta:string};
export type RankedDocument={id:string;at:string;score:number};

function occurrences(text:string,needle:string){
  if(!needle)return 0;
  let count=0,offset=text.indexOf(needle);
  while(offset>=0){count++;offset=text.indexOf(needle,offset+needle.length);}
  return count;
}

/** One pass per document: CJK n-gram frequencies come from a single character
 * scan, remaining literal terms from native substring search. */
function frequencies(lower:string,terms:readonly LexicalTerm[]){
  const tf=new Array<number>(terms.length).fill(0);
  const grams=new Map<string,number[]>();
  terms.forEach((value,index)=>{if(value.ngram){const list=grams.get(value.text);if(list)list.push(index);else grams.set(value.text,[index]);}});
  let cjk=0;
  for(let index=0;index<lower.length;index++){
    if(!isCjk(lower.charCodeAt(index)))continue;
    cjk++;
    if(!grams.size)continue;
    const bigram=grams.get(lower.slice(index,index+2));
    if(bigram)for(const position of bigram)tf[position]++;
    const trigram=grams.get(lower.slice(index,index+3));
    if(trigram)for(const position of trigram)tf[position]++;
  }
  terms.forEach((value,index)=>{if(!value.ngram)tf[index]=occurrences(lower,value.text);});
  return {tf,length:cjk+(lower.match(/[a-z0-9]+/g)?.length??0)};
}

/** BM25 (k1=1.2, b=0.75) over the recalled pool, with app identity kept as
 * low-weight metadata and recency only as a prior/tie-break. `corpusSize` is the
 * authorized collection the pool was recalled from: IDF must be measured over
 * that collection, because every pooled document matches by construction and a
 * pool-local DF would flatten every single-term query to zero information. */
export function rankDocuments(documents:readonly LexicalDocument[],terms:readonly LexicalTerm[],corpusSize=documents.length):RankedDocument[]{
  if(!documents.length)return [];
  const analyzed=documents.map(document=>{
    const body=frequencies(document.body.toLowerCase(),terms);
    const meta=document.meta.toLowerCase();
    return {document,tf:body.tf,length:body.length,meta:terms.map(value=>meta.includes(value.text))};
  });
  const count=analyzed.length;
  const average=analyzed.reduce((total,value)=>total+value.length,0)/count||1;
  const df=terms.map((_,index)=>analyzed.reduce((total,value)=>total+(value.tf[index]>0||value.meta[index]?1:0),0));
  const collection=Math.max(corpusSize,count);
  const idf=df.map(value=>Math.log(1+(collection-value+0.5)/(value+0.5)));
  const newest=Date.parse(documents[0].at),oldest=Date.parse(documents[count-1].at);
  const span=newest-oldest;
  const ranked=analyzed.map((value,index)=>{
    let score=0;
    const norm=K1*(1-B+B*(value.length/average));
    terms.forEach((term,position)=>{
      const tf=value.tf[position];
      if(tf>0)score+=term.weight*idf[position]*((tf*(K1+1))/(tf+norm));
      else if(value.meta[position])score+=META_WEIGHT*term.weight*idf[position];
    });
    const recency=span>0?(Date.parse(value.document.at)-oldest)/span:1;
    return {id:value.document.id,at:value.document.at,score:score+FRESHNESS_PRIOR*recency};
  });
  ranked.sort((a,b)=>b.score-a.score||b.at.localeCompare(a.at)||b.id.localeCompare(a.id));
  return ranked;
}