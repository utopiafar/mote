/** Literal lexical terms, never intent classification. All identifiers below
 * are fixed host SQL expressions, not request parameters. Trigram FTS5 covers
 * terms of 3+ characters across ASCII and CJK; shorter terms use substring
 * matching because the trigram tokenizer requires at least three characters. */
export function textSearch(query:string,index:{id:string;text:string;trigrams:string;kind?:string}){
  const values:string[]=[];
  const clauses=query.trim().slice(0,1000).split(/\s+/u).filter(Boolean).slice(0,12).map(term=>{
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
  });
  return {sql:clauses.length?clauses.join(' AND '):'1',values};
}
