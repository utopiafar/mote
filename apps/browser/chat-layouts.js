import {visibleArea} from './visible.js';

// Public rendered attributes and controls only. The selectors for button
// names are fixed, never copied into a record. Do not inspect the composer.
const namedSend='button:is([aria-label="Send"],[aria-label="Send message"],[aria-label="发送"],[aria-label="发送消息"])';
const namedStop='button:is([aria-label="Stop generating"],[aria-label="Stop response"],[aria-label="停止生成"],[aria-label="停止回答"])';
export const layouts={
  doubao:{
    root:'[data-testid="chat-list"],[data-testid="message-list"],[data-testid="conversation-list"]',
    user:'[data-testid="send_message"],[data-testid="user-message"]',
    assistant:'[data-testid="receive_message"],[data-testid="assistant-message"]',
    content:{user:'.message-content,[data-testid="message_text_content"]',assistant:'.markdown-body,[data-testid="message_text_content"]'},
    send:':is(button,[role=button]):is([data-testid="send_button"],[data-testid="send-button"]),[data-testid="send_button"] button,main '+namedSend,
    stop:'button[data-testid="stop_button"],main '+namedStop,
    actions:'[data-testid="message_action_bar"],[data-testid="message-action-bar"]',
    sending:'[data-message-status="sending"],[data-status="sending"]',
    sent:'[data-sent="true"]',
  },
  gemini:{
    root:'infinite-scroller.chat-history,chat-window infinite-scroller,chat-window .chat-history',
    user:'user-query',assistant:'model-response',
    content:{user:'.query-text,.user-query-bubble-with-background',assistant:'.model-response-text .markdown,message-content .markdown,.markdown'},
    send:'button.send-button,button[data-test-id="send-button"],chat-window '+namedSend,
    stop:'button.stop-button,chat-window '+namedStop,
    actions:'message-actions,[data-test-id="response-container-footer"]',
    sending:'user-query[aria-busy="true"],user-query[data-status="sending"]',
    sent:'user-query[aria-busy="false"]',
  },
};

const busy='[aria-busy="true"],[data-streaming="true"],[data-is-streaming="true"],.streaming,.loading,.generating,[role="progressbar"]';
const error='[role="alert"],.message-error,[data-error="true"],[aria-invalid="true"],'+
  '[data-testid="retry_button"],[data-test-id="retry-button"],button[aria-label="Retry"],button[aria-label="重试"]';
const status='[role="status"]';
const statesOf=row=>['data-status','data-message-status'].map(name=>row.getAttribute(name)).filter(Boolean);
const signal=(row,selector)=>row.matches(selector)||[...row.querySelectorAll(selector)].some(el=>visibleArea(el,true));
const visibleControl=button=>!button.matches(':disabled,[aria-disabled=true]')&&visibleArea(button,true)>0;
export function loading(row,states=statesOf(row)){
  return states.some(state=>/^(sending|pending|streaming|loading|generating|processing)$/i.test(state))||
    row.matches(busy)||!!row.querySelector(busy);
}

export function controls(root,selector,allowDisabled=false){
  return [...document.querySelectorAll(selector)].filter(button=>!root.contains(button)&&
    (allowDisabled?visibleArea(button,true)>0:visibleControl(button)));
}

function coordinate(row,role){
  const pair=row.closest('[data-turn-id],.conversation-container,[data-conversation-turn-id]');
  const own=row.getAttribute('data-message-id')||row.getAttribute('data-response-id')||
    row.closest('[data-message-id]')?.getAttribute('data-message-id')||
    row.querySelector('message-content[id]')?.id||row.id;
  const group=pair?.getAttribute('data-turn-id')||pair?.getAttribute('data-conversation-turn-id')||pair?.id;
  const id=own||(role==='user'?group:undefined);
  // Adjacency alone cannot link a late, virtualized or quoted answer.
  const turn=group||(role==='user'?id:row.getAttribute('data-parent-message-id'));
  if(!id?.trim()||!turn?.trim()||id.length>256||turn.length>256||
     [id,turn].some(value=>/[\u0000\ud800-\udfff]/u.test(value)))return;
  return {id,turn,role};
}

// This pass never reads a body. Missing content is expected only on an
// explicitly loading reply. A placeholder cannot by itself confirm a send.
export function describe(root,model){
  if(root.matches('[aria-busy=true],[data-loading=true]'))return;
  const selector=model.user+','+model.assistant;
  const result=[],keys=new Set(),prompts=new Set();
  for(const row of root.querySelectorAll(selector)){
    if(row.parentElement?.closest(selector)||row.matches(model.user)&&row.matches(model.assistant))return;
    const role=row.matches(model.user)?'user':'assistant';
    const point=coordinate(row,role);
    const content=row.querySelector(model.content[role]);
    if(!content&&role==='assistant'&&(loading(row)||signal(row,status))){
      if(!point)continue;
    }else if(!content)return;
    if(!point)return;
    if(role==='user'){
      if(prompts.has(point.turn))return;
      prompts.add(point.turn);
    }
    const key=role+':'+point.id;
    if(keys.has(key))return;
    keys.add(key);
    result.push({point,key,row,content});
  }
  return result;
}

export function completion({point,row,content},model){
  const states=statesOf(row);
  if(states.some(state=>/^(failed|error|cancelled|canceled|stopped|aborted|interrupted)$/i.test(state))||
     signal(row,error))return 'failed';
  if(loading(row,states))return 'pending';
  // A status region can announce progress. It cannot prove completion,
  // even with a footer. Retire interrupted rows with a recovery action.
  if(signal(row,status)){
    if([...row.querySelectorAll('[role="status"] :is(button,[role="button"])')].some(visibleControl))return 'failed';
    return 'pending';
  }
  if(!content||!visibleArea(content)||
    row.querySelector('input,textarea,[contenteditable=true],[role=textbox]'))return 'pending';
  if(states.length){
    if(states.every(state=>/^(complete|completed|success|finished|final|done)$/i.test(state)||
      point.role==='user'&&/^sent$/i.test(state)))return 'confirmed';
    return 'unknown';
  }
  if(point.role==='user')return row.matches(model.sent)?'confirmed':'unknown';
  // An inactive spinner or pre-mounted hidden footer is not a completion.
  for(const bar of row.querySelectorAll(model.actions)){
    if(!content.contains(bar)&&[...bar.querySelectorAll('button,[role=button]')].some(visibleControl))return 'confirmed';
  }
  return 'unknown';
}
