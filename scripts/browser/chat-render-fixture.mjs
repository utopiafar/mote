import assert from 'node:assert/strict';

// Invented render sequences, not screenshots or claims about live sites.
// The editor deliberately contains unrelated text, never used to produce a
// message. Only the page's separately rendered transcript can be archived.
const hidden='<span hidden>NEVER_ARCHIVE hidden revision</span>';
const doubao={
  name:'Doubao',entry:'https://www.doubao.com/chat',url:'https://www.doubao.com/chat/8127',
  list:'[data-testid="message-list"]',send:'button[data-testid="send_button"]',
  shell:rows=>'<main><div data-testid="message-list">'+rows+'</div>'
    +'<footer><textarea>NEVER_ARCHIVE draft</textarea>'
    +'<button data-testid="send_button" aria-label="发送">发送</button></footer></main>',
  turn:(id,rows)=>'<section data-conversation-turn-id="turn-'+id+'">'+rows+'</section>',
  prompt(id,text,status){
    const state=status?' data-message-status="'+status+'"':'';
    return '<div data-message-id="q-'+id+'"><div data-testid="user-message"'+state+'>'
      +'<div data-testid="message_text_content">'+text+hidden+'</div></div></div>';
  },
  reply(id,text,phase){
    const body=phase==='placeholder'?'':'<div class="markdown-body">'+text+hidden+'</div>';
    const busy=phase==='stream'||phase==='placeholder';
    const flags=busy?' aria-busy="true"':phase==='success'?' data-message-status="success"':
      phase==='error'||phase==='stopped'?' aria-busy="false"':'';
    return '<div data-message-id="a-'+id+'"><div data-testid="assistant-message"'+flags+'>'+body
      +(phase==='error'?'<div role="alert">生成失败<button>重试</button></div>':'')
      +(phase==='stopped'?'<div role="status">已停止生成<button>重新生成</button></div>':'')
      +'<div data-testid="message_action_bar"'+(phase==='done'||phase==='success'?'':' hidden')+'>'
      +'<button aria-label="复制">复制</button></div></div></div>';
  },
};
const gemini={
  name:'Gemini',entry:'https://gemini.google.com/app',url:'https://gemini.google.com/app/9efe2',
  list:'chat-window infinite-scroller',send:'button.send-button',
  shell:rows=>'<chat-window><infinite-scroller>'+rows+'</infinite-scroller>'
    +'<rich-textarea><div contenteditable="true" role="textbox">NEVER_ARCHIVE unsent</div></rich-textarea>'
    +'<button class="send-button" aria-label="Send message">Send</button></chat-window>',
  turn:(id,rows)=>'<div class="conversation-container" id="c-'+id+'">'+rows+'</div>',
  // No message ID on user-query. The containing pair supplies its identity.
  prompt(id,text,status){
    const flags=status==='sent'?' aria-busy="false"':status==='sending'?' aria-busy="true"':
      status==='failed'?' data-status="failed"':'';
    return '<user-query'+flags+'><div class="user-query-bubble-with-background">'+text+hidden+'</div>'
      +(status==='failed'?'<div role="alert">Message not sent</div>':'')+'</user-query>';
  },
  reply(id,text,phase){
    if(phase==='placeholder')return '<model-response data-response-id="r-'+id
      +'" aria-busy="true"><div role="progressbar"></div></model-response>';
    const flags=phase==='stream'?' data-is-streaming="true"':
      ['error','stopped','success'].includes(phase)?' data-is-streaming="false"':'';
    return '<model-response'+flags+'><message-content id="r-'+id+'"><div class="markdown">'+text+hidden
      +'</div></message-content>'
      +(phase==='error'?'<div role="alert">Something went wrong<button>Retry</button></div>':'')
      +(phase==='stopped'?'<div role="status">Generation stopped<button>Regenerate</button></div>':'')
      +'<div data-test-id="response-container-footer"'+(phase==='done'||phase==='success'?'':' style="display:none"')+'>'
      +'<message-actions><button aria-label="Copy response">Copy</button></message-actions></div></model-response>';
  },
};
export const sites=[doubao,gemini];
export function turn(site,id,prompt,answer,{status='sent',phase='success'}={}){
  return site.turn(id,site.prompt(id,prompt,status)+(answer===undefined?'':site.reply(id,answer,phase)));
}
export function chat(site,empty=false){
  return '<title>Generated conversation</title><style>chat-window,infinite-scroller,model-response,'
    +'message-content,user-query,message-actions,rich-textarea{display:block}button{min-height:28px}</style>'
    +site.shell(empty?'':turn(site,1,'NEVER_ARCHIVE initial','NEVER_ARCHIVE old answer'));
}

const list=site=>'document.querySelector('+JSON.stringify(site.list)+')';
export function insert(tab,site,html,position='beforeend'){
  return tab.evaluate(list(site)+'.insertAdjacentHTML('+JSON.stringify(position)+','+JSON.stringify(html)+')');
}
export function update(tab,site,html){
  return tab.evaluate(list(site)+'.lastElementChild.outerHTML='+JSON.stringify(html)+';true');
}

// A trusted browser mouse click, with a hit test on the visible composer
// button. No key events, input instrumentation or messages to the extension.
export async function send(tab,site,html){
  const point=await tab.evaluate('(()=>{const b=document.querySelector('+JSON.stringify(site.send)+'),'
    +'list='+list(site)+',r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;'
    +'if(!b.contains(document.elementFromPoint(x,y))||b.disabled)throw Error("Send button not actionable");'
    +'b.addEventListener("click",event=>{if(event.isTrusted&&navigator.userActivation.isActive)'
    +'list.insertAdjacentHTML("beforeend",'+JSON.stringify(html)+')},{once:true});'
    +'return {x,y,count:list.childElementCount};})()');
  const click={x:point.x,y:point.y,button:'left',clickCount:1};
  await tab.command('Input.dispatchMouseEvent',{...click,type:'mousePressed',buttons:1});
  await tab.command('Input.dispatchMouseEvent',{...click,type:'mouseReleased',buttons:0});
  assert.equal(await tab.evaluate(list(site)+'.childElementCount'),point.count+1,'trusted foreground send rendered');
}
