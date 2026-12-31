// A single durable write includes both the item and its observation cursor.
// No receipt can acknowledge a different generation of a site or credential.
export const queueLimit=128,byteLimit=4*1024*1024;
const encoder=new TextEncoder();
export function empty(reason=null){
  return {version:1,grant:null,paused:false,sites:{},excluded:[],seen:[],positions:{},
    pending:[],rejected:[],last:null,error:reason,pressure:false};
}
export function permitted(state,entry){
  return !!state.grant&&!state.paused&&state.grant.credentialId===entry.owner&&
    state.sites[entry.origin]===entry.epoch&&!!entry.epoch&&!state.excluded.includes(entry.thread);
}

// Upgrade in place without renumbering observations or modifying a version
// that may already have reached Central. Old global counters cannot tell us
// anything about an unrelated thread.
export function restore(state){
  state.rejected??=[];
  if(!state.positions){
    state.positions={};
    const originals=state.pending.map(entry=>({thread:entry.thread,order:entry.item.providerMeta?.browser?.order}));
    for(const {thread,order} of [...state.seen,...originals]){
      if(thread&&Number.isSafeInteger(order))
        state.positions[thread]=Math.max(state.positions[thread]??0,order+1);
    }
    delete state.nextOrder;
  }
  return state;
}

// Keep complete Unicode code points. Do not submit a truncated or repaired
// copy under the identity of an observation that Central cannot represent.
export function storable(item){
  return ![item.title,item.text].some(value=>typeof value==='string'&&/[\u0000\ud800-\udfff]/u.test(value));
}

export function enqueue(state,entry){
  if(!permitted(state,entry))return 'stopped';
  const {item,fingerprint}=entry;
  if(!storable(item)){
    state.skipped={origin:entry.origin,thread:entry.thread};
    return 'skipped';
  }
  const previous=state.seen.find(value=>value.id===item.externalId);
  if(previous?.fingerprint===fingerprint)return 'duplicate';
  const point=item.providerMeta.browser;
  if(point.kind==='message'){
    if(!entry.thread||entry.thread!==point.sessionId)return 'stopped';
    // The adapter assigns positions when it sees the rows and waits for
    // the prompt before emitting its response. Another tab or a fresh
    // document for this same session must advance its persistent cursor.
    point.order=previous?.order??Math.max(point.order,state.positions[entry.thread]??0);
  }
  if(state.pressure||state.pending.length+state.rejected.length>=queueLimit||
    encoder.encode(JSON.stringify([...state.pending,...state.rejected,entry])).length>byteLimit){
    state.pressure=true;
    return 'full';
  }
  if(entry.thread)state.positions[entry.thread]=Math.max(state.positions[entry.thread]??0,point.order+1);
  state.seen=state.seen.filter(value=>value.id!==item.externalId).slice(-1023);
  state.seen.push({id:item.externalId,fingerprint,origin:entry.origin,thread:entry.thread,order:point.order});
  state.pending.push(entry);
  return 'accepted';
}
export function settle(state,entry,ack,reason){
  if(!permitted(state,entry)||state.pending[0]?.item.revision!==entry.item.revision||
     state.pending[0].item.externalId!==entry.item.externalId)return false;
  if(reason==='removed'||reason==='permanent'){
    // A tombstoned version must not be resubmitted. Other permanent item
    // rejections stay local and consume the same budget until discarded.
    const head=state.pending.shift();
    if(reason==='removed')state.removed=true;
    else state.rejected.push(head);
    state.error=null;
    return true;
  }
  if(ack){
    state.last={...ack,origin:entry.origin,thread:entry.thread};
    state.pending.shift();
  }
  state.error=reason;
  return true;
}

export function discardRejected(state,revision){
  const first=state.rejected[0];
  if(!first||!permitted(state,first)||first.item.revision!==revision)return false;
  state.rejected.shift();
  return true;
}
export function withdraw(state,origin,thread){
  const match=entry=>(!origin||entry.origin===origin)&&(!thread||entry.thread===thread);
  const head=state.pending[0];
  const total=state.pending.length+state.rejected.length;
  state.pending=state.pending.filter(entry=>!match(entry));
  state.rejected=state.rejected.filter(entry=>!match(entry));
  state.seen=state.seen.filter(entry=>!match(entry));
  if(state.skipped&&match(state.skipped))delete state.skipped;
  if(origin&&state.last&&match(state.last))state.last=null;
  if(!state.pending.length||head&&match(head))state.error=null;
  if(!state.pending.length&&!state.rejected.length)state.pressure=false;
  // Only opaque session high-water marks survive a collection break. They
  // cannot restore a body or authorize a replay. Unpair clears those too.
  if(!origin){
    state.paused=true;
    for(const site in state.sites)state.sites[site]=crypto.randomUUID();
  }else if(!thread)delete state.sites[origin];
  else if(!state.excluded.includes(thread))state.excluded.push(thread);
  return total-state.pending.length-state.rejected.length;
}
