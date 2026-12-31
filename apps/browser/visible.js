// Read transcript and article text only from rendered text nodes. A control
// may prove a UI state, but neither its label nor its value is evidence.
const privateNodes='input,select,option,textarea,script,style,template,noscript,svg,canvas,iframe,audio,video,'+
  '[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="searchbox"],'+
  '[hidden],[inert],[aria-hidden="true"],[popover]:not(:popover-open),dialog:not([open]),'+
  'details:not([open]) > :not(summary:first-of-type)';

function shown(element,control=false){
  if(element.matches(privateNodes)||element.isContentEditable||
    !control&&element.matches('form,button,[role="button"]'))return false;
  const style=getComputedStyle(element);
  if(style.display==='none'||style.visibility!=='visible'||Number(style.opacity)===0||style.contentVisibility==='hidden'||
     style.clipPath!=='none'||style.clip!=='auto'||style.filter.includes('opacity(0)'))return false;
  if(style.overflow==='hidden'&&(!element.clientWidth||!element.clientHeight))return false;
  if(style.position==='fixed'||style.position==='absolute'){
    const rect=element.getBoundingClientRect();
    if(rect.width<=1||rect.height<=1||rect.right<=0||rect.left>=innerWidth||rect.bottom<=0||rect.top>=innerHeight)return false;
  }
  return true;
}

// Intersect the actual scrollports, excluding borders and scrollbars. The
// axes can clip independently. A containing box can itself be scrolled.
function bounds(parent,viewport=true,stop){
  let left=viewport?0:-Infinity,top=left,right=viewport?innerWidth:Infinity,bottom=viewport?innerHeight:Infinity;
  for(let node=parent;node&&node!==stop;node=node.parentElement){
    const css=getComputedStyle(node);
    if(css.display==='inline'||css.overflowX==='visible'&&css.overflowY==='visible')continue;
    const box=node.getBoundingClientRect();
    const xScale=box.width/(node.offsetWidth||box.width||1),yScale=box.height/(node.offsetHeight||box.height||1);
    if(css.overflowX!=='visible'){
      const x=box.left+node.clientLeft*xScale;
      left=Math.max(left,x);right=Math.min(right,x+node.clientWidth*xScale);
    }
    if(css.overflowY!=='visible'){
      const y=box.top+node.clientTop*yScale;
      top=Math.max(top,y);bottom=Math.min(bottom,y+node.clientHeight*yScale);
    }
  }
  return {left,right,top,bottom};
}

export function visibleArea(element,control=false){
  if(!element||!element.isConnected||document.hidden)return 0;
  const rect=element.getBoundingClientRect();
  if(rect.right<=0||rect.left>=innerWidth||rect.bottom<=0||rect.top>=innerHeight)return 0;
  for(let node=element;node;node=node.parentElement)if(!shown(node,control))return 0;
  const clip=bounds(element.parentElement);
  const left=Math.max(rect.left,clip.left),top=Math.max(rect.top,clip.top);
  const right=Math.min(rect.right,clip.right),bottom=Math.min(rect.bottom,clip.bottom);
  if(left>=right||top>=bottom)return 0;
  const onTop=document.elementFromPoint((left+right)/2,(top+bottom)/2);
  return onTop&&element.contains(onTop)?(right-left)*(bottom-top):0;
}

const inside=(r,clip)=>r.left>=clip.left&&r.right<=clip.right&&r.top>=clip.top&&r.bottom<=clip.bottom;
const intersects=(r,clip)=>r.left<clip.right&&r.right>clip.left&&r.top>=clip.top&&r.bottom<=clip.bottom;
const ink=r=>r.width>0&&r.height>0;

// Only a code block in a real horizontal scrollport can contribute columns
// outside the current clip. Check the reachable range without moving the
// page. An inner clip or a cropped scrollport cannot be bypassed this way.
function scrollableCode(parent,root,rects,clip){
  const code=parent.closest('pre,code');
  if(!code||!root.contains(code)||rects.some(r=>r.top<clip.top||r.bottom>clip.bottom))return false;
  for(let box=parent;box&&box!==root.parentElement;box=box.parentElement){
    const css=getComputedStyle(box);
    if(css.position==='absolute'||css.position==='fixed'||css.transform!=='none')return false;
    if(css.display==='inline'||css.overflowX==='visible')continue;
    if(!['auto','scroll'].includes(css.overflowX)||css.writingMode!=='horizontal-tb'||
       !box.clientWidth||!box.clientHeight||box.scrollWidth<=box.clientWidth)return false;
    const port=box.getBoundingClientRect(),outer=bounds(box.parentElement);
    const left=port.left+box.clientLeft,right=left+box.clientWidth;
    // Scroll metrics are rounded to CSS pixels while ranges are fractional.
    if(Math.abs(port.width-box.offsetWidth)>1||left<outer.left-1||right>outer.right+1)return false;
    const start=(css.direction==='rtl'?right-box.scrollWidth:left)-box.scrollLeft;
    return rects.every(r=>r.left>=start-1&&r.right<=start+box.scrollWidth+1);
  }
  return false;
}

