import {lockEvidence} from './pg-evidence.js';
import {createHash} from 'node:crypto';
import type {HostScope} from './runtime-scope.js';
import {
  StateError, stateLimits,
  type StateCheckpoint, type StateLimits, type StateRecord, type StateStore, type StateValue, type StateWriteCondition,
} from '@mote/shared/plugin-contracts';
import type {EvidenceStore as Store} from './evidence-store.js';
import {sourceIdSchema,type SourceConnection} from '@mote/shared';
import {matchesSyncScope} from './sources.js';

type Row = {key: string; json: string; bytes: number; revision: number; updated_at: Date};
type Namespace = {readonly packageId: string; readonly installationId: string; readonly instanceId: string};

function bounded(input: StateLimits): StateLimits {
  const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
  if (!positive(input.keyBytes) || !positive(input.valueBytes) || !positive(input.namespaceBytes) ||
    !positive(input.namespaceRecords) || !positive(input.listDefault) || !positive(input.listMax) ||
    input.listDefault > input.listMax) throw new StateError('invalid_limit');
  return Object.freeze({...input});
}

/** One table in the existing vault. The trusted factory supplies the real
 * HostScope; ordinary code cannot choose a namespace, instance ID or SQL. */
export class InstanceState implements StateStore {
  private readonly namespace: Namespace;
  private readonly limits: StateLimits;

  constructor(private readonly store: Store, private readonly scope: HostScope, private readonly ownerCurrent:()=>void, limits: StateLimits = stateLimits, private readonly sourceKinds: readonly string[] = []) {
    this.namespace = Object.freeze({
      packageId: scope.identity.packageId,
      installationId: scope.identity.installationId,
      instanceId: scope.identity.instanceId,
    });
    this.limits = bounded(limits);
  }

  get(key: string, ...namespace: never[]): Promise<StateRecord | undefined> {
    return this.admit(async () => {
      this.rejectNamespace(namespace);
      this.key(key);
      const row = await this.row(key);
      return row ? this.record(row) : undefined;
    });
  }

