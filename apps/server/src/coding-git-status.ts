import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {resolve,relative,isAbsolute} from 'node:path';
import {promisify} from 'node:util';

const execFileAsync=promisify(execFile);
const GIT_TIMEOUT_MS=1500;
const CACHE_TTL_MS=60_000;

export interface CodingRepoGitContext {
  readonly available:boolean;
  readonly repoRoot?:string;
  readonly branch?:string;
  readonly commitsSinceSessionCount:number;
  readonly recentCommitsSinceSession:string[];
  readonly deletedMentionedFiles:string[];
  readonly modifiedMentionedFiles:string[];
}

type CacheEntry={expiresAt:number;value:CodingRepoGitContext};
const cache=new Map<string,CacheEntry>();

async function gitRead(cwd:string,args:readonly string[]):Promise<string|undefined> {
  try{
    const {stdout}=await execFileAsync('git',args,{cwd,timeout:GIT_TIMEOUT_MS,maxBuffer:256*1024});
    return stdout.trim();
  }catch{
    return undefined;
  }
}

/** Extract safe relative source paths mentioned in review text (e.g. apps/server/src/foo.ts). */
export function extractMentionedRepoPaths(text:string):string[] {
  const found=new Set<string>();
  for(const match of text.matchAll(/\b((?:apps|packages|scripts|docs|ops|official-plugins|src|lib)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,8})\b/g)){
    const candidate=match[1]!;
    if(!candidate.includes('..'))found.add(candidate);
    if(found.size>=12)break;
  }
  return [...found];
}

/** Read-only inspection of a local Coding session's git repository to verify
 * whether commits/PRs have already merged since the session and whether
 * mentioned review target files still exist or were modified afterward. */
export async function inspectCodingRepoGitStatus(input:{
  cwd?:string;
  sinceIso?:string;
  mentionedPaths?:readonly string[];
}):Promise<CodingRepoGitContext> {
  const empty:CodingRepoGitContext={
    available:false,
    commitsSinceSessionCount:0,
    recentCommitsSinceSession:[],
    deletedMentionedFiles:[],
    modifiedMentionedFiles:[],
  };
  const cwd=input.cwd?.trim();
  if(!cwd||!isAbsolute(cwd)||!existsSync(cwd))return empty;

  const paths=[...new Set(input.mentionedPaths??[])].sort();
  const key=JSON.stringify([cwd,input.sinceIso??'',paths]);
  const now=Date.now();
  const hit=cache.get(key);
  if(hit&&hit.expiresAt>now)return hit.value;

  const repoRoot=await gitRead(cwd,['rev-parse','--show-toplevel']);
  if(!repoRoot)return empty;

  const branch=await gitRead(repoRoot,['rev-parse','--abbrev-ref','HEAD']);
  const logArgs=['log','--format=%h %s','-n','30'];
  if(input.sinceIso&&Number.isFinite(Date.parse(input.sinceIso))){
    logArgs.push(`--since=${input.sinceIso}`);
  }
  const logOut=await gitRead(repoRoot,logArgs);
  const recentCommitsSinceSession=logOut?logOut.split('\n').map(l=>l.trim()).filter(Boolean):[];

  const deletedMentionedFiles:string[]=[];
  const modifiedMentionedFiles:string[]=[];
  for(const relPath of paths){
    const abs=resolve(repoRoot,relPath);
    const rel=relative(repoRoot,abs);
    if(rel.startsWith('..')||isAbsolute(rel))continue;
    if(!existsSync(abs)){
      deletedMentionedFiles.push(relPath);
      continue;
    }
    if(input.sinceIso&&Number.isFinite(Date.parse(input.sinceIso))){
      const touched=await gitRead(repoRoot,['log','--format=%h','-n','1',`--since=${input.sinceIso}`,'--',relPath]);
      if(touched)modifiedMentionedFiles.push(relPath);
    }
  }

  const value:CodingRepoGitContext={
    available:true,
    repoRoot,
    ...(branch?{branch}:{}),
    commitsSinceSessionCount:recentCommitsSinceSession.length,
    recentCommitsSinceSession:recentCommitsSinceSession.slice(0,20),
    deletedMentionedFiles,
    modifiedMentionedFiles,
  };
  if(cache.size>=200){
    const oldest=cache.keys().next().value;
    if(oldest!==undefined)cache.delete(oldest);
  }
  cache.set(key,{expiresAt:now+CACHE_TTL_MS,value});
  return value;
}

export function clearCodingGitStatusCache(){
  cache.clear();
}
