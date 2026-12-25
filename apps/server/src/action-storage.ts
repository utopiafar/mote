import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {parseStoredJson} from './private-storage.js';
import type {OwnerReceipt} from './owner-calendar-instructions.js';
import type {ExternalAdmission} from './external-calendar-actions.js';
import type {ActionProposal,ActionTarget,ExternalCalendarOrigin} from '@mote/shared';
import {ACTIONS_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {StoreError,type EvidenceStore} from './evidence-store.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,listEvidenceLinkTargets} from './evidence-links.js';
import {lockEvidence,recordActionChunkChangesForArtifacts} from './pg-evidence.js';
import {actionJobRevisionSql} from './operation-projection.js';
import {actionJobId} from './unified-storage.js';
import type {ExecutionState} from './execution-engine.js';

const externalKey=({connectionId,requestId}:ExternalCalendarOrigin)=>'external-calendar:'+connectionId+':'+requestId;
export const reviewDeviceIds=z.array(z.string().min(1).max(200)).max(100);
const authorizationSchema=z.object({revision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),reviewDeviceIds}).strict();
const inputColumns=`content_text AS key,item_id AS id,(metadata_json->>'offset')::int AS "offset",
  (metadata_json->>'length')::int AS length,metadata_json->>'fingerprint' AS fingerprint`;
export type ActionInput={key:string;id:string;offset:number;length:number;fingerprint:string};
type Admission={key:string;initial:{state:ExecutionState;attempts:number;availableAt:number}};
type ProposalPage={cursor:number;proposal:ActionProposal};
type DraftLink={kind:string;matterId?:string|null;id:string};
type Receipt={proposal:ActionProposal;revision:number};

/** Durable proposal authority, discovery cursors and extraction receipts.
 * All proposal mutations, including assistant links, use the same lock. */