  list(prefix = '', limit = this.limits.listDefault, ...namespace: never[]): Promise<readonly StateRecord[]> {
    return this.admit(async () => {
      this.rejectNamespace(namespace);
      this.prefix(prefix);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > this.limits.listMax) throw new StateError('invalid_limit');
      const rows = await this.rows();
      return rows.filter(row => String(row.key).startsWith(prefix)).slice(0, limit).map(row => this.record(row));
    });
  }

  async compareAndSet(key: string, expectedRevision: number | null, value: StateValue, condition?: StateWriteCondition, ...namespace: never[]): Promise<StateRecord> {
    this.current();
    this.rejectNamespace(namespace);
    // Keep the submitted cursor and source pin together. A plugin may reuse or
    // mutate either object as soon as this call returns its promise.
    let pin: StateWriteCondition | undefined;
    if (condition !== undefined) {
      if (!condition || typeof condition !== 'object' || Array.isArray(condition) ||
          !['sourceId,syncScopeVersion','sourceId,syncAccessVersion,syncScopeVersion'].includes(Object.keys(condition).sort().join(','))) throw new StateError('invalid_namespace');
      const {sourceId,syncScopeVersion,syncAccessVersion}=condition;
      if (!sourceIdSchema.safeParse(sourceId).success || !Number.isSafeInteger(syncScopeVersion) || syncScopeVersion < 0 ||
          (syncAccessVersion!==undefined&&(!Number.isSafeInteger(syncAccessVersion)||syncAccessVersion<0))) throw new StateError('invalid_condition');
      pin={sourceId,syncScopeVersion,syncAccessVersion:syncAccessVersion??0};
    }
    this.key(key);
    if (expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) throw new StateError('invalid_revision');
    const json=this.serialize(value);
    return this.admit(()=>this.write(key,expectedRevision,json,Buffer.byteLength(json),pin));
  }

  checkpoint(...namespace: never[]): Promise<StateCheckpoint> {
    return this.admit(async () => {
      this.rejectNamespace(namespace);
      const rows = await this.rows();
      const digest = createHash('sha256').update(JSON.stringify({
        namespace: this.namespace,
        records: rows.map(row => [row.key, row.revision, row.json]),
      })).digest('hex');
      return {
        digest,
        bytes: rows.reduce((sum, row) => sum + Number(row.bytes) + Buffer.byteLength(String(row.key)), 0),
        records: rows.length,
      };
    });
  }

  /** Trusted owner-only binding, never part of StateStore or given to native
   * code. The namespace comes from this real Host scope and the key is fixed. */
  bindCommit(key:string):(expectedRevision:number,value:StateValue)=>Promise<StateRecord> {
    this.key(key);
    return async (expectedRevision,value)=>{
      this.current();
      if(!this.store.db.inTransaction)throw new StateError('invalid_condition');
      if(!Number.isSafeInteger(expectedRevision)||expectedRevision<1)throw new StateError('invalid_revision');
      const json=this.serialize(value);
      return this.write(key,expectedRevision,json,Buffer.byteLength(json));
    };
  }

  private write(key:string, expectedRevision:number|null, json:string, bytes:number, condition?:StateWriteCondition):Promise<StateRecord>{
    const db=this.store.db, keyBytes=Buffer.byteLength(key);
    return db.transaction(async tx=>{
      await lockEvidence(tx,['plugin:state:'+this.nsKey()]);
      this.current();
      tx.assertAtCommit(()=>this.current());
      if(condition){
        const source=await tx.get<{config_json:SourceConnection}>(`SELECT config_json FROM sources
          WHERE id=$1 AND kind=ANY($2::text[]) AND enabled AND NOT excluded AND config_json->>'id'=id FOR SHARE`,
          [condition.sourceId,this.sourceKinds]);
        if(!source||!matchesSyncScope(source.config_json,condition.syncScopeVersion,condition.syncAccessVersion??0))throw new StateError('condition_failed');
      }
      const existing=await this.row(key);
      const usage=await tx.get<{bytes:number;records:number}>(`SELECT coalesce(sum((metadata_json->>'bytes')::integer+octet_length(content_text)),0) AS bytes,
         count(*) AS records FROM plugin_control_state WHERE kind='plugin_instance_state' AND item_id=$1`,[this.nsKey()]);
      if(!usage)throw new StateError('namespace_limit');
      const prior = existing ? Number(existing.bytes) + Buffer.byteLength(String(existing.key)) : 0;
      const namespaceDelta = keyBytes + bytes - prior;
      if (Number(usage.bytes) + namespaceDelta > this.limits.namespaceBytes || (!existing && Number(usage.records) >= this.limits.namespaceRecords)) {
        throw new StateError('namespace_limit');
      }
      if(expectedRevision===null&&existing)throw new StateError('conflict');
      if(expectedRevision!==null&&!existing)throw new StateError('not_found');
      if(existing&&existing.revision!==expectedRevision)throw new StateError('conflict');
      const revision=(expectedRevision??0)+1,now=new Date().toISOString();
      // Preserve serialized bytes and digest across JSONB key normalization.
      const result=await tx.run(`INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,created_at,updated_at)
        VALUES($1,$2,'plugin_instance_state',$3,$4,$5,$6,$6)
        ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,revision=excluded.revision,updated_at=excluded.updated_at
        WHERE plugin_control_state.kind='plugin_instance_state' AND plugin_control_state.revision=$7`,
        [this.rowId(key),this.nsKey(),String(revision),key,JSON.stringify({json,bytes}),now,expectedRevision===null?null:String(expectedRevision)]);
      if(!result.changes)throw new StateError('conflict');
      this.current();
      return {key,value:JSON.parse(json) as StateValue,revision,bytes,updatedAt:now};
    });
  }

  private nsKey(): string { return JSON.stringify([this.namespace.packageId, this.namespace.installationId, this.namespace.instanceId]); }
  private rowId(key: string): string { return `pis:${createHash('sha256').update(JSON.stringify([this.namespace.packageId, this.namespace.installationId, this.namespace.instanceId, key])).digest('hex')}`; }
  private rows(key?:string){
    return this.store.db.all<Row>(`SELECT content_text AS key,metadata_json->>'json' AS json,
      (metadata_json->>'bytes')::integer AS bytes,revision::bigint AS revision,updated_at FROM plugin_control_state
      WHERE item_id=$1 AND kind='plugin_instance_state' AND ($2::text IS NULL OR id=$2) ORDER BY content_text COLLATE "C"`,
      [this.nsKey(),key===undefined?null:this.rowId(key)]);
  }
  private async row(key:string){return (await this.rows(key))[0];}

  private record(row: Row): StateRecord {
    let value: StateValue;
    try { value = JSON.parse(String(row.json)) as StateValue; }
    catch { throw new StateError('invalid_value'); }
    return {key: String(row.key), value, revision: Number(row.revision), bytes: Number(row.bytes), updatedAt: row.updated_at.toISOString()};
  }

  private serialize(value: StateValue): string {
    let json: string | undefined;
    try {
      json = JSON.stringify(value, (_key, item) => {
        if (typeof item === 'number' && !Number.isFinite(item)) throw new StateError('invalid_value');
        return item;
      });
    } catch (error) {
      if (error instanceof StateError) throw error;
      throw new StateError('invalid_value');
    }
    if (typeof json !== 'string') throw new StateError('invalid_value');
    if (Buffer.byteLength(json) > this.limits.valueBytes) throw new StateError('value_too_large');
    return json;
  }

  /** The methods expose no namespace parameter; reject JS callers that append one
   * instead of silently ignoring an attempted namespace/instance override. */
  private rejectNamespace(namespace: readonly unknown[]) {
    if (namespace.length) throw new StateError('invalid_namespace');
  }

  private key(key: string) {
    if (typeof key !== 'string' || !key || Buffer.byteLength(key) > this.limits.keyBytes || key.includes('\0')) throw new StateError('invalid_key');
  }

  private prefix(prefix: string) {
    if (typeof prefix !== 'string' || Buffer.byteLength(prefix) > this.limits.keyBytes || prefix.includes('\0')) throw new StateError('invalid_key');
  }

  private current() {
    try { this.ownerCurrent();this.scope.assertCurrent(); }
    catch { throw new StateError('stale_scope'); }
  }

  private admit<T>(work: () => Promise<T>): Promise<T> {
    if (this.scope.signal.aborted) return Promise.reject(new StateError('stale_scope'));
    return this.scope.run(async () => { this.current();const value=await work();this.current();return {value}; }).then(result => {
      if (!result) throw new StateError('quiesced');
      return result.value;
    }, error => {
      if ((error as {code?: string})?.code === 'stale_scope') throw new StateError('stale_scope');
      throw error;
    });
  }
}

