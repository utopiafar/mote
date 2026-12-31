import {visibleArea,renderedText} from './visible.js';
import {completion,controls,describe,layouts,loading} from './chat-layouts.js';

const sendWindow=5000;
const assignedWindow=15000;
const user=item=>item.point.role==='user';

// One action can admit one new tail prompt. Hydration, list position, idle
// time and a response appearing are never sufficient to admit a user row.
export function messagesAdapter(kind,emit,layout,{entry,first}){
  const model=layouts[kind],seen=new Set(),live=new Map(),turns=new Map();
  let root,intent,order=0,ready=false;

  function clear(){
    seen.clear();live.clear();turns.clear();
    intent=undefined;ready=false;
  }
  function inspect(){
    const roots=document.querySelectorAll(model.root);
    const next=roots.length===1?roots[0]:undefined;
    if(next!==root){clear();root=next;}
    const rows=root&&describe(root,model);
    if(!rows||rows.length>10000){
      clear();first=undefined;layout(true);return;
    }
    return rows;
  }
  function remember(rows){
    if(seen.size+rows.length>20000)clear();
    for(const {key} of rows)seen.add(key);
  }
  function retireReply({key,point}){
    // A stopped row may later gain the same footer as a finished one.
    // Its ID stays seen, but a new generation can still use the prompt.
    live.delete(key);
    seen.add(key);
    const turn=turns.get(point.turn);
    if(entry&&turn)(turn.retired??=new Set()).add(key);
  }
  function stopGeneration(){
    intent=undefined;ready=false;
    // Inspect before the site's click handler replaces the generating row.
    // The global Stop button can refer to a regeneration anywhere in the list.
    const rows=inspect();
    if(!rows)return;
    const replies=rows.filter(item=>!user(item)&&turns.has(item.point.turn));
    const active=replies.filter(item=>loading(item.row));
    if(active.length){
      for(const item of active)retireReply(item);
      return;
    }
    // With no explicit generation signal, never guess by turn position.
    // Retire unresolved candidates and drop associations without a reply ID.
    const identified=new Set();
    for(const item of replies){
      identified.add(item.point.turn);
      const info=live.get(item.key);
      if(!info?.sent||info.candidate!==undefined)retireReply(item);
    }
    for(const turn of turns.keys())if(!identified.has(turn))turns.delete(turn);
  }
  function action(event){
    if(!event.isTrusted||!navigator.userActivation.isActive)return;
    const click=event.type==='click';
    const stop=click&&event.target.closest?.(model.stop);
    if(stop&&root&&controls(root,model.stop).includes(stop)){
      stopGeneration();
      return;
    }
    const button=click?event.target.closest?.(model.send):event.submitter;
    // A new interaction (for example opening a prior conversation) also
    // ends an unmatched send if the site hydrates before updating its URL.
    if(click&&!button){intent=undefined;return;}
    const rows=inspect();
    if(!rows||entry&&rows.length)return;
    const buttons=controls(root,model.send).filter(el=>!el.matches(model.stop));
    if(buttons.length!==1)return;
    const [send]=buttons;
    if(click){
      if(button!==send||event.button!==0)return;
    }else{
      // Implicit keyboard submission can have a null submitter. Scope it
      // to the form owning this one visible send button. Never read fields.
      if(send.form!==event.target||button&&button!==send||intent)return;
    }
    remember(rows);
    intent={anchor:rows.at(-1)?.key,at:performance.now()};
  }
  function bind(rows,now,canSend,stopping){
    const fresh=rows.filter(item=>!seen.has(item.key));
    const next=fresh.find(user);
    const last=rows.findLastIndex(item=>seen.has(item.key));
    const anchor=rows[last]?.key;
    const pending=intent;
    if(pending&&(fresh.length||now-pending.at>sendWindow))intent=undefined;
    if(!next)return;
    const {key,point,row}=next;
    const assigned=first&&first.root===root&&first.key===key&&first.turn===point.turn&&
      now-first.at<=assignedWindow&&rows[0]===next;
    const clicked=pending&&pending.anchor===anchor&&now-pending.at<=sendWindow;
    // Some keyboard-driven composers swap Send for Stop without submitting
    // a form. Require that transition AND an explicit sending state in a
    // single new user row. Passive completed history never satisfies it.
    const sending=ready&&!canSend&&stopping&&navigator.userActivation.isActive&&row.matches(model.sending);
    if(!(assigned||clicked||sending))return;
    if(rows[last+1]!==next||fresh[0]!==next||fresh.some(item=>item!==next&&user(item))||
      rows.some(item=>item.point.turn===point.turn&&seen.has(item.key))||!visibleArea(row)||
      !visibleArea(next.content)||entry&&rows[0]!==next)return;
    turns.set(point.turn,{key,confirmed:false,at:assigned?first.at:pending?.at??now});
    if(assigned&&first.retired)for(const reply of first.retired)seen.add(reply);
    // Bound the live edit window independently of virtualized history.
    if(turns.size>128)turns.delete(turns.keys().next().value);
    live.set(key,{order:order++,turn:point.turn});
  }
  function suspend(){
    // Retain only the relationship to an already confirmed prompt. Freeze
    // bodies and identities present at blur and all arrivals while hidden.
    intent=first=undefined;ready=false;
    live.clear();
    const rows=inspect();
    if(!rows)return;
    remember(rows);
    const present=new Set(rows.filter(user).map(item=>item.key));
    const replies=new Set(rows.filter(item=>!user(item)).map(item=>item.point.turn));
    for(const [turn,info] of turns){
      if(!info.confirmed||!present.has(info.key)||replies.has(turn))turns.delete(turn);
    }
  }
  function sample(now,foreground){
    if(!foreground){suspend();return;}
    const rows=inspect();
    if(!rows)return;
    const buttons=controls(root,model.send,true).filter(el=>!el.matches(model.stop));
    const canSend=buttons.length===1&&!buttons[0].matches(':disabled,[aria-disabled=true]');
    const stopping=controls(root,model.stop).length>0;
    bind(rows,now,canSend,stopping);
    first=undefined;
    ready=buttons.length===1&&!stopping;
    const present=new Set(rows.map(item=>item.key));
    for(const [turn,info] of turns)if(!present.has(info.key))turns.delete(turn);
    for(const [key,info] of live)if(!present.has(key)||!turns.has(info.turn))live.delete(key);
    let unsupported=!ready&&!stopping&&!live.size;
    for(const item of rows){
      const {key,point,row,content}=item;
      const turn=turns.get(point.turn);
      if(!turn)continue;
      if(!user(item)&&!seen.has(key)&&(!content||visibleArea(row))){
        // Only a new answer attached to this particular prompt or a
        // replacement generation of its answer is eligible.
        if(!rows.some(other=>other!==item&&!user(other)&&other.point.turn===point.turn))
          live.set(key,{order:order++,turn:point.turn});
      }
      const info=live.get(key);
      if(!info||info.turn!==point.turn)continue;
      const state=completion(item,model);
      if(state==='unknown')unsupported=true;
      if(state==='failed'){
        if(user(item)){live.delete(key);turns.delete(point.turn);}
        else retireReply(item);
        continue;
      }
      if(entry||state!=='confirmed'||!visibleArea(row)||!user(item)&&(!turn.confirmed||stopping)){
        info.candidate=undefined;continue;
      }
      const text=renderedText(content);
      if(text===null){unsupported=true;info.candidate=undefined;continue;}
      if(!text.trim()||text===info.sent){info.candidate=undefined;continue;}
      if(text!==info.candidate){info.candidate=text;info.since=now;continue;}
      if(now-info.since<400)continue;
      info.sent=text;
      info.candidate=undefined;
      if(user(item))turn.confirmed=true;
      // Chat titles can contain historical text. Only use the public host.
      emit({...point,order:info.order,kind:'message',title:location.hostname,text,final:true});
    }
    remember(rows);
    layout(unsupported);
  }

  function handoff(now){
    // The new route must re-authorize with the worker. Only a prompt bound
    // before navigation can follow it. Never match a click to the new DOM.
    if(!entry)return;
    const rows=inspect();
    if(!rows?.length||rows.filter(user).length!==1)return;
    const [item]=rows;
    if(!user(item)||!visibleArea(item.content))return;
    const {point,key}=item;
    const turn=turns.get(point.turn);
    if(!turn||turn.key!==key||now-turn.at>assignedWindow||completion(item,model)==='failed')return;
    return {root,key,turn:point.turn,at:turn.at,retired:turn.retired};
  }
  return {sample,suspend,action,handoff,messages:true};
}
