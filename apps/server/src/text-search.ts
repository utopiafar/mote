import {broadenCjkTerm,queryTerms} from './lexical-bm25.js';

/** Literal lexical terms, never intent classification. All identifiers below
 * are fixed host SQL expressions, not request parameters. Trigram FTS5 covers
 * terms of 3+ characters across ASCII and CJK; shorter terms use substring
 * matching because the trigram tokenizer requires at least three characters. */
export function textSearch(query:string,index:{id:string;text:string;trigrams:string;kind?:string}){
  const values:string[]=[];
  const clauses=queryTerms(query).map(term=>termClause(term,index,values));
  return {sql:clauses.length?clauses.join(' AND '):'1',values};
}

function termClause(term:string,index:{id:string;text:string;trigrams:string;kind?:string},values:string[]){
  if(Array.from(term).length>=3){
    values.push('"'+term.replaceAll('"','""')+'"');
    if(index.kind){
      values.push(index.kind);
      return `${index.id} IN (SELECT item_id FROM ${index.trigrams} WHERE ${index.trigrams} MATCH ? AND kind=?)`;
    }
    return `${index.id} IN (SELECT id FROM ${index.trigrams} WHERE ${index.trigrams} MATCH ?)`;
  }
  values.push(term);
  return `instr(lower(${index.text}),lower(?))>0`;
}

/** Recall for a natural-language phrase with no literal match. Short explicit
 * terms stay required; each long CJK run contributes its content character
 * n-grams as alternatives, so a ten-character question no longer degenerates
 * into one impossible ten-character phrase. Trigrams precede bigrams because
 * the indexed trigram match is both more selective and cheaper to evaluate. */
export function broadenedTextSearch(query:string,index:{id:string;text:string;trigrams:string;kind?:string}){
  const values:string[]=[];
  const clauses=queryTerms(query).map(value=>{
    const grams=broadenCjkTerm(value);
    if(!grams.length)return termClause(value,index,values);
    return '('+grams.map(gram=>termClause(gram,index,values)).join(' OR ')+')';
  });
  return {sql:clauses.length?clauses.join(' AND '):'1',values};
}
