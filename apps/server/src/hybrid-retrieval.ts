/** Reciprocal rank fusion over the lexical and vector channels, with the
 * dual gate that keeps a zero-lexical-hit query from admitting low-cosine noise. */

export const RRF_DEFAULT_K=60;
export const LEXICAL_EMPTY_MIN_VECTOR_SCORE=0.42;

export interface VectorHit{
  readonly id:string;
  readonly score:number;
}

export interface RrfHybridInput{
  readonly lexicalIds:readonly string[];
  readonly vectorHits:readonly VectorHit[];
  readonly k?:number;
  readonly minVectorScoreWhenLexicalEmpty?:number;
  readonly limit?:number;
}

function rankedChannel(ids:readonly string[]):string[]{
  const seen=new Set<string>(),ordered:string[]=[];
  for(const id of ids){if(seen.has(id))continue;seen.add(id);ordered.push(id);}
  return ordered;
}

/** Fuse an ordered lexical list with scored vector hits.
 *
 * Both channels present: reciprocal rank fusion `1/(k+rank)`, summed per id.
 * Lexical empty: only vector hits at or above `minVectorScoreWhenLexicalEmpty`
 * are admitted, so a negative query never returns its nearest wrong neighbour.
 * Everything below the gate yields an empty array. */
export function fuseRrfHybrid(input:RrfHybridInput):string[]{
  const k=input.k??RRF_DEFAULT_K;
  const gate=input.minVectorScoreWhenLexicalEmpty??LEXICAL_EMPTY_MIN_VECTOR_SCORE;
  const lexical=rankedChannel(input.lexicalIds);
  const seenVector=new Set<string>(),vectorHits:VectorHit[]=[];
  for(const hit of input.vectorHits){
    if(typeof hit?.id!=='string'||!hit.id.length||!Number.isFinite(hit.score)||seenVector.has(hit.id))continue;
    seenVector.add(hit.id);vectorHits.push(hit);
  }
  const admitted=lexical.length?vectorHits:vectorHits.filter(hit=>hit.score>=gate);
  const scores=new Map<string,number>();
  lexical.forEach((id,index)=>scores.set(id,(scores.get(id)??0)+1/(k+index+1)));
  admitted.forEach((hit,index)=>scores.set(hit.id,(scores.get(hit.id)??0)+1/(k+index+1)));
  const ordered=[...scores.entries()].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).map(([id])=>id);
  return input.limit===undefined?ordered:ordered.slice(0,Math.max(0,input.limit));
}
