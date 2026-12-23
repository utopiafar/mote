import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { connectionServerUrl } from '@mote/shared';
import { ConnectionError, type Connections } from './connections.js';
import {LocalRateLimit} from './local-rate-limits.js';
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const loginDeviceSchema = z.object({serverUrl:z.string().transform((v,ctx)=>{try{return connectionServerUrl(v);}catch{ctx.addIssue({code:'custom',message:'Invalid server URL'});return z.NEVER;}}),deviceId:z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/),deviceName:z.string().trim().min(1).max(128),platform:z.enum(['android','macos','windows','linux','other']),challenge:z.string().regex(/^[a-f0-9]{64}$/),durationMs:z.union([z.literal(0),z.literal(86400000),z.literal(604800000),z.literal(2592000000)]).default(2592000000)}).strict();
type Grant = Awaited<ReturnType<Connections['session']>>;
type Ticket = {parent:string|{serverUrl:string};deadline:number;expiresAt?:number;authorize:()=>void};
type Request = {input:z.infer<typeof loginDeviceSchema>;deadline:number;grant?:Grant;approval?:Promise<Grant>;authorize?:()=>void};
/** Short-lived authorization exchanges. Never put long-lived bearer credentials in links. */
export class LoginHandoffs {
  private closed=false;
  private readonly cleanupErrors:unknown[]=[];
  private assertOpen(){if(this.closed)throw new ConnectionError('connection_closed',503,'Authorization platform is unavailable');}
  private tickets = new Map<string,Ticket>();
  private requests = new Map<string,Request>();
  // Expiring request lookup may prune a request while its durable session is in flight.
  private readonly approvals=new Set<Promise<Grant>>();
  private readonly polls:LocalRateLimit;
  private readonly acknowledgements:LocalRateLimit;
  constructor(private connections:Connections,private clock=Date.now) {this.polls=new LocalRateLimit(60,clock);this.acknowledgements=new LocalRateLimit(10,clock);}
  private prune(){this.assertOpen();for(const [k,v] of this.tickets)if(v.deadline<=this.clock())this.tickets.delete(k);for(const [k,v] of this.requests)if(v.deadline<=this.clock())this.requests.delete(k);}
  ticket(parent:Ticket['parent'],authorize:()=>void,expiresAt?:number){
    authorize();this.prune();const code=randomBytes(32).toString('base64url');
    this.tickets.set(hash(code),{parent,authorize,deadline:this.clock()+60000,expiresAt});return {code};
  }
  exchange(raw:unknown){
    const {code}=z.object({code:secret}).strict().parse(raw);this.prune();const key=hash(code),ticket=this.tickets.get(key);
    if(!ticket)throw new ConnectionError('login_expired',410,'Login link expired');
    this.tickets.delete(key);
    if(ticket.expiresAt&&ticket.expiresAt<=this.clock())throw new ConnectionError('login_expired',410,'Login link expired');
    ticket.authorize();
    if(typeof ticket.parent==='string')return {token:ticket.parent,...(ticket.expiresAt?{expiresAt:ticket.expiresAt}:{})};
    return this.browserSession(ticket.parent.serverUrl,ticket);
  }
  private async browserSession(serverUrl:string,ticket:Ticket){
    const pending=(async()=>{
      const grant=await this.connections.session(serverUrl,'Web',undefined,30*86400000,ticket.expiresAt);
      try{
        this.assertOpen();ticket.authorize();
        const now=this.clock();
        if(ticket.deadline<=now||grant.expiresAt===undefined||grant.expiresAt<=now)throw new ConnectionError('login_expired',410,'Login link expired');
      }catch(error){await this.revokeFailedGrant(grant,error);}
      return grant;
    })();
    this.approvals.add(pending);
    try{
      const grant=await pending;
      // No explicit client deadline means sessionStorage, even though the
      // server still limits the lifetime of the credential.
      return {token:grant.token,...(ticket.expiresAt?{expiresAt:grant.expiresAt}:{})};
    }finally{this.approvals.delete(pending);}
  }
  private async revokeFailedGrant(grant:Grant,error:unknown):Promise<never>{
    try{await this.connections.revoke(grant.credentialId);}
    catch(cleanup){const failure=new AggregateError([error,cleanup],'Login approval and revocation failed',{cause:error});this.cleanupErrors.push(failure);throw failure;}
    throw error;
  }
  create(raw:unknown){this.prune();const input=loginDeviceSchema.parse(raw),id=randomBytes(32).toString('base64url');this.requests.set(hash(id),{input,deadline:this.clock()+10*60000});return {id};}
  private request(id:string){secret.parse(id);this.prune();const request=this.requests.get(hash(id));if(!request)throw new ConnectionError('login_expired',410,'Login request expired');return request;}
  detail(id:string){const r=this.request(id);return {deviceName:r.input.deviceName,platform:r.input.platform,serverUrl:r.input.serverUrl,expiresAt:r.deadline};}
  /** Withdraw only this pending request. A request that already produced a
   * grant is not revoked here: the client owns its normal logout path. */
  reject(id:string,authorize:()=>void){
    const r=this.request(id);authorize();
    if(r.grant||r.approval)throw new ConnectionError('login_already_approved',409,'Login already approved');
    this.requests.delete(hash(id));return {rejected:true};
  }
  async approve(id:string,authorize:()=>void){
    const r=this.request(id);authorize();if(r.grant)return {approved:true};
    const key=hash(id);
    r.approval??=(async()=>{const {serverUrl,deviceId,deviceName,platform,durationMs}=r.input;const grant=await this.connections.session(serverUrl,deviceName,{deviceId,deviceName,platform},durationMs);
      try{this.assertOpen();authorize();if(r.deadline<=this.clock()||this.requests.get(key)!==r)throw new ConnectionError('login_expired',410,'Login request expired');}
      catch(error){await this.revokeFailedGrant(grant,error);}
      r.grant=grant;r.authorize=()=>{const c=this.connections.authenticate('Bearer '+grant.token);if(!c)throw new ConnectionError('unauthorized',401,'Login revoked');this.connections.assertActive(c);};return grant;
    })();const approval=r.approval;this.approvals.add(approval);
    try{await approval;}catch(e){r.approval=undefined;throw e;}finally{this.approvals.delete(approval);}return {approved:true};
  }
  async close(){this.closed=true;this.polls.close();this.acknowledgements.close();const pending=[...this.approvals];this.tickets.clear();this.requests.clear();await Promise.allSettled(pending);if(this.cleanupErrors.length)throw new AggregateError(this.cleanupErrors,'Login handoff disposal failed');}
  poll(raw:unknown,ack=false){const {id,verifier}=z.object({id:secret,verifier:secret}).strict().parse(raw),r=this.request(id);
    if(hash(verifier)!==r.input.challenge)throw new ConnectionError('unauthorized',401,'Invalid login verifier');
    (ack?this.acknowledgements:this.polls).take(hash(id));
    if(ack){if(!r.grant)throw new ConnectionError('login_pending',409,'Login pending');this.requests.delete(hash(id));return {acknowledged:true};}
    r.authorize?.();return r.grant?{ready:true,...r.grant}:{ready:false};
  }
}
