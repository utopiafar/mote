import {visibleArea,renderedText} from './visible.js';

function article(){
  // Require an identifiable editorial container. Application screens and
  // checkout/editor flows have no general text extraction fallback.
  if(document.querySelector('input[type=password],input[autocomplete^="cc-"],[role=application],main form,article form,main [contenteditable=true],article [role=textbox],article textarea,article input,article [contenteditable]'))
    return [];
  const candidates=[...document.querySelectorAll('article,main[itemtype$="Article"],[itemprop="articleBody"]')]
    .filter(node=>!node.parentElement?.closest('article')&&node.querySelector('p'));
  if(candidates.length!==1)return [];
  const node=candidates[0];
  const heading=node.querySelector('h1')??document.querySelector('main h1');
  if(!heading&&!node.matches('[itemprop="articleBody"],[itemtype$="Article"]'))return [];
  return [{node,id:'article',heading}];
}
function answerId(row,question){
  // Links in the answer text can cite a completely different answer. Use
  // only the row's own identity or structured permalink, keeping all digits.
  const exact=new Set();
  const own=row.getAttribute('data-answer-id');
  if(own)exact.add(own);
  for(const link of row.querySelectorAll('meta[itemprop="url"],link[itemprop="url"],a[itemprop="url"],a[rel~="bookmark"]')){
    if(link.closest('.AnswerItem')!==row||link.closest('.RichContent-inner,.RichText,.ztext,[itemprop="author"]'))continue;
    try{
      const value=link.getAttribute('content')||link.getAttribute('href');
      if(!value)continue;
      const url=new URL(value,location.href);
      const match=url.pathname.match(/^\/question\/(\d+)\/answer\/(\d+)\/?$/);
      if(url.origin===location.origin&&match?.[1]===question)exact.add(match[2]);
    }catch{/* Not a usable permalink. */}
  }
  // Every precise signal must agree. A large JSON number may already have
  // lost digits, so it can neither identify the row nor contradict a string.
  const raw=row.getAttribute('data-zop');
  if(raw&&raw.length<=4096)try{
    const data=JSON.parse(raw);
    if(data?.type==='answer'&&(typeof data.itemId==='string'||Number.isSafeInteger(data.itemId)))
      exact.add(String(data.itemId));
  }catch{/* Unknown metadata. */}
  const [id]=exact;
  return exact.size===1&&/^[1-9]\d{0,31}$/.test(id)?id:undefined;
}
function answers(){
  const question=location.pathname.match(/^\/question\/(\d+)(?:\/answer\/\d+)?\/?$/);
  if(!question)return [];
  const rows=[];
  for(const row of document.querySelectorAll('.AnswerItem')){
    const node=row.querySelector('.RichContent-inner .RichText,.RichContent-inner .ztext');
    if(node&&node.closest('.AnswerItem')===row)
      rows.push({id:answerId(row,question[1]),node,heading:document.querySelector('h1')});
  }
  return rows;
}

// Each adapter has a document lifetime. Foreground time belongs only to
// the dominant visible answer, never to the entire question or a hidden tab.
export function readingAdapter(kind,emit,layout){
  const visit=Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),elapsed=new Map(),sent=new Map();
  let active,lastTime;
  function suspend(){active=undefined;lastTime=undefined;}
  function sample(now,foreground){
    if(!foreground){suspend();return;}
    const rows=kind==='answers'?answers():article();
    const best=rows.map(row=>({...row,area:visibleArea(row.node)})).sort((a,b)=>b.area-a.area)[0];
    // Do not transfer dwell to a smaller, identifiable neighbour when the
    // dominant answer has no unique identity.
    const ambiguous=!best?.id||rows.some(row=>row.node!==best.node&&row.id===best.id);
    layout(ambiguous);
    if(ambiguous||!best.area){suspend();return;}
    const {id,node,heading}=best;
    if(id===active)elapsed.set(id,(elapsed.get(id)??0)+Math.min(400,now-lastTime));
    lastTime=now;active=id;
    const foregroundMs=Math.min(86_400_000,Math.floor(elapsed.get(id)??0));
    // Long reads advance the same answer's head, with cumulative time.
    // Never send a final background sample on blur or page unload.
    const previous=sent.get(id);
    if(foregroundMs<2000||previous&&(kind!=='answers'||foregroundMs<Math.max(10000,previous*2)))return;
    const text=renderedText(node,true);
    if(!text.trim())return;
    const title=(heading&&renderedText(heading,true).trim())||document.title.trim();
    if(!title)return;
    sent.set(id,foregroundMs);
    emit({kind:kind==='answers'?'answer':'article',answerId:id,visit,foregroundMs,title,text});
  }
  return {sample,suspend};
}