// Split mixed ranges by DOM offsets so text direction and varying line
// heights work alike. Read only fully exposed pieces. Bound
// layout work even for a very long, horizontally scrolled or bidi paragraph.
function excerptText(node,limit){
  const clip=bounds(node.parentElement),range=document.createRange();
  let result='',endOfLast=0,budget=256;
  function collect(start,end){
    if(start>=end||result.length>=limit||--budget<0)return;
    range.setStart(node,start);range.setEnd(node,end);
    const rects=Array.from(range.getClientRects()).filter(ink);
    if(!rects.some(r=>intersects(r,clip)))return;
    if(rects.every(r=>inside(r,clip))){
      if(result&&start!==endOfLast)result+='\n';
      const length=Math.min(end-start,limit-result.length);
      result+=node.substringData(start,length);
      if(start+length<end&&/[\uD800-\uDBFF]$/.test(result)&&/[\uDC00-\uDFFF]/.test(node.substringData(start+length,1)))
        result=result.slice(0,-1);
      endOfLast=end;
    }else if(end-start>1){
      const mid=Math.floor((start+end)/2);
      collect(start,mid);collect(mid,end);
    }
  }
  collect(0,node.length);
  return result;
}

export function renderedText(root,excerpt=false){
  if(!visibleArea(root))return '';
  const chunks=[];
  let length=0,betweenBlocks=false,incomplete=false;
  const line=()=>{betweenBlocks=chunks.length>0&&!chunks.at(-1).endsWith('\n');};
  const append=value=>{
    if(betweenBlocks&&!value.startsWith('\n'))chunks.push('\n');
    betweenBlocks=false;
    chunks.push(value);
  };
  function visit(node){
    if(incomplete||excerpt&&length>=1600)return;
    if(node.nodeType===Node.TEXT_NODE){
      // Closed details can still expose light-DOM range boxes. Only the
      // first summary is rendered. Direct text belongs to the folded body.
      if(node.parentElement.matches('details:not([open])'))return;
      const style=getComputedStyle(node.parentElement);
      if(style.fontSize==='0px'||style.color==='rgba(0, 0, 0, 0)'||style.webkitTextFillColor==='rgba(0, 0, 0, 0)')return;
      if(excerpt){
        if(!visibleArea(node.parentElement))return;
        const piece=excerptText(node,1600-length);
        if(piece){append(piece);length+=piece.length;}
      }else{
        // A long finalized message may extend beyond the window. Keep its
        // full rendered body, never folded text inside the message itself.
        const range=document.createRange();
        range.selectNodeContents(node);
        const rects=Array.from(range.getClientRects()).filter(ink);
        if(!rects.length)return;
        const clip=bounds(node.parentElement,false,root.parentElement);
        const exposed=rects.some(r=>r.right>0&&r.left<innerWidth)&&rects.every(r=>inside(r,clip));
        if(!exposed&&!scrollableCode(node.parentElement,root,rects,clip)){
          incomplete=true;
          return;
        }
        append(node.data);
      }
      return;
    }
    if(node.nodeType!==Node.ELEMENT_NODE||!shown(node))return;
    if(node.tagName==='BR'){append('\n');return;}
    if(excerpt&&node!==root&&node.matches('nav,aside,footer,menu,[role=navigation],[role=banner],.comments,.actions'))return;
    const block=/^(P|PRE|DIV|LI|H[1-6]|SECTION|BLOCKQUOTE|TR)$/.test(node.tagName);
    if(block)line();
    for(const child of node.childNodes)visit(child);
    if(block)line();
  }
  visit(root);
  if(incomplete)return null;
  const result=chunks.join('');
  if(!excerpt)return result;
  const trimmed=result.trim();
  const split=/[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(trimmed.slice(1599,1601));
  return trimmed.slice(0,split?1599:1600);
}
