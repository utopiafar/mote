import {evidenceDependenciesSchema,type QueryResult} from '@mote/shared';
import {retainedConversationResult} from './conversation-retention.js';
import {recordConversationLifecycleEvent} from './memory-lifecycle-events.js';
import {moteText} from './i18n.js';
import type {PgDatabase} from './pg-database.js';
import {bumpProjectionRevision} from './projection-revisions.js';
import {StoreError} from './store-error.js';

type SavedTurn={
  id:string;conversation_id:string;
  json:{status:string;result:QueryResult;historyEvidenceDependencies?:unknown};
};

/** The receipt must prove that only current published cards informed the answer.
 * An absent or incomplete disclosure never qualifies for the disposal exception. */
async function cardOnly(db:PgDatabase,turn:SavedTurn['json'],retained:Readonly<Record<string,string>>){
  const direct=evidenceDependenciesSchema.safeParse(turn.result.originalEvidenceDependencies);
  const history=evidenceDependenciesSchema.safeParse(turn.historyEvidenceDependencies);
  if(turn.status!=='completed'||turn.result.citations?.length||turn.result.imageReadReceipts?.length||
    !direct.success||!direct.data.complete||direct.data.ids.length||
    !history.success||!history.data.complete||!history.data.ids.length)return false;
  const ids=[...new Set(history.data.ids)];
  const cards=await db.all<{id:string;fingerprint:string|null}>(`SELECT id,fingerprint FROM memories
    WHERE id=ANY($1) AND status='published' AND superseded_by IS NULL ORDER BY id FOR SHARE`,[ids]);
  return cards.length===ids.length&&cards.some(r=>r.fingerprint&&r.fingerprint===retained[r.id]);
}

/** Ordinary retirement keeps prose and drops free-form tool inputs. Explicit forget
 * also erases derived prose, incomplete disclosures and uncited inherited reads. */
export async function invalidateEvidenceHistory(db:PgDatabase,ids:readonly string[]|undefined,
    mode:boolean|'retired',retained?:Readonly<Record<string,string>>){
  if(ids&&!ids.length)return;
  if(!db.inTransaction)throw new StoreError('History invalidation requires a transaction');
  if(mode==='retired'&&!ids)throw new StoreError('Ordinary retirement requires exact evidence IDs');
  const values=[ids??null];
  const affects=(body:string,unknownLineage=mode===true)=>`($1::text[] IS NULL OR (${body}#>'{evidenceDependencies,ids}') ?| $1
    OR (${body}#>'{originalEvidenceDependencies,ids}') ?| $1
    OR EXISTS(SELECT FROM jsonb_array_elements(${body}->'citations') c WHERE c->>'id'=ANY($1))
    ${unknownLineage?`OR (${body}#>'{evidenceDependencies,complete}') IS DISTINCT FROM 'true'::jsonb
      OR (${body}#>'{evidenceDependencies,version}') IS DISTINCT FROM '1'::jsonb`:''})`;
  // Ordinary removal cannot rule out an uncited read on legacy turns.
  // Preserve their answers as stale. Revisions still target known edges.
  const affected=await db.all<SavedTurn>(`SELECT id,conversation_id,json FROM conversation_turns
    WHERE json->>'evidenceDeleted' IS DISTINCT FROM 'true' AND jsonb_typeof(json->'result')='object'
      AND (${affects("(json->'result')",mode!==false)} OR json#>'{historyEvidenceDependencies,ids}' ?| $1 OR
        EXISTS(SELECT FROM conversation_retired_turn_roots r WHERE r.turn_id=conversation_turns.id AND r.evidence_id=ANY($1)))
    ORDER BY id FOR UPDATE`,values);
  const changed=new Set<string>();
  for(const turn of affected){
    if(mode&&retained&&await cardOnly(db,turn.json,retained))continue;
    if(mode===true){
      const result={answer:moteText("原始资料已删除或到期，这条历史回答已清除。你可以继续提问，重新检索现有资料。"),
        citations:[],trace:[],runId:turn.json.result.runId??''};
      await db.run(`UPDATE conversation_turns SET json=(json-ARRAY['evidenceStale','evidenceUnavailable','historyEvidenceDependencies'])
        ||jsonb_build_object('evidenceDeleted',true,'result',$2::jsonb) WHERE id=$1`,[turn.id,result]);
      await db.run('DELETE FROM conversation_retired_turn_roots WHERE turn_id=$1',[turn.id]);
    }else if(mode==='retired'){
      const result=retainedConversationResult(turn.json.result);
      await db.run(`UPDATE conversation_turns SET json=json||jsonb_build_object('evidenceStale',true,
        'evidenceUnavailable',true,'result',$2::jsonb) WHERE id=$1`,[turn.id,result]);
    }else await db.run(`UPDATE conversation_turns SET json=json||'{"evidenceStale":true}' WHERE id=$1`,[turn.id]);
    changed.add(turn.conversation_id);
  }
  if(mode===true){
    await db.run('DELETE FROM conversation_retired_roots WHERE $1::text[] IS NULL OR id=ANY($1)',values);
    await db.run(`DELETE FROM insights WHERE ${affects('json')}`,values);
  }
  if(mode===true||ids===undefined){
    await db.run(`DELETE FROM runtime_state WHERE key LIKE 'wm:%'
      AND CASE WHEN value IS JSON OBJECT THEN ${affects('(value::jsonb)')} ELSE true END`,values);
  }
  await db.run(`UPDATE query_runs SET json=jsonb_set(json,'{events}',coalesce((
    SELECT jsonb_agg(e-'message' ORDER BY n) FROM jsonb_array_elements(json->'events') WITH ORDINALITY ev(e,n)
    ),'[]')) WHERE jsonb_typeof(json->'events')='array' AND ${affects('json')}`,values);
  for(const id of [...changed].sort()){
    await db.run(`UPDATE conversations SET json=json||jsonb_build_object('revision',coalesce((json->>'revision')::bigint,0)+1),
      updated_at=now() WHERE id=$1`,[id]);
    await recordConversationLifecycleEvent(db,id);
  }
  if(changed.size)await bumpProjectionRevision(db,'assistant');
}

type InsightRow={id:string;created_at:Date;json:Record<string,unknown>};
export function insightRecord(row:InsightRow){
  return {...row.json,id:row.id,createdAt:row.created_at.toISOString()};
}

export async function readInsights(db:PgDatabase,limit:number,revision:number,position?:{at:string;id:string;revision:number}){
  if(position&&position.revision!==revision)throw new StoreError('Insight history changed, restart browsing',409);
  const rows=await db.all<InsightRow>(`SELECT id,created_at,json FROM insights
    WHERE ($1::timestamptz IS NULL OR (created_at,id)<($1,$2)) ORDER BY created_at DESC,id DESC LIMIT $3`,
    [position?.at,position?.id,limit+1]);
  const items=rows.slice(0,limit).map(insightRecord),last=items.at(-1);
  return {items,nextCursor:rows.length>limit&&last?
    Buffer.from(JSON.stringify({at:last.createdAt,id:last.id,revision})).toString('base64url'):null};
}
