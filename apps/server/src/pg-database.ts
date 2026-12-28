import {AsyncLocalStorage} from 'node:async_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {Client, DatabaseError, Pool, TypeOverrides, escapeIdentifier, types, type PoolClient, type PoolConfig} from 'pg';
import {StoreError} from './store-error.js';

export type PgPoolConfig = PoolConfig;
export type PgWriteResult = {changes: number};
export type PgTransactionOptions = {
  isolation?: 'read committed' | 'repeatable read' | 'serializable';
  maxRetries?: number;
};
type Row = Record<string, unknown>;
type Result<T> = {rows: T[]; rowCount: number};
type Hook = () => void | Promise<void>;
type CommitCheck = AbortSignal | (() => void);

function checkBeforeCommit(check:CommitCheck){
  if(typeof check!=='function')return check.throwIfAborted();
  // TypeScript permits an async callback in a void slot. Never let its
  // pending result escape the synchronous interval before COMMIT.
  const result:unknown=check();
  if(result&&typeof (result as PromiseLike<unknown>).then==='function'){
    void Promise.resolve(result).catch(()=>{});
    throw new TypeError('Commit checks must be synchronous. Use beforeCommit for database validation.');
  }
}

function code(error: unknown) {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}
export function isUniqueViolation(error: unknown) { return code(error) === '23505'; }
export function isForeignKeyViolation(error: unknown) { return code(error) === '23503'; }
export function isSerializationOrDeadlock(error: unknown) {
  return code(error) === '40001' || code(error) === '40P01';
}
/** Only expose known SQLSTATEs. Driver details can include input values. */
export function pgFailureCode(error:unknown){
  if(error instanceof DatabaseError&&(isSerializationOrDeadlock(error)||error.code==='22P02'))return error.code;
}
export function normalizePgError(cause: unknown) {
  return code(cause) === '53100' ? new StoreError('PostgreSQL storage is full', 507, {cause}) : cause;
}

// Overrides are local to this pool. Preserve pg's Date and parsed JSON values.
function poolConfig(input: PgPoolConfig | string): PgPoolConfig {
  const config = typeof input === 'string' ? {connectionString: input} : input;
  const parsers = new TypeOverrides(config.types ?? types);
  parsers.setTypeParser(types.builtins.INT8, text => {
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : BigInt(text);
  });
  parsers.setTypeParser(types.builtins.TIMESTAMPTZ, types.getTypeParser(types.builtins.TIMESTAMPTZ));
  parsers.setTypeParser(types.builtins.JSONB, JSON.parse);
  return {...config, types: parsers};
}

async function execute<T>(target: Pool | PoolClient, sql: string, params?: readonly unknown[], name?: string): Promise<Result<T>> {
  try {
    // Only fixed-shape, frequently repeated reads opt into a per-backend
    // plan. Dynamic SQL and general queries stay unnamed.
    const result = name ? await target.query({name,text:sql,values:params && [...params]})
      : await target.query(sql, params && [...params]);
    // Simple protocol scripts (schema installation) return one result per command.
    const last = Array.isArray(result) ? result.at(-1) : result;
    return {rows: last?.rows ?? [], rowCount: last?.rowCount ?? 0};
  } catch (error) {
    throw normalizePgError(error);
  }
}

export abstract class PgExecutor {
  abstract query<T = Row>(sql: string, params?: readonly unknown[], name?: string): Promise<Result<T>>;

  async get<T = Row>(sql: string, params?: readonly unknown[]): Promise<T | undefined> {
    return (await this.query<T>(sql, params)).rows[0];
  }
  async all<T = Row>(sql: string, params?: readonly unknown[], name?: string): Promise<T[]> {
    return (await this.query<T>(sql, params, name)).rows;
  }
  async run(sql: string, params?: readonly unknown[]): Promise<PgWriteResult> {
    return {changes: (await this.query(sql, params)).rowCount};
  }
  async exec(sql: string): Promise<void> { await this.query(sql); }
}

// A savepoint owns a whole interval of the connection, including any awaits in
// its callback. Queue siblings on their parent so Promise.all cannot interleave
// a sibling write with ROLLBACK TO. Children have their own independent queue.
class Frame {
  readonly hooks: Hook[] = [];
  readonly flush = new Set<(db:PgDatabase)=>Promise<void>>();
  readonly journals = new Set<(db:PgDatabase)=>Promise<void>>();
  readonly projections = new Set<(db:PgDatabase)=>Promise<void>>();
  commitChecks?: Set<CommitCheck>;
  readonly staged = new Map<object,Map<unknown,unknown>>();
  private tail = Promise.resolve();
  private active = true;