export class ActionStorage {
  constructor(private readonly store:EvidenceStore){}
  write<T>(work:()=>Promise<T>,check?:()=>void){
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['actions:proposals']);
      if(check){check();tx.assertAtCommit(check);}
      return work();
    });
  }
  private async meta<T>(key:string,fallback:T):Promise<T>{
    const row=await this.store.db.get<{json:T}>('SELECT json FROM action_meta WHERE key=$1',[key]);
    return row?row.json:fallback;
  }
  private async setMeta(key:string,value:unknown){
    await this.store.db.run('INSERT INTO action_meta VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET json=excluded.json',[key,JSON.stringify(value)]);
  }
  assertSettingsAvailable(){
    // The private runtime file cannot participate in a rollback. Refuse
    // nested settings changes before revoking or granting any permission.
    if(this.store.db.inTransaction)throw new StoreError('Action settings are unavailable',503);
  }
  async reviewAuthorization(){
    return authorizationSchema.parse(await this.meta('review-devices',{revision:0,reviewDeviceIds:[]}));
  }
  async saveReviewAuthorization(devices:string[],expectedRevision:number){
    return this.write(async()=>{
      const previous=await this.reviewAuthorization();
      if(previous.revision!==expectedRevision)throw new StoreError('Action review authorization changed; refresh the settings',409);
      if(isDeepStrictEqual(previous.reviewDeviceIds,devices))return previous.revision;
      if(previous.revision===Number.MAX_SAFE_INTEGER)throw new StoreError('Action review authorization is unavailable',503);
      const next=authorizationSchema.parse({revision:previous.revision+1,reviewDeviceIds:devices});
      await this.setMeta('review-devices',next);
      await bumpProjectionRevision(this.store.db,ACTIONS_REVISION);
      return next.revision;
    });
  }
  async save(proposal:ActionProposal){
    proposal.updatedAt=new Date().toISOString();
    await this.store.db.run('INSERT INTO action_proposals(id,json) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET json=excluded.json',[proposal.id,proposal]);
    await bumpProjectionRevision(this.store.db,ACTIONS_REVISION);
    return proposal;
  }
  async acceptCurrent(proposal:ActionProposal,valid:()=>Promise<boolean>){
    if(!this.store.db.inTransaction)throw new StoreError('Current Action acceptance requires its admission transaction',409);
    return this.write(async()=>{
      if(await this.proposal(proposal.id)||!await valid())throw new StoreError('The current Action authorization is unavailable',409);
      return this.save(proposal);
    });
  }
  async proposal(id:string){
    return (await this.store.db.get<{json:ActionProposal}>('SELECT json FROM action_proposals WHERE id=$1',[id]))?.json;
  }
  async hasPendingChange(id:string,except?:string){
    return !!await this.store.db.get(`SELECT 1 FROM action_proposals WHERE json#>>'{related,actionId}'=$1
      AND id IS DISTINCT FROM $2 AND json->>'status' IN ('approved','executing','uncertain') LIMIT 1`,[id,except??null]);
  }
  async proposals(filter:{evidenceId:string}|{interrupted:true}|{recent:true}={recent:true}){
    const db=this.store.db;
    type Stored={json:ActionProposal};
    const rows='evidenceId' in filter?await db.all<Stored>(`SELECT p.json FROM action_proposals p
        WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(p.json->'evidence') e WHERE e->>'id'=$1
         OR e->>'id' IN (SELECT id FROM item_chunks WHERE item_id=$1 AND artifact_id IS NOT NULL))
        ORDER BY p.proposal_seq DESC LIMIT 21`,[filter.evidenceId])
      :'interrupted' in filter?await db.all<Stored>(`SELECT json FROM action_proposals WHERE json->>'status'='executing'
        AND json#>>'{target,executionLocation}'='central-connector'`)
      :await db.all<Stored>('SELECT json FROM action_proposals ORDER BY proposal_seq DESC LIMIT 200');
    return rows.map(row=>row.json);
  }
  async page(before:number){
    const rows=await this.store.db.all<ProposalPage>(`SELECT proposal_seq AS cursor,json AS proposal FROM action_proposals
      WHERE ($1::bigint=0 OR proposal_seq<$1) ORDER BY proposal_seq DESC LIMIT 21`,[before]);
    const total=Number((await this.store.db.get('SELECT COUNT(*) n FROM action_proposals'))!.n);
    return {rows,total};
  }
  catalog(before:number,{id,query}:{id?:string;query?:string}){
    return this.store.db.all<ProposalPage>(`SELECT proposal_seq AS cursor,json AS proposal FROM action_proposals
      WHERE json->>'kind'='calendar.create' AND ($1::bigint=0 OR proposal_seq<$1) AND ($2::text IS NULL OR id=$2)
        AND ($3::text IS NULL OR strpos(lower(concat_ws(' ',json#>>'{event,title}',json#>>'{event,description}',json->>'evidence')),lower($3))>0)
      ORDER BY proposal_seq DESC LIMIT 100`,[before,id??null,query??null]);
  }
  async targets(){
    return (await this.store.db.all<{json:ActionTarget}>('SELECT json FROM action_targets ORDER BY device_id')).map(row=>row.json);
  }
  async registerTarget(value:ActionTarget){
    await this.store.db.run('INSERT INTO action_targets VALUES($1,$2) ON CONFLICT(device_id) DO UPDATE SET json=excluded.json',[value.deviceId,value]);
    await bumpProjectionRevision(this.store.db,ACTIONS_REVISION);
    return value;
  }
  async messageRevision(){return (await this.meta('message-proposals',{revision:0})).revision;}
  async advanceMessages(){
    const revision=await this.messageRevision()+1;
    await this.setMeta('message-proposals',{revision});
  }
  async acceptMessage(operationId:string,expected:number,fingerprint:string,create:()=>ActionProposal):Promise<Receipt>{
    const key='message-command:'+operationId;
    const prior=await this.meta<{fingerprint:string;receipt:Receipt}|undefined>(key,undefined);
    if(prior){
      if(prior.fingerprint!==fingerprint)throw new StoreError('Message proposal operation identity conflicts with its original request',409);
      return prior.receipt;
    }
    if(await this.messageRevision()!==expected)throw new StoreError('Message proposals changed; refresh before retrying',409);
    const receipt={proposal:await this.save(create()),revision:expected+1};
    await this.setMeta('message-proposals',{revision:receipt.revision});
    await this.setMeta(key,{fingerprint,receipt});
    return receipt;
  }

  /** The origin check must not call Actions.get which in turn validates the origin. */
  async origin(id:string){
    const row=await this.store.db.get<{taskId:string;proposal:ActionProposal|null}>(`SELECT l.item_id AS "taskId",a.json AS proposal
      FROM assistant_control_state l LEFT JOIN action_proposals a ON a.id=l.content_text
      WHERE l.kind='assistant_action_link' AND l.content_text=$1 AND l.metadata_json->>'kind'!='todo.create'`,[id]);
    if(!row)return;
    const ids=await listEvidenceLinkTargets(this.store.db,EVIDENCE_LINK_OWNER.task,row.taskId,EVIDENCE_LINK_TARGET.item,EVIDENCE_LINK_ROLE.evidence);
    return {...row,ids};
  }
  async linkedDrafts(taskId:string){
    const rows=await this.store.db.all<{draft:number;id:string}>(`SELECT revision::int AS draft,content_text AS id FROM assistant_control_state
      WHERE kind='assistant_action_link' AND item_id=$1`,[taskId]);
    return new Map(rows.map(row=>[row.draft,row.id]));
  }
  async matterTasks(id:string){
    return (await this.store.db.all<{id:string}>(`SELECT DISTINCT item_id AS id FROM assistant_control_state
      WHERE kind='assistant_action_link' AND metadata_json->>'matter_id'=$1 ORDER BY item_id`,[id])).map(row=>row.id);
  }
  async originalIds(ids:string[]){
    const rows=await this.store.db.all<{id:string}>(`SELECT id FROM items WHERE id=ANY($1::text[])
      AND fingerprint IS NOT NULL AND deleted_at IS NULL`,[ids]);
    const current=new Set(rows.map(row=>row.id));
    return ids.filter(id=>current.has(id));
  }
  /** Validate the live task even for a replay. The draft, durable link and
   * authorized readback commit together or roll back together. */
  async linkDraft<T>(taskId:string,index:number,hash:string,prepare:()=>Promise<()=>Promise<DraftLink>>,read:()=>Promise<T>){
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['actions:proposals','assistant-action:'+taskId]);
      const create=await prepare(),key='aal:'+taskId+':'+index;
      const prior=await tx.get<{hash:string}>(`SELECT metadata_json->>'command_hash' AS hash
        FROM assistant_control_state WHERE id=$1 AND kind='assistant_action_link'`,[key]);
      if(prior){
        if(prior.hash!==hash)throw new StoreError('Assistant action command conflicts with its original request',409);
      }else{
        const link=await create(),at=new Date().toISOString();
        await tx.run(`INSERT INTO assistant_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
          VALUES($1,$2,'assistant_action_link',$3,$4,$5,true,$6,$6)`,
          [key,taskId,String(index),link.id,{matter_id:link.matterId,kind:link.kind,command_hash:hash},at]);
      }
      return read();
    });
  }

  /** Seed discovery once. On recovery jobs own execution state and retries. */
  async initialize(){
    await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['actions:discovery']);
      if(!await this.meta('chunksInitialized',false)){
        const artifacts=await tx.all<{artifact_id:string}>('SELECT DISTINCT artifact_id FROM item_chunks WHERE artifact_id IS NOT NULL');
        await recordActionChunkChangesForArtifacts(tx,artifacts.map(row=>row.artifact_id));
        await this.setMeta('chunksInitialized',true);
      }
    });
  }
  async *admissions(recover=false):AsyncGenerator<Admission>{
    const states:Record<string,ExecutionState>={pending:'waiting',running:'running',completed:'succeeded',failed:'failed',
      stale:'superseded',superseded:'superseded',cancelled:'cancelled',blocked:'blocked'};
    const size=recover?500:200;
    let cursor=0;
    do{
      const rows=await this.store.db.all<{work_seq:number;key:string;status:string;attempts:number}>(`SELECT work_seq,content_text AS key,
        revision AS status,coalesce((metadata_json->>'attempts')::integer,0) AS attempts FROM pipeline_work_queue
        WHERE kind='action_job' AND work_seq>$1
          AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.id='actions:'||pipeline_work_queue.content_text
          ${recover?`AND j.kind='actions.extract' AND j.operation_id='workflow:actions:'||pipeline_work_queue.content_text
            AND j.input=jsonb_build_object('jobKey',pipeline_work_queue.content_text) AND j.active
            AND pipeline_work_queue.revision=${actionJobRevisionSql}
            AND coalesce((pipeline_work_queue.metadata_json->>'attempts')::integer,0)=j.attempts
            AND EXISTS(SELECT FROM operation_parents p WHERE p.child_id=j.operation_id
              AND p.parent_id=coalesce((SELECT 'file:'||c.item_id FROM item_chunks c WHERE c.id=pipeline_work_queue.item_id),'capture:'||pipeline_work_queue.item_id)
              AND j.ancestors_json @> jsonb_build_array(jsonb_build_object('op',p.parent_id)))`:''})
        ORDER BY work_seq LIMIT $2`,[cursor,size]);
      for(const row of rows){
        yield {key:row.key,initial:{state:states[row.status]??'waiting',attempts:Number(row.attempts),availableAt:0}};
        cursor=Number(row.work_seq);
      }
      if(rows.length<size)break;
    }while(recover);
  }
  /** Do not advance either discovery cursor independently of the corresponding
   * inputs. Re-read both positions after taking the discovery lock. */
  async discover(plan:(id:string)=>Promise<ActionInput[]>){
    const db=this.store.db;
    const pending=await db.get<{originals:boolean;chunks:boolean}>(`SELECT
      EXISTS(SELECT 1 FROM changes WHERE seq>coalesce((SELECT (json::text)::bigint FROM action_meta WHERE key='cursor'),0)) AS originals,
      EXISTS(SELECT 1 FROM action_chunk_changes WHERE seq>coalesce((SELECT (json::text)::bigint FROM action_meta WHERE key='chunkCursor'),0)) AS chunks`);
    if(!pending||!pending.originals&&!pending.chunks)return;
    await db.transaction(async tx=>{
      await lockEvidence(tx,['actions:discovery']);
      const changes=pending.originals?await this.store.updates(await this.meta('cursor',0),200):undefined;
      const chunks=pending.chunks?await tx.all<{seq:number;id:string}>(
        'SELECT seq,id FROM action_chunk_changes WHERE seq>$1 ORDER BY seq LIMIT 200',[await this.meta('chunkCursor',0)]):[];
      const ids=new Set([...(changes?.items??[]).filter(r=>r.operation==='upsert').map(r=>r.id),...chunks.map(r=>r.id)]);
      const files=await tx.all<{id:string}>("SELECT item_id AS id FROM file_control_state WHERE id=ANY($1::text[]) AND kind='file_version'",
        [[...ids].map(id=>'fv:'+id)]);
      for(const file of files)ids.delete(file.id);
      for(const id of ids){
        const inputs=await plan(id);
        if(!inputs.length)continue;
        await tx.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
          SELECT i.id,$1,'action_job','pending',i.key,i.metadata,true,now(),now()
          FROM jsonb_to_recordset($2) AS i(id text,key text,metadata jsonb) ON CONFLICT DO NOTHING`,
          [id,JSON.stringify(inputs.map(({key,offset,length,fingerprint})=>({id:actionJobId(key),key,metadata:{offset,length,fingerprint,attempts:0}})))]);
      }
      if(changes?.items.length)await this.setMeta('cursor',changes.nextCursor);
      const last=chunks.at(-1);
      if(last){
        await this.setMeta('chunkCursor',Number(last.seq));
        await tx.run('DELETE FROM action_chunk_changes WHERE seq<=$1',[last.seq]);
      }
    });
  }
  async input(key:string){
    return this.store.db.get<ActionInput>(`SELECT ${inputColumns} FROM pipeline_work_queue WHERE id=$1 AND kind='action_job'`,[actionJobId(key)]);
  }
  async segment(id:string){
    return (await this.store.db.get<{id:string}>(`SELECT a.id FROM evidence_links e JOIN item_outputs a ON a.id=e.owner_id
      WHERE e.owner_type='ctx_artifact' AND e.target_type IN ('item','capture') AND e.role='input' AND e.target_id=$1
      AND a.kind='ctx_artifact' AND a.metadata_json->>'kind'='segment' AND a.metadata_json#>>'{metadata,complete}'='true' LIMIT 1`,[id]))?.id;
  }
  async alreadyAnalyzed(id:string,revision:string){
    return !!await this.store.db.get('SELECT 1 FROM action_semantic_checkpoints WHERE artifact_id=$1 AND revision=$2',[id,revision]);
  }
  async checkpoint(refs:readonly {id:string;revision:string}[]){
    if(refs.length)await this.store.db.run(`INSERT INTO action_semantic_checkpoints SELECT * FROM unnest($1::text[],$2::text[])
      ON CONFLICT(artifact_id) DO UPDATE SET revision=excluded.revision`,[refs.map(r=>r.id),refs.map(r=>r.revision)]);
  }
  async progress(){
    const db=this.store.db;
    const completed=await db.all<{status:string;count:number}>(`SELECT revision AS status,COUNT(*) count FROM pipeline_work_queue
      WHERE kind='action_job' AND revision IN ('completed','cancelled','stale') GROUP BY revision`);
    const active=await db.all<ActionInput&{status:string}>(`SELECT ${inputColumns},revision AS status FROM pipeline_work_queue
      WHERE kind='action_job' AND revision NOT IN ('completed','cancelled','stale')`);
    const failures=await db.all<{key:string;error:string;availableAt:number}>(`SELECT j.content_text AS key,e.error,e.available_at AS "availableAt" FROM jobs e
      JOIN pipeline_work_queue j ON j.kind='action_job' AND j.id='aj:'||(e.input->>'jobKey')
      WHERE e.kind='actions.extract' AND e.state IN ('failed','blocked') AND e.error IS NOT NULL ORDER BY e.updated_at DESC`);
    return {counts:new Map(completed.map(row=>[row.status,Number(row.count)])),active,failures};
  }

  proposedAfter(cursor:number){
    return this.store.db.all<{cursor:number;id:string}>(`SELECT proposal_seq AS cursor,id FROM action_proposals
      WHERE proposal_seq>$1 AND json->>'status'='proposed' ORDER BY proposal_seq LIMIT 50`,[cursor]);
  }
  async *approvedConnectors(){
    let cursor=0;
    for(;;){
      const rows=await this.store.db.all<{id:string;proposal_seq:number}>(`SELECT id,proposal_seq FROM action_proposals
        WHERE proposal_seq>$1 AND json->>'status'='approved'
        AND json#>>'{target,executionLocation}'='central-connector' ORDER BY proposal_seq LIMIT 20`,[cursor]);
      for(const row of rows){cursor=row.proposal_seq;yield row.id;}
      if(rows.length<20)return;
    }
  }
  // Receipt-only work can remain uncertain indefinitely. Reserve space for
  // it independently and resume after the last offered receipt on next poll.
  private readonly receiptCursor=new Map<string,number>();
  async nativeDeliveries<T>(channel:{connectionId:string}|{deviceId:string},select:(proposal:ActionProposal)=>Promise<T|undefined>){
    const managed='connectionId' in channel,key=managed?channel.connectionId:channel.deviceId,limit=managed?50:20;
    const predicate=managed?"json#>>'{managed,connectionId}'=$1":"json#>>'{target,deviceId}'=$1 AND json->'managed' IS NULL";
    const ready:T[]=[],receipts:T[]=[];
    for(const recovery of [true,false]){
      const items=recovery?receipts:ready,capacity=recovery?limit/2:limit-receipts.length;
      let cursor=recovery?this.receiptCursor.get(key)??0:0;
      let wrap=cursor>0;
      const states=recovery?(managed?['executing','uncertain']:['executing']):['approved'];
      while(items.length<capacity){
        const rows=await this.store.db.all<ProposalPage>(`SELECT json AS proposal,proposal_seq AS cursor FROM action_proposals
          WHERE ${predicate} AND proposal_seq>$2 AND json->>'status'=ANY($3::text[]) ORDER BY proposal_seq LIMIT $4`,
          [key,cursor,states,limit]);
        if(!rows.length&&wrap&&!items.length){cursor=0;wrap=false;continue;}
        for(const row of rows){
          cursor=row.cursor;
          const value=await select(row.proposal);
          if(value!==undefined)items.push(value);
          if(items.length>=capacity)break;
        }
        if(rows.length<limit&&cursor===rows.at(-1)?.cursor){cursor=0;break;}
        if(!rows.length){cursor=0;break;}
      }
      if(recovery){if(cursor)this.receiptCursor.set(key,cursor);else this.receiptCursor.delete(key);}
    }
    return [...ready,...receipts];
  }
  assertDispatchReady(){
    if(this.store.db.inTransaction)throw new StoreError('Connector execution requires a committed claim',409);
  }
  async ownerEvents(conversationId:string){
    const rows=await this.store.db.all<{json:ActionProposal}>(`SELECT p.json FROM action_proposals p
      WHERE p.json->>'kind'='calendar.create' AND p.json->>'status'='succeeded'
        AND p.json#>>'{ownerInstruction,conversationId}'=$1 AND p.json->>'resolution' IS NULL
        AND jsonb_array_length(p.json->'evidence')=0 AND NOT EXISTS(
          SELECT 1 FROM action_proposals c WHERE c.json#>>'{related,actionId}'=p.id
            AND c.json->>'status' IN ('approved','executing','uncertain'))
      ORDER BY p.proposal_seq DESC LIMIT 200`,[conversationId]);
    return rows.map(row=>row.json);
  }
  async ownerReceipt(messageId:string){
    const row=await this.meta<{private:string}|undefined>('owner-calendar:'+messageId,undefined);
    return row?parseStoredJson<OwnerReceipt>(row.private):undefined;
  }
  saveOwnerReceipt(receipt:OwnerReceipt){
    return this.setMeta('owner-calendar:'+receipt.messageId,{private:JSON.stringify(receipt)});
  }
  async acceptOwnerQuery<T>(work:()=>Promise<T>){
    if(!this.store.db.inTransaction)throw new StoreError('Owner Action acceptance requires the query commit transaction',409);
    return this.write(work);
  }
  async externalReceipt(origin:ExternalCalendarOrigin){
    const row=await this.meta<{private:string}|undefined>(externalKey(origin),undefined);
    return row?parseStoredJson<ExternalAdmission>(row.private):undefined;
  }
  async admitExternal<T>(origin:ExternalCalendarOrigin,record:ExternalAdmission,wake:(id:string)=>void,work:(prior?:ExternalAdmission)=>Promise<T>){
    return this.write(async()=>{
      const prior=await this.externalReceipt(origin);
      if(prior)return work(prior);
      await this.store.db.run('INSERT INTO action_meta VALUES($1,$2)',[externalKey(origin),{private:JSON.stringify(record)}]);
      const result=await work();
      this.store.db.afterCommit(()=>wake(record.actionId));
      return result;
    });
  }
}
