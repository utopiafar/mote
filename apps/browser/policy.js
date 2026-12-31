import {parseConnectionInvitation} from '@mote/shared/connection';

const id=/^[a-zA-Z0-9_.:-]{1,128}$/;
export function pairing(text){
  if(typeof text!=='string'||text.length>12000)throw Error('invitation');
  const data=JSON.parse(text);
  if(!data||Object.keys(data).sort().join()!=='deviceId,format,sourceId,uri,version'||
     data.format!=='mote.browser'||data.version!==1||!['sourceId','deviceId'].every(key=>typeof data[key]==='string'&&id.test(data[key])))
    throw Error('invitation');
  const {serverUrl,code}=parseConnectionInvitation(data.uri);
  pattern(serverUrl);
  return {deviceId:data.deviceId,sourceId:data.sourceId,serverUrl,code};
}

// Chrome's host permissions ignore ports. A second exact origin comparison
// gates all collection, including dynamic registrations on non-default ports.
export function pattern(url){
  const parsed=new URL(url);
  // URL accepts '*' as a hostname character. Never turn a pasted value
  // into a broad Chrome match pattern, even temporarily.
  if(!['http:','https:'].includes(parsed.protocol)||!parsed.hostname||parsed.hostname.includes('*')||
    parsed.username||parsed.password)throw Error('denied');
  return parsed.protocol+'//'+parsed.hostname+'/*';
}

export function siteOrigin(input,central){
  try{
    const url=new URL(input);
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.hostname.includes('*')||
      (central&&pattern(url)===pattern(central))||
      ['chromewebstore.google.com','chrome.google.com'].includes(url.hostname))return null;
    return url.origin;
  }catch{return null;}
}

export function pageKind(url){
  const host=url.hostname;
  if(host==='www.zhihu.com'||host==='zhihu.com')return 'answers';
  if(host==='gemini.google.com')return 'gemini';
  if(host==='www.doubao.com'||host==='doubao.com')return 'doubao';
  if(/(^|\.)(zhihu|doubao)\.com$/.test(host))return 'unsupported';
  return 'article';
}

export function conversation(url){
  const kind=pageKind(url);
  if(!['doubao','gemini'].includes(kind)||url.protocol!=='https:')return null;
  const path=kind==='gemini'?/^\/(?:u\/\d+\/)?app\/([a-z0-9_-]{1,150})\/?$/i:/^\/chat\/([a-z0-9_-]{1,150})\/?$/i;
  return path.test(url.pathname)?url.origin+url.pathname.replace(/\/$/,''):null;
}

export function conversationEntry(url){
  if(url.protocol!=='https:')return false;
  const kind=pageKind(url);
  return kind==='gemini'?/^\/(?:u\/\d+\/)?app\/?$/i.test(url.pathname):
    kind==='doubao'&&/^\/chat\/?$/i.test(url.pathname);
}

export function cleanPage(input){
  try{
    const u=new URL(input);
    if(!siteOrigin(u)||u.pathname.length>1800)return null;
    // Omit shared links, authentication flows and private application surfaces.
    const path=decodeURIComponent(u.pathname);
    if(/[\u0000-\u001f?#\\@]|(?:^|\/)(?:account|admin|auth|bank|billing|callback|cart|checkout|dashboard|edit|inbox|invite|login|mail|medical|oauth|password|payment|private|profile|reset|settings|share|signin|signup|token|wallet)(?:\/|$)|[a-zA-Z0-9_-]{64,}/i.test(path))return null;
    if([...u.searchParams.keys()].some(k=>/token|passwd|password|secret|session|auth|signature|api.?key/i.test(k)))return null;
    return u.origin+u.pathname;
  }catch{return null;}
}

export async function key(...parts){
  const bytes=new TextEncoder().encode(JSON.stringify(parts));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
}