const joinedCommits=new WeakMap<StateStore,(key:string)=>(expectedRevision:number,value:StateValue)=>Promise<StateRecord>>();

/** Vault-owned storage root. The returned object has only the four public state
 * operations; neither its prototype nor own properties expose the backend,
 * namespace, HostScope or an atomic writer. */
export function createVaultInstanceState(store:Store,scope:HostScope,ownerCurrent:()=>void,limits:StateLimits=stateLimits,sourceKinds:readonly string[]=[]):StateStore {
  const state=new InstanceState(store,scope,ownerCurrent,limits,Object.freeze([...sourceKinds]));
  const facade:StateStore=Object.freeze({get:state.get.bind(state),list:state.list.bind(state),compareAndSet:state.compareAndSet.bind(state),checkpoint:state.checkpoint.bind(state)});
  joinedCommits.set(facade,state.bindCommit.bind(state));return facade;
}

/** Host-only fixed-key binding. Copies and lookalike state objects cannot acquire
 * it; the existing owner still checks its exact transaction, CAS and limits. */
export function bindInstanceStateCommit(state:StateStore,key:string):(expectedRevision:number,value:StateValue)=>Promise<StateRecord> {
  const bind=joinedCommits.get(state);if(!bind)throw new StateError('invalid_namespace');return bind(key);
}
