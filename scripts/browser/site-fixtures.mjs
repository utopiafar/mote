import {fixtureOrigin} from './bundle-fixture.mjs';

export const articleUrl=fixtureOrigin+'/science/17';
export const secrets='NEVER_ARCHIVE';
export const article=(name='Oriole')=>[
  '<title>'+name+' mirror</title><nav>NEVER_ARCHIVE navigation</nav>',
  '<main><article><h1>'+name+' mirror</h1>',
  '<p>The '+name+' telescope has a segmented mirror and a synthetic silver coating.</p>',
  '<p>A second visible paragraph on the mirror assembly.</p>',
  '<span hidden>NEVER_ARCHIVE hidden</span><span style="display:none">NEVER_ARCHIVE CSS</span>',
  '<span aria-hidden="true">NEVER_ARCHIVE aria</span>',
  '<p style="margin-top:300vh">NEVER_ARCHIVE offscreen</p></article></main>',
].join('');
export const form='<title>Payment</title><main><form><label>NEVER_ARCHIVE secret<input type=password value="NEVER_ARCHIVE"></label>'
  +'<textarea>NEVER_ARCHIVE draft</textarea><div contenteditable>NEVER_ARCHIVE editable</div></form></main>';
export const question='https://www.zhihu.com/question/411';
export const answers='<title>Generated question</title><h1>Generated question</h1>'+[51,52].map(id=>
  '<div class="List-item" style="min-height:125vh"><div class="ContentItem AnswerItem" data-zop=\'{"itemId":'+id+',"type":"answer"}\'>'
  +'<meta itemprop="url" content="'+question+'/answer/'+id+'">'
  +'<div class="RichContent-inner"><span class="RichText ztext">Foreground answer '+id
  +'<span hidden>NEVER_ARCHIVE</span></span></div></div></div>').join('');

// Small captured-layout analogues built entirely from invented text. Stable
// page identities and explicit completion signals are essential to the case.
export const chats=[
  {name:'Doubao',base:'https://www.doubao.com/chat/',thread:'991',
    list:'[data-testid="chat-list"]',send:'button[aria-label="发送消息"]',
    button:'<button type="button" aria-label="发送消息">发送</button>',
    root:'<div data-testid="chat-list">',end:'</div>',
    tag:()=> 'div',type:role=>'data-testid="'+(role==='user'?'send_message':'receive_message')+'"',
    body:role=>role==='user'?'message-content':'markdown-body'},
  {name:'Gemini',base:'https://gemini.google.com/app/',thread:'a18e6',
    list:'infinite-scroller.chat-history',send:'button.send-button',
    button:'<button type="button" class="send-button" aria-label="Send message">Send</button>',
    root:'<infinite-scroller class="chat-history" style="display:block">',end:'</infinite-scroller>',
    tag:role=>role==='user'?'user-query':'model-response',type:()=>'',body:role=>role==='user'?'query-text':'markdown'},
];
export function message(site,id,role,turn,text,final=true){
  const tag=site.tag(role);
  return '<'+tag+' style="display:block" '+site.type(role)+' data-message-id="'+id+'" data-turn-id="'+turn
    +'" aria-busy="'+!final+'" data-status="'+(final?'complete':'streaming')+'"><div class="'+site.body(role)+'">'
    +'<pre>'+text+'</pre><span hidden>NEVER_ARCHIVE hidden message</span></div></'+tag+'>';
}
export function thread(site){
  return '<title>Generated chat</title><main>'+site.root
    +message(site,'100','user','90','NEVER_ARCHIVE history')+message(site,'101','assistant','90','NEVER_ARCHIVE old answer')
    +site.end+'<footer><textarea>NEVER_ARCHIVE draft</textarea>'+site.button
    +'</footer></main><div contenteditable="true">NEVER_ARCHIVE edit</div>';
}
export const append=(tab,html)=>tab.evaluate('document.querySelector("main> :first-child").insertAdjacentHTML("beforeend",'+JSON.stringify(html)+')');
export const replace=(tab,id,html)=>tab.evaluate('document.querySelector('+JSON.stringify('[data-message-id="'+id+'"]')+').outerHTML='+JSON.stringify(html));
export async function switchConversation(tab,site,path,html=thread(site)){
  await tab.evaluate('history.pushState({},"",'+JSON.stringify(path)+');document.body.innerHTML='+JSON.stringify(html));
}
