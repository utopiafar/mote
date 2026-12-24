import sanitizeHtml from 'sanitize-html';
import {z} from 'zod';
import {AgentResponseError,skillCatalog,validateInlineCitations,type AgentAnswer,type HostReportFilesSnapshot} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {StoreError} from './evidence-store.js';
import {HOST_AUTHORITY_KEYS,withAuthorityKeyGuard} from './memory-validation.js';

export type InsightArtifact={id:string;title:string;html:string;createdAt:string;skillId:string;skillVersion:string};
export type InsightResult=QueryResult&{artifact?:InsightArtifact};
const passage=z.object({id:z.string().uuid(),offset:z.number().int().nonnegative().safe(),length:z.number().int().min(1).max(2000)});
const reportSchema=withAuthorityKeyGuard(z.object({title:z.string().trim().min(1).max(200),markdown:z.string().trim().min(1).max(60000),html:z.string().trim().min(1).max(120000),
  citationPassages:passage.array().max(100).optional()}),[...HOST_AUTHORITY_KEYS]);
type ReportQuery=QueryResult&Pick<Partial<AgentAnswer>,'evidenceReadRanges'>;
const passageError='Insight passage must match an original work citation delivered by material_read';
const missingPassage='Insight work citation is missing its original passage';
export const insightOutputFormat='Write the Markdown report via write_report_file(slot="markdown") and the static HTML report via write_report_file(slot="html") (use edit_report_file for targeted edits), then return ONE small bare JSON object {"title":"..."} directly (optionally with citationPassages:[{id,offset,length}] for every cited ID with workRecords evidence delivered by material_read, one passage per ID). Do not double-escape large Markdown/HTML inside JSON when report file tools are available (inline {"title","markdown","html"} remains accepted as fallback).';
export const REPORT_CSP="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'";

/** Static presentation only; real references and controls are rendered by the host. */
export function staticReportHtml(html:string,evidenceIds:string[]):string {
  const targets=new Set(evidenceIds.map(id=>`#evidence-${id}`));
  const clean=sanitizeHtml(html,{
    allowedTags:[...sanitizeHtml.defaults.allowedTags,'html','head','body','style','title','main','section','article','header','footer','aside','figure','figcaption','time','span','div'],
    allowedAttributes:{'*':['class','style','role','aria-label'],a:['href','title'],time:['datetime'],td:['colspan','rowspan'],th:['colspan','rowspan','scope']},
    allowedSchemes:[],allowedSchemesAppliedToAttributes:['href','src'],allowProtocolRelative:false,
    allowVulnerableTags:true,
    transformTags:{a:(_tag,attrs)=>({tagName:'a',attribs:targets.has(attrs.href)?{href:attrs.href,...(attrs.title?{title:attrs.title}:{})}:{}})},
    // All CSS is local presentation. The iframe's CSP independently prevents resource loads.
    exclusiveFilter:frame=>frame.tag==='style'&&(/@import|url\s*\(|expression\s*\(/i.test(frame.text)),
  });
  // Validate what the report actually displays, including references split across
  // formatting tags or encoded as entities. Styles and code examples are not prose.
  const visible=sanitizeHtml(clean,{allowedTags:[],allowedAttributes:{},nonTextTags:['style','script','textarea','option','pre','code']});
  for(const match of visible.matchAll(/\[[^\[\]\n]{1,300}\]/g))validateInlineCitations(match[0],evidenceIds,evidenceIds);
  const policy=`<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}"><meta name="viewport" content="width=device-width, initial-scale=1">`;
  return clean.includes('<head>')?clean.replace('<head>',`<head>${policy}`):`<!doctype html><html><head>${policy}</head><body>${clean}</body></html>`;
}

export function insightResult(result:ReportQuery,reportFiles?:HostReportFilesSnapshot):InsightResult {
  let value:unknown;try{value=JSON.parse(result.answer);}catch{throw new StoreError('Insight report has an invalid structure; retry generation',502);}
  if(!value||typeof value!=='object'||Array.isArray(value))throw new StoreError('Insight report has an invalid structure; retry generation',502);
  const merged={
    ...(value as Record<string,unknown>),
    ...(reportFiles?.markdown!==undefined?{markdown:reportFiles.markdown}:{}),
    ...(reportFiles?.html!==undefined?{html:reportFiles.html}:{}),
  };
  const parsed=reportSchema.safeParse(merged);
  if(!parsed.success)throw new StoreError('Insight report has an invalid structure; retry generation',502);
  const ids=result.citations.map(c=>c.id);
  const passages=new Map<string,{offset:number;length:number}>();
  for(const {id,offset,length} of parsed.data.citationPassages??[]){
    if(!ids.includes(id)||passages.has(id)||!result.evidenceReadRanges?.some(range=>range.id===id&&range.offset===offset&&range.length===length))
      throw new StoreError(passageError,502);
    passages.set(id,{offset,length});
  }
  const readWorkRecords=result.trace.some(step=>step.tool==='material_read'&&(step.arguments as {includeWorkRecords?:boolean}|null)?.includeWorkRecords===true);
  if(readWorkRecords&&result.evidenceReadRanges?.some(range=>ids.includes(range.id)&&!passages.has(range.id)))
    throw new StoreError(missingPassage,502);
  validateInlineCitations(parsed.data.markdown,ids,ids);
  const {evidenceReadRanges:_ranges,...answer}=result;
  const citations=result.citations.map(citation=>{
    const passage=passages.get(citation.id);return passage?{...citation,passage}:citation;
  });
  return {...answer,citations,answer:parsed.data.markdown,artifact:{id:result.runId,title:parsed.data.title,html:staticReportHtml(parsed.data.html,ids),createdAt:new Date().toISOString(),skillId:'personal-insight',skillVersion:skillCatalog().find(skill=>skill.id==='personal-insight')!.version}};
}

/** Read-only acceptance check, usable while the provider conversation is still open. */
export function validateInsightOutput(result:ReportQuery,reportFiles?:HostReportFilesSnapshot){
  try{insightResult(result,reportFiles);}catch(error){
    if(error instanceof StoreError&&error.statusCode===502)return error.message===missingPassage?
      {code:'insight_passage',feedback:'Include citationPassages for the cited work records. '+insightOutputFormat}:
      error.message===passageError?
      {code:'insight_passage',feedback:'Use citationPassages only for exact workRecords evidence from material_read. Copy id, offset and length exactly as provided. Each id must be cited and may appear once. Omit any unverified passage.'}:
      {code:'insight_shape',feedback:reportFiles?'Write nonempty markdown (<=60000) via write_report_file(slot="markdown") and html (<=120000) via write_report_file(slot="html"), then return {"title":"<=200 chars"} (with optional citationPassages). Preserve exact evidence citations in both presentations.':'Return a JSON object with nonempty title (<=200 characters), markdown (<=60000), html (<=120000), and optional citationPassages. Preserve exact evidence citations in both presentations.'};
    if(error instanceof AgentResponseError&&reportFiles&&(reportFiles.markdown!==undefined||reportFiles.html!==undefined)){
      return {code:'insight_citations',feedback:error.message+' Use edit_report_file on the markdown or html slot to fix the citation, then return the final JSON object.'};
    }
    throw error;
  }
}
