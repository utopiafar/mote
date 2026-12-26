import {LEXICAL_MAX_TERMS,broadenedTerms,literalTerms,queryTerms,type LexicalTerm} from './lexical-bm25.js';
import {PgParams,substringPattern} from './pg-evidence.js';

/** The column expression is supplied by the repository. Only bound patterns
 * reach PostgreSQL from the query. A literal term always requires a match. */
type SearchColumn={text:string};
function plan(index:SearchColumn,groups:LexicalTerm[][],params:PgParams){
  const terms=new Map<string,LexicalTerm>();
  const values:string[]=[];
  const clauses=groups.map((group,position)=>{
    // Reserve room for every later group, including a short explicit term
    // after a long question that could consume the entire n-gram budget.
    const available=LEXICAL_MAX_TERMS-values.length-(groups.length-position-1);
    const alternatives=group.slice(0,available).map(term=>{
      const pattern=substringPattern(term.text);
      values.push(pattern);
      terms.set(term.text,term);
      return index.text+' ILIKE '+params.bind(pattern);
    });
    return alternatives.length===1?alternatives[0]:'('+alternatives.join(' OR ')+')';
  });
  return {sql:clauses.join(' AND ')||'TRUE',values,terms:[...terms.values()]};
}

export function textSearch(query:string,index:SearchColumn,params=new PgParams()){
  return plan(index,literalTerms(query).map(term=>[term]),params);
}

/** Use this second plan only after a literal miss. Alternatives belong to
 * their original word, so broadening never drops an explicit constraint. */
export function broadenedTextSearch(query:string,index:SearchColumn,params=new PgParams()){
  return plan(index,queryTerms(query).map(broadenedTerms),params);
}
