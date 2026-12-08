import {formatEvidenceRef} from '@mote/shared';
import {useCallback,useEffect,useId,useLayoutEffect,useMemo,useRef,useState,type CSSProperties,type ReactNode} from 'react';
import { moteText } from '@mote/shared/i18n';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {remarkCjkStrong} from './remark-cjk-strong';
import {dateTime,type Answer} from '../../api';
import {evidenceLocation} from '../reader/evidence-route';
import {cleanCitationExcerpt,formatCitationTitle} from './citation-display';

interface MarkdownNode { type:string; value?:string; url?:string; children?:MarkdownNode[] }
const citationHref = (id:string) => '#mote-evidence/' + encodeURIComponent(id);

/** A compact display excerpt, with formatting and verified reference markers removed. */
export function answerPreview(answer:Answer,limit=100) {
  let value=answer.answer;
  for(const citation of answer.citations)value=value.split('['+citation.id+']').join('');
  value=value.replace(/!\[([^\]]*)\]\([^\n)]*\)/g,'$1')
    .replace(/\[([^\]]+)\]\([^\n)]*\)/g,'$1')
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm,'')
    .replace(/```[^\n]*\n?|\*\*|__|~~|`/g,'')
    .replace(/<[^>]*>/g,'').replace(/\s+/g,' ').trim();
  return value.length>limit?value.slice(0,limit)+'…':value;
}

/** Format only verified citation IDs in prose; preserve code and authored links. */
export function citationLinks(citations:Answer['citations'],numeric=false) {
  const indexes=new Map(citations.map((citation,index)=>[citation.id,index+1]));
  return () => (tree:MarkdownNode) => {
    function visit(parent:MarkdownNode) {
      if (!parent.children || ['code','inlineCode','link','linkReference','definition'].includes(parent.type)) return;
      parent.children=parent.children.flatMap(node=>{
        if (node.type!=='text' || !node.value) { visit(node);return [node]; }
        const result:MarkdownNode[]=[]; let start=0;
        for (const match of node.value.matchAll(/\[([^\]\n]{1,300})\]/g)) {
          const index=indexes.get(match[1]);if(index===undefined)continue;
          if (match.index>start) result.push({type:'text',value:node.value.slice(start,match.index)});
          result.push({type:'link',url:citationHref(match[1]),children:[{type:'text',value:numeric?String(index):moteText("来源 {0}", index)}]});
          start=match.index+match[0].length;
        }
        if (!start) return [node];
        if(start<node.value.length)result.push({type:'text',value:node.value.slice(start)});
        return result;
      });
    }
    visit(tree);
  };
}

type VerifiedCitation=Pick<Answer['citations'][number],'id'|'passage'|'appName'|'capturedAt'|'contentAt'|'excerpt'>;

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function InlineCitationControl({target,onOpen,children}:{target:VerifiedCitation;onOpen:(id:string)=>void;children:ReactNode}) {
  const anchorRef=useRef<HTMLSpanElement>(null);
  const tooltipRef=useRef<HTMLSpanElement>(null);
  const tooltipId=useId();
  const [open,setOpen]=useState(false);
  const [placement,setPlacement]=useState<'top'|'bottom'>('top');
  const [shiftX,setShiftX]=useState(0);
  const show=useCallback(()=>setOpen(true),[]);
  const hide=useCallback(()=>setOpen(false),[]);
  useIsomorphicLayoutEffect(()=>{
    if(!open||typeof window==='undefined'||!anchorRef.current||!tooltipRef.current)return;
    const margin=12;
    const anchor=anchorRef.current.getBoundingClientRect();
    const tip=tooltipRef.current.getBoundingClientRect();
    const width=tip.width||Math.min(296,window.innerWidth-margin*2);
    const height=tip.height||88;
    const center=anchor.left+anchor.width/2;
    let delta=0;
    const leftEdge=center-width/2;
    const rightEdge=center+width/2;
    if(leftEdge<margin)delta=margin-leftEdge;
    else if(rightEdge>window.innerWidth-margin)delta=window.innerWidth-margin-rightEdge;
    setShiftX(Math.round(delta));
    setPlacement(anchor.top<height+18&&window.innerHeight-anchor.bottom>anchor.top?'bottom':'top');
  },[open]);
  const title=formatCitationTitle(target.appName)||moteText("上下文记录");
  const excerpt=cleanCitationExcerpt(target.excerpt,96)||moteText("查看原始记录");
  const stamp=target.contentAt??target.capturedAt;
  return (
    <span ref={anchorRef} className="inline-citation-anchor" onMouseEnter={show} onMouseLeave={hide}>
      <button
        type="button"
        className="inline-citation"
        aria-describedby={open?tooltipId:undefined}
        onFocus={show}
        onBlur={hide}
        onKeyDown={event=>{if(event.key==='Escape')hide();}}
        onClick={()=>{hide();onOpen(evidenceLocation(formatEvidenceRef('capture',target.id),target.passage));}}
        aria-label={moteText("查看证据：{0}", children)}
      >{children}</button>
      {open&&(
        <span
          ref={tooltipRef}
          id={tooltipId}
          className="inline-citation-preview"
          data-placement={placement}
          style={{'--citation-shift-x':`${shiftX}px`} as CSSProperties}
          role="tooltip"
        >
          <span className="inline-citation-preview-head">
            <span className="inline-citation-preview-title">{title}</span>
            {stamp&&<span className="inline-citation-preview-time">{dateTime(stamp)}</span>}
          </span>
          <span className="inline-citation-preview-excerpt">{excerpt}</span>
        </span>
      )}
    </span>
  );
}

export function AnswerMarkdown({answer,onOpen,numericCitations=false,readOnly=false}:{answer:Answer;onOpen:(id:string)=>void;numericCitations?:boolean;readOnly?:boolean}) {
  const targets=JSON.stringify(answer.citations.map(({id,passage,appName,capturedAt,contentAt,excerpt})=>[citationHref(id),{id,passage,appName,capturedAt,contentAt,excerpt}]));
  const verified=useMemo(()=>new Map<string,VerifiedCitation>(JSON.parse(targets)),[targets]);
  // Stable renderer types keep the focused citation mounted when the shared
  // evidence dialog updates its route or switches to a nested reference.
  const components=useMemo<NonNullable<React.ComponentProps<typeof ReactMarkdown>['components']>>(()=>({
    img:()=>null,
    table:({children})=><div className="answer-table-scroll" role="region" aria-label={moteText("回答中的表格")} tabIndex={0}><table>{children}</table></div>,
    a:({href,children})=>{
      const target=href?verified.get(href):undefined;
      if(readOnly)return target?<sup className="quoted-citation">{children}</sup>:<span>{children}</span>;
      return target ? <InlineCitationControl target={target} onOpen={onOpen}>{children}</InlineCitationControl>
        : <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
    },
  }),[verified,onOpen,readOnly]);
  return <ReactMarkdown skipHtml remarkPlugins={[remarkGfm,remarkCjkStrong,citationLinks(answer.citations,numericCitations)]} components={components}>{answer.answer}</ReactMarkdown>;
}
