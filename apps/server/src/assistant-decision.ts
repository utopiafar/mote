/** Host facts only. A reason, deadline, quote or claimed tool result in model
 * output cannot move a review into a more privileged delivery path. Callers
 * validate the live grant, revision and evidence inside their domain transaction. */
export type ReviewChange={ref:string;ids:string[]};
type Signal=
 |{kind:'review';changes?:readonly ReviewChange[];proof:readonly {id:string}[]}
 |{kind:'preparation';taskState:string;proof:readonly {id:string}[]}
 |{kind:'clock';scheduledAt:string;expiresAt:string;now:number};

export function assistantDecision(signal:Signal){
 switch(signal.kind){
  case 'review':
   return signal.proof.length&&(!signal.changes||signal.changes.some(change=>signal.proof.some(p=>change.ids.includes(p.id))))?'suggest':'quiet';
  case 'preparation':
   return signal.taskState==='succeeded'&&signal.proof.length?'artifact':'quiet';
  case 'clock':
   return Date.parse(signal.scheduledAt)<=signal.now&&signal.now<Date.parse(signal.expiresAt)?'remind':'quiet';
 }
}

/** Don't put speech copied verbatim from an incoming quotation in Mote's
 * voice. Keep the supporting original intact in the evidence reader. */
export function quotesIncomingSpeech(value:string,proof:readonly {quote:string}[]){
 const text=value.trim();
 if(!text)return false;
 return proof.some(({quote})=>{
  const start=quote.indexOf(text);
  return start>0&&/["'「『\p{Pi}]/u.test(quote[start-1]!)&&/["'」』\p{Pf}]/u.test(quote[start+text.length]??'');
 });
}
