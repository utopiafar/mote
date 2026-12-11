import {isIP} from 'node:net';
import {ConnectorError} from './types.js';

const loopback=(ip:string)=>ip==='::1'||isIP(ip)===4&&ip.startsWith('127.');
const privateOrTailscale=(ip:string)=>{
  if(isIP(ip)===4){const [a,b]=ip.split('.').map(Number);return a===10||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127;}
  const value=ip.toLowerCase();return isIP(ip)===6&&(value.startsWith('fc')||value.startsWith('fd'));
};
export function publicAddress(ip:string):boolean {
  if(isIP(ip)===4){const [a,b,c]=ip.split('.').map(Number);return !(a===0||a===127||a===169&&b===254||a===192&&(b===0||b===88&&c===99)||a===198&&(b===18||b===19||b===51&&c===100)||a===203&&b===0&&c===113||a>=224);}
  const value=ip.toLowerCase();return isIP(ip)===6&&!value.startsWith('::')&&!/^fe[89ab]/.test(value)&&!value.startsWith('ff')&&!value.startsWith('2001:db8');
}
export function remoteUrl(raw:string,allowLocal=false):URL {
  let url:URL;try{url=new URL(raw);}catch{throw new ConnectorError('mcp_endpoint_invalid');}
  const host=url.hostname.replace(/^\[|\]$/g,'');
  const localOk=allowLocal||privateOrTailscale(host)||host.endsWith('.local');
  if(url.username||url.password||url.search||url.hash||!['http:','https:'].includes(url.protocol)||url.protocol==='http:'&&!(localOk||host==='localhost'||loopback(host)))throw new ConnectorError('mcp_endpoint_invalid');
  return url;
}
/** Bounded HTTP(S) transport for owner-configured MCP connectors (supports LAN/Tailscale and up to 5 redirects). */
export function restrictedFetch(endpoint:URL,_allowLocal=false):typeof fetch {
  return (async(input:RequestInfo|URL,init?:RequestInit)=>{
    let current=new URL(input instanceof Request?input.url:input.toString());
    if(current.username||current.password||!['http:','https:'].includes(current.protocol))throw new ConnectorError('mcp_endpoint_invalid');
    const body=init?.body;if(body!==undefined&&body!==null&&typeof body!=='string'&&!(body instanceof Uint8Array))throw new ConnectorError('mcp_body_invalid');
    if(body&&Buffer.byteLength(body)>256*1024)throw new ConnectorError('mcp_body_too_large',413);
    const signal=init?.signal?AbortSignal.any([init.signal,AbortSignal.timeout(20000)]):AbortSignal.timeout(20000);
    let method=init?.method??'GET',requestBody=body??undefined;
    for(let hop=0;hop<=5;hop++){
      let response:Response;
      try{response=await fetch(current,{method,headers:init?.headers,body:requestBody,redirect:'manual',signal});}
      catch{throw new ConnectorError('mcp_network_error',502);}
      if(response.status>=300&&response.status<400){
        const location=response.headers.get('location');await response.body?.cancel().catch(()=>{});
        if(!location||hop===5)throw new ConnectorError('mcp_redirect_rejected',502);
        const next=new URL(location,current);
        if(next.username||next.password||!['http:','https:'].includes(next.protocol))throw new ConnectorError('mcp_redirect_rejected',502);
        if(response.status===303||([301,302].includes(response.status)&&method==='POST')){method='GET';requestBody=undefined;}
        current=next;continue;
      }
      if(response.status<200||response.status>599){await response.body?.cancel().catch(()=>{});throw new ConnectorError('mcp_response_invalid',502);}
      if([204,205,304].includes(response.status))return new Response(null,{status:response.status,headers:response.headers});
      const chunks:Buffer[]=[];let length=0;
      const reader=response.body?.getReader();
      if(reader){
        try{
          for(;;){
            const {done,value}=await reader.read();if(done)break;
            length+=value.byteLength;
            if(length>2*1024*1024){await reader.cancel().catch(()=>{});throw new ConnectorError('mcp_response_too_large',413);}
            chunks.push(Buffer.from(value));
          }
        }catch(error){if(error instanceof ConnectorError)throw error;throw new ConnectorError('mcp_network_error',502);}
      }
      return new Response(Buffer.concat(chunks,length),{status:response.status,headers:response.headers});
    }
    throw new ConnectorError('mcp_redirect_rejected',502);
  }) as typeof fetch;
}