  constructor(readonly client: PoolClient, readonly depth: number, readonly parent?: Frame) {}

  assertActive() {
    if (!this.active) throw new Error('PostgreSQL transaction has ended');
  }

  enqueue<T>(work: () => Promise<T>): Promise<T> {
    this.assertActive();
    const result = this.tail.then(work);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  async finish() {
    this.active = false;
    await this.tail;
  }
}

export class PgTransaction extends PgExecutor {
  constructor(private readonly current: () => Frame) { super(); }

  async query<T = Row>(sql: string, params?: readonly unknown[], name?: string): Promise<Result<T>> {
    const frame = this.current();
    return frame.enqueue(() => execute<T>(frame.client, sql, params, name));
  }

  afterCommit(hook: Hook): void { this.current().hooks.push(hook); }

  /** Recheck a synchronous, in-process lease after all staged work. */
  assertAtCommit(check: CommitCheck): void {
    (this.current().commitChecks ??= new Set()).add(check);
  }
}

function checkChannel(channel: string) {
  if (!channel || channel.includes('\0') || Buffer.byteLength(channel) > 63) {
    throw new TypeError('Invalid PostgreSQL channel name');
  }
}

export class PgDatabase extends PgExecutor {
  private readonly config: PgPoolConfig;
  private readonly pool: Pool;
  private readonly readers: Pool;
  private readonly disconnected = new WeakSet<PoolClient>();
  private readonly context = new AsyncLocalStorage<Frame>();
  private readonly listeners = new Set<() => Promise<void>>();
  private closing?: Promise<void>;

  constructor(config: PgPoolConfig | string) {
    super();
    this.config = poolConfig(config);
    this.pool = new Pool(this.config);
    // pg removes a failed idle connection before emitting this event.
    this.pool.on('error', error => process.emitWarning(error));
    // One lazy, serial session holds reentrant shared locks across streams.
    // It must never serve unrelated queries or consume the last worker slot.
    this.readers = new Pool({...this.config, max: 1, idleTimeoutMillis: 0});
    this.readers.on('remove', client => this.disconnected.add(client));
    this.readers.on('error', error => process.emitWarning(error));
  }

  // Advisory locks are database-local. Keep this session out of both pools,
  // and fail closed if PostgreSQL drops it while Central is running.
  async claimCentral(){
    const client=new Client(this.config);
    let ended=false;
    const release=async()=>{
      if(ended)return;
      ended=true;
      await client.end();
    };
    const lost=()=>{if(!ended)void this.close().catch(error=>process.emitWarning(error));};
    client.on('error',lost);
    client.on('end',lost);
    try{
      await client.connect();
      if(!(await client.query("SELECT pg_try_advisory_lock(hashtext('mote.central'),0) AS held")).rows[0].held)
        throw Object.assign(new StoreError('Central database already in use',409),{code:'MOTE_DATA_IN_USE'});
      return release;
    }catch(error){await release();throw error;}
  }

  async holdReadLock(key: string) {
    const session = await this.readers.connect();
    try {
      await session.query('SELECT pg_advisory_lock_shared(hashtextextended($1,9))', [key]);
    } catch (error) {
      session.release(true);
      throw error;
    }
    session.release();
    return {
      assertHeld: () => {
        if (this.disconnected.has(session)) throw new StoreError('Read connection interrupted', 503);
      },
      release: async () => {
        if (this.disconnected.has(session) || this.closing) return;
        const client = await this.readers.connect();
        try {
          // A replacement backend cannot own a previous session's locks.
          if (client === session) await client.query('SELECT pg_advisory_unlock_shared(hashtextextended($1,9))', [key]);
        } finally { client.release(); }
      },
    };
  }

  async query<T = Row>(sql: string, params?: readonly unknown[], name?: string): Promise<Result<T>> {
    const frame = this.context.getStore();
    return frame ? frame.enqueue(() => execute<T>(frame.client, sql, params, name)) : execute<T>(this.pool, sql, params, name);
  }

  /** Keep the backend checked out until both the scan and cancellation
   * finish, so a late signal cannot cancel the next borrower. */
  async cancellableGet<T>(sql: string, params: readonly unknown[], signal: AbortSignal): Promise<T | undefined> {
    signal.throwIfAborted();
    return this.transaction(async tx => {
      const backend = await tx.get<{pid: number}>('SELECT pg_backend_pid() AS pid');
      signal.throwIfAborted();
      const cancel = async () => {
        // Both scan slots might be using the last pool connections.
        const control = new Client({...this.config, connectionTimeoutMillis: 1000, query_timeout: 1000});
        try {
          await control.connect();
          await control.query('SELECT pg_cancel_backend($1)', [backend!.pid]);
        } finally {
          await control.end();
        }
      };
      let cancellation: Promise<void | {error: unknown}> | undefined;
      const abort = () => { cancellation = cancel().catch(error => ({error})); };
      signal.addEventListener('abort', abort, {once: true});
      try {
        const row = await tx.get<T>(sql, params);
        signal.throwIfAborted();
        return row;
      } catch (error) {
        if (code(error) === '57014') signal.throwIfAborted();
        throw error;
      } finally {
        signal.removeEventListener('abort', abort);
        const failure = await cancellation;
        if (failure) throw failure.error;
      }
    });
  }

  /** Finish domain writes and authority rechecks before taking the journal
   * sequence, then lock projection rows last, including across savepoints. */
  beforeCommit(write:(db:PgDatabase)=>Promise<void>,phase:'domain'|'journal'|'projection'='domain'){
    const frame=this.context.getStore();
    if(!frame)throw Error('No active transaction');
    frame.assertActive();
    (phase==='projection'?frame.projections:phase==='journal'?frame.journals:frame.flush).add(write);
  }

  /** Bind a synchronous authority check to the current write, including
   * any enclosing savepoint. Reads outside a transaction have no commit. */
  assertAtCommit(check:CommitCheck){
    const frame=this.context.getStore();
    if(!frame)return;
    frame.assertActive();
    (frame.commitChecks??=new Set()).add(check);
  }

  /** Dispatch only when the surrounding unit of work is durable. */
  afterCommit(hook: () => void): void {
    const frame = this.context.getStore();
    if (!frame) return hook();
    frame.assertActive();
    frame.hooks.push(hook);
  }

  /** An in-process cache must see its own pending writes without exposing
   * them to another request. Only released savepoints pass changes upwards. */
  cached<K,V>(cache:Map<K,V>,key:K):V|undefined{
    for(let frame=this.context.getStore();frame;frame=frame.parent){
      frame.assertActive();
      const values=frame.staged.get(cache);
      if(values?.has(key))return values.get(key) as V|undefined;
    }
    return cache.get(key);
  }

  stage<K,V>(cache:Map<K,V>,key:K,value:V|undefined,publish?:()=>void){
    const frame=this.context.getStore();
    if(!frame)return publish?.();
    frame.assertActive();
    let values=frame.staged.get(cache);
    if(!values){values=new Map();frame.staged.set(cache,values);}
    values.set(key,value);
    if(publish)frame.hooks.push(publish);
  }

  get inTransaction() { return !!this.context.getStore(); }

  private async invoke<T>(frame: Frame, fn: (tx: PgTransaction) => Promise<T>) {
    const tx = new PgTransaction(() => {
      frame.assertActive();
      // An outer handle used inside a child must respect the child's savepoint.
      const current = this.context.getStore();
      if (!current || current.client !== frame.client) throw new Error('Outside PostgreSQL transaction');
      current.assertActive();
      return current;
    });
    try {
      return await this.context.run(frame, fn, tx);
    } finally {
      await frame.finish();
    }
  }

  private async savepoint<T>(parent: Frame, fn: (tx: PgTransaction) => Promise<T>): Promise<T> {
    const child = new Frame(parent.client, parent.depth + 1,parent);
    const name = `sp_${child.depth}`;
    await execute(parent.client, `SAVEPOINT ${name}`);
    try {
      const value = await this.invoke(child, fn);
      await execute(parent.client, `RELEASE SAVEPOINT ${name}`);
      for(const [owner,changes] of child.staged){
        const merged=parent.staged.get(owner)??new Map();
        for(const [key,value] of changes)merged.set(key,value);
        parent.staged.set(owner,merged);
      }
      for(const write of child.flush)parent.flush.add(write);
      for(const write of child.journals)parent.journals.add(write);
      for(const write of child.projections)parent.projections.add(write);
      if (child.commitChecks) {
        const checks = parent.commitChecks ??= new Set();
        for (const check of child.commitChecks) checks.add(check);
      }
      parent.hooks.push(...child.hooks);
      return value;
    } catch (error) {
      await execute(parent.client, `ROLLBACK TO SAVEPOINT ${name}`);
      await execute(parent.client, `RELEASE SAVEPOINT ${name}`);
      throw error;
    }
  }

  private async attempt<T>(fn: (tx: PgTransaction) => Promise<T>, isolation: string) {
    const client = await this.pool.connect();
    const frame = new Frame(client, 0);
    let broken = false;
    const disconnected = () => { broken = true; };
    client.on('error', disconnected);
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      const value = await this.invoke(frame, async tx=>{
        const result=await fn(tx);
        for(const write of frame.flush)await write(this);
        for(const write of frame.journals)await write(this);
        for(const write of frame.projections)await write(this);
        return result;
      });
      if(this.closing)throw new StoreError('PostgreSQL database is closing',503);
      // No await between the last lease check and submitting COMMIT.
      if (frame.commitChecks) for (const check of frame.commitChecks) checkBeforeCommit(check);
      // A caught statement error leaves a failed transaction. PostgreSQL then
      // acknowledges COMMIT with ROLLBACK, which must never publish hooks.
      const result = await client.query('COMMIT');
      if (result.command !== 'COMMIT') throw new Error('PostgreSQL rolled back the transaction');
      return {value, hooks: frame.hooks};
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { broken = true; }
      throw error;
    } finally {
      client.off('error', disconnected);
      client.release(broken);
    }
  }

  async transaction<T>(fn: (tx: PgTransaction) => Promise<T>, options: PgTransactionOptions = {}): Promise<T> {
    const parent = this.context.getStore();
    if (parent) return parent.enqueue(() => this.savepoint(parent, fn));
    const {isolation = 'read committed', maxRetries = 3} = options;
    if (!['read committed', 'repeatable read', 'serializable'].includes(isolation)) {
      throw new TypeError('Invalid PostgreSQL isolation level');
    }
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) throw new RangeError('Invalid retry count');
    for (let retry = 0; ; retry++) {
      let committed;
      try {
        committed = await this.attempt(fn, isolation);
      } catch (error) {
        if (!isSerializationOrDeadlock(error) || retry >= maxRetries) throw normalizePgError(error);
        await delay(Math.min(250, 5 * 2 ** retry) * (0.5 + Math.random() / 2));
        continue;
      }
      // Release before callbacks (even a one-connection pool can serve them).
      // A hook failure must never cause a committed transaction to run again.
      const failures: unknown[] = [];
      for (const hook of committed.hooks) {
        try { await hook(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, 'PostgreSQL afterCommit hook failed');
      return committed.value;
    }
  }

  async listen(channel: string, onPayload: (payload: string) => void): Promise<() => Promise<void>> {
    checkChannel(channel);
    if (this.closing) throw new Error('PostgreSQL database is closed');
    const client = new Client(this.config);
    let ending: Promise<void> | undefined;
    const stop = () => {
      this.listeners.delete(stop);
      return ending ??= client.end();
    };
    this.listeners.add(stop);
    client.on('notification', message => {
      // A listener created inside a transaction can outlive that connection.
      if (!ending && message.channel === channel) this.context.exit(() => onPayload(message.payload ?? ''));
    });
    client.on('error', error => {
      if (!ending) process.emitWarning(error);
      void stop();
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${escapeIdentifier(channel)}`);
      return stop;
    } catch (error) {
      await stop();
      throw normalizePgError(error);
    }
  }

  close(): Promise<void> {
    return this.closing ??= Promise.all([this.pool.end(), this.readers.end(), ...Array.from(this.listeners, stop => stop())]).then(() => {});
  }
}

/** Returns the inclusive high end of the allocated range. Unlike nextval(),
 * the row lock orders commits and a rollback returns the whole range. */
export async function allocateSequence(tx: PgTransaction | PgDatabase, stream: string, count = 1): Promise<number> {
  if (tx instanceof PgDatabase && !tx.inTransaction) throw new Error('Sequence allocation requires an active transaction');
  if (!Number.isSafeInteger(count) || count < 1) throw new RangeError('Invalid sequence count');
  const increment = () => tx.get<{value: number}>(
    'UPDATE change_sequences SET value = value + $2 WHERE name = $1 RETURNING value', [stream, count],
  );
  let row = await increment();
  if (!row) {
    await tx.run('INSERT INTO change_sequences(name) VALUES ($1) ON CONFLICT DO NOTHING', [stream]);
    row = await increment();
  }
  if (!row || !Number.isSafeInteger(row.value)) throw new RangeError('Invalid PostgreSQL sequence value');
  return row.value;
}

export async function notify(txOrDb: PgExecutor, channel: string, payload: string): Promise<void> {
  checkChannel(channel);
  await txOrDb.query('SELECT pg_notify($1, $2)', [channel, payload]);
}
