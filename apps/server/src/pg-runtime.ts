import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {execFile, execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {
  accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync,
  realpathSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from 'node:fs';
import {userInfo} from 'node:os';
import {delimiter, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {Client, escapeIdentifier} from 'pg';
import {normalizePgError, type PgPoolConfig} from './pg-database.js';
import {StoreError} from './store-error.js';
import {externalRestoreGuard,installTrigram} from './pg-schema.js';

const run = promisify(execFile);
// Wait for the utility to exit before tearing down its cluster or files.
async function utility(path:string,args:string[],env:NodeJS.ProcessEnv,signal?:AbortSignal){
  signal?.throwIfAborted();
  const child=run(path,args,{env});
  const cancel=()=>child.child.kill('SIGTERM');
  signal?.addEventListener('abort',cancel,{once:true});
  try{await child;}finally{signal?.removeEventListener('abort',cancel);signal?.throwIfAborted();}
}
const port = 5432;
const serverRoot = fileURLToPath(new URL('../', import.meta.url));

export function resolvePostgresBinaries(explicitBinDir?: string, requiredMajor?: string) {
  const dirs = [
    explicitBinDir, process.env.MOTE_PG_BIN_DIR,
    resolve(serverRoot, '../../vendor/postgres/bin'), join(serverRoot, 'vendor/postgres/bin'),
    '/opt/homebrew/opt/postgresql@18/bin', '/opt/homebrew/opt/postgresql@17/bin',
    '/usr/local/opt/postgresql@18/bin', '/usr/local/opt/postgresql@17/bin',
    '/usr/lib/postgresql/18/bin', '/usr/lib/postgresql/17/bin',
    ...(process.env.PATH ?? '').split(delimiter),
  ];
  for (const dir of new Set(dirs)) {
    if (!dir) continue;
    const binDir = resolve(dir);
    const tools = {
      postgres: join(binDir, 'postgres'), initdb: join(binDir, 'initdb'),
      pgCtl: join(binDir, 'pg_ctl'), pgIsReady: join(binDir, 'pg_isready'),
      pgDump: join(binDir, 'pg_dump'), pgRestore: join(binDir, 'pg_restore'), psql: join(binDir, 'psql'),
    };
    try {
      for (const path of Object.values(tools)) accessSync(path, constants.X_OK);
      const output = execFileSync(tools.postgres, ['--version'], {encoding: 'utf8', timeout: 5000});
      const version = output.match(/PostgreSQL\)\s+(\d+(?:\.\d+)*)/)?.[1];
      if (version && parseInt(version, 10) >= 17 && (requiredMajor===undefined || version.split('.')[0]===requiredMajor)) return {binDir, ...tools, version};
    } catch { /* Try the next complete distribution. */ }
  }
  throw Object.assign(new StoreError('PostgreSQL binaries unavailable. Install PostgreSQL '+(requiredMajor??'18')+' or set MOTE_PG_BIN_DIR.', 503), {code:'MOTE_PG_TOOLS_REQUIRED'});
}

export type ManagedPostgresOptions = {
  dataDir: string;
  databaseName?: string;
  databaseUrl?: string;
  binDir?: string;
  fastTestMode?: boolean;
  /** A lexical restore must stay portable even on a vector-capable host. */
  installVector?: boolean;
  sharedBuffers?: string;
  maxConnections?: number;
};

function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}

function privateDirectory(path: string) {
  try { mkdirSync(path, {mode: 0o700}); } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
  }
  // A predictable name under /tmp must never follow a pre-planted symlink.
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    throw new StoreError('Managed PostgreSQL requires a private, owner-only directory (0700)', 409);
  }
}

function removeEmptySocketDir(path: string) {
  try { rmdirSync(path); } catch (error) {
    if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTEMPTY')) throw error;
  }
}

// PGHOSTADDR, PGSERVICE, etc. must not redirect private libpq commands to TCP.
function localEnv() {
  // With no inherited locale (LaunchAgents), macOS locale discovery can start
  // threads before the postmaster forks. initdb sets the database CTYPE separately.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG') && !key.startsWith('MOTE_')));
  return {...env, LC_ALL: 'C'};
}

async function withClient<T>(config: PgPoolConfig, fn: (client: Client) => Promise<T>) {
  const client = new Client({connectionTimeoutMillis: 5000, ...config});
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function createDatabase(config: PgPoolConfig, name: string) {
  await withClient(config, async client => {
    if ((await client.query('SELECT 1 FROM pg_database WHERE datname=$1', [name])).rowCount) return;
    try {
      await client.query(`CREATE DATABASE ${escapeIdentifier(name)}`);
    } catch (error) {
      if (!hasCode(error, '42P04')) throw error;
    }
  });
}

async function installExtensions(client: Client,vector=true) {
  await installTrigram(sql=>client.query(sql));
  if(!vector)return false;
  try {
    await client.query('CREATE EXTENSION IF NOT EXISTS vector');
    return true;
  } catch (error) {
    // Missing extension files or insufficient extension privileges are optional.
    if (['0A000', '58P01', '42501'].some(code => hasCode(error, code))) return false;
    throw error;
  }
}

type Postmaster = {pid: number; started: string};

export class ManagedPostgresRuntime {
  readonly dataDir: string;
  readonly databaseName: string;
  readonly databaseUrl?: string;
  hasPgVector = false;
  private tools?: ReturnType<typeof resolvePostgresBinaries>;
  private master?: Postmaster;
  private socketCreated = false;
  private monitor?: NodeJS.Timeout;
  private lifecycle = Promise.resolve();

  constructor(private readonly options: ManagedPostgresOptions) {
    this.dataDir = resolve(options.dataDir);
    if(options.databaseUrl){
      // Bind node-postgres and offline libpq tools to the same explicit endpoint.
      const url=URL.parse(options.databaseUrl);
      if(!url||!['postgres:', 'postgresql:'].includes(url.protocol)||!/^\/[^/]+$/.test(url.pathname)||url.hash||
        ['database','dbname','hostaddr','service'].some(key=>url.searchParams.has(key))||
        !(url.hostname||url.searchParams.get('host')?.trim())||
        url.searchParams.getAll('host').length+Number(!!url.hostname)!==1||
        url.searchParams.getAll('port').length+Number(!!url.port)>1)
        throw new TypeError('Invalid PostgreSQL database URL');
      const port=url.searchParams.get('port')??(url.port||'5432');
      if(!/^\d+$/.test(port)||Number(port)<1||Number(port)>65535)throw new TypeError('Invalid PostgreSQL database port');
      if(!url.port&&!url.searchParams.has('port'))url.searchParams.set('port',port);
      this.databaseUrl=url.href;
    }
    this.databaseName = this.databaseUrl
      ? new Client(this.databaseUrl).database!
      : options.databaseName ?? 'mote';
    // libpq treats a -d argument containing '=' or a URI as a new connection.
    if (!this.databaseName || this.databaseName.includes('\0') || Buffer.byteLength(this.databaseName) > 63 ||
        (!this.databaseUrl && /^(postgres|postgresql):\/\/|=/.test(this.databaseName))) {
      throw new TypeError('Invalid PostgreSQL database name');
    }
  }

  get binaries() {
    if (this.tools) return this.tools;
    const path=join(this.pgdata,'PG_VERSION');
    let major:string|undefined;
    if (!this.databaseUrl && lstatSync(this.pgdata,{throwIfNoEntry:false})?.isDirectory()) {
      const version=lstatSync(path,{throwIfNoEntry:false});
      if (version) {
        if (!version.isFile() || version.size>16) throw new StoreError('Invalid PostgreSQL version file',409);
        major=readFileSync(path,'utf8').trim();
        if (!/^\d+$/.test(major)) throw new StoreError('Invalid PostgreSQL major version',409);
      }
    }
    return this.tools=resolvePostgresBinaries(this.options.binDir,major);
  }
  private localUser = 'mote';
  get pgdata() { return join(this.dataDir, 'pgdata'); }

  get socketDir() {
    const hash = createHash('sha256').update(realpathSync(this.dataDir)).digest('hex').slice(0, 16);
    const path = `/tmp/mote-pg-${hash}`;
    if (Buffer.byteLength(join(path, `.s.PGSQL.${port}`)) >= 80) throw new RangeError('PostgreSQL socket path too long');
    return path;
  }

  get poolConfig(): PgPoolConfig {
    return this.databaseUrl ? {connectionString: this.databaseUrl} : {
      host: this.socketDir, port, database: this.databaseName, user: this.localUser, ssl: false,
    };
  }

  private settings() {
    const {fastTestMode, sharedBuffers = fastTestMode ? '16MB' : '64MB', maxConnections = 48} = this.options;
    if (!/^[1-9]\d*(?:kB|MB|GB)$/.test(sharedBuffers)) throw new TypeError('Invalid shared_buffers');
    if (!Number.isSafeInteger(maxConnections) || maxConnections < 1) throw new TypeError('Invalid max_connections');
    return [
      '# Managed by Mote',
      "listen_addresses = ''",
      `port = ${port}`,
      `unix_socket_directories = '${this.socketDir}'`,
      'unix_socket_permissions = 0700',
      `max_connections = ${maxConnections}`,
      ...(maxConnections <= 3 ? ['superuser_reserved_connections = 0'] : []),
      `shared_buffers = '${sharedBuffers}'`,
      "timezone = 'UTC'",
      'log_min_messages = warning',
      ...(fastTestMode ? ['fsync = off', 'synchronous_commit = off', 'full_page_writes = off'] : []),
    ].join('\n') + '\n';
  }

  private postmaster(): Postmaster | undefined {
    const file = join(this.pgdata, 'postmaster.pid');
    if (!existsSync(file)) return;
    const [raw, dir, started, serverPort, socket] = readFileSync(file, 'utf8').split('\n');
    const pid = Number(raw);
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new StoreError('Invalid PostgreSQL PID file', 409);
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (hasCode(error, 'ESRCH')) return; // PostgreSQL verifies and recovers stale locks itself.
      throw error;
    }
    if (!started || realpathSync(dir) !== realpathSync(this.pgdata) || serverPort !== String(port) || socket !== this.socketDir) {
      throw new StoreError('PostgreSQL PID file belongs to another process or cluster', 409);
    }
    const lock = readFileSync(join(socket, `.s.PGSQL.${port}.lock`), 'utf8').split('\n');
    if (lock[0] !== raw || lock[1] !== dir || lock[2] !== started) {
      throw new StoreError('PostgreSQL socket and data directory have different owners', 409);
    }
    return {pid, started};
  }

  private async readyOnSocket(timeout=5000) {
    try {
      await run(this.binaries.pgIsReady, [
        '-h', this.socketDir, '-p', String(port), '-U', this.localUser, '-d', 'postgres', '-t', '3',
      ], {env: localEnv(), timeout});
      return true;
    } catch { return false; }
  }

  async isReady(): Promise<boolean> {
    try {
      if (this.databaseUrl) return await withClient(this.poolConfig, async client => {
        await client.query('SELECT 1');
        return true;
      });
      return this.ownsPostmaster() && await this.readyOnSocket();
    } catch { return false; }
  }

  private ownsPostmaster() {
    if (!this.master) return false;
    const current = this.postmaster();
    return current?.pid === this.master.pid && current.started === this.master.started;
  }

  private async initialize() {
    // pg_trgm needs a Unicode LC_CTYPE to recognize Chinese word characters.
    // Keep bytewise ordering and diagnostics stable across host locales.
    for (const locale of ['en_US.UTF-8', 'C.UTF-8', 'C']) {
      try {
        await run(this.binaries.initdb, [
          '-D', this.pgdata, '-E', 'UTF8', '--locale=C', '--lc-ctype=' + locale,
          '--auth-local=trust', '--auth-host=reject', '-U', this.localUser,
          ...(this.options.fastTestMode ? ['--no-sync'] : []),
        ], {env: localEnv()});
        chmodSync(this.pgdata, 0o700);
        return;
      } catch (error) {
        if (locale === 'C' || !/invalid locale/i.test(String(error))) throw error;
      }
    }
  }

  assertCleanStart() {
    const legacy = ['mote.sqlite', 'mote.sqlite-wal', 'mote.sqlite-shm', 'mote.sqlite-journal'];
    if (legacy.some(name => lstatSync(join(this.dataDir, name), {throwIfNoEntry: false}))) {
      throw Object.assign(new StoreError(
        'Mote Epoch 8 uses PostgreSQL with a clean start. Existing SQLite data in this directory was preserved untouched; use a new data directory or archive old SQLite files first.', 409,
      ), {code: 'MOTE_EPOCH8_SQLITE_ARCHIVE_REQUIRED'});
    }
  }

  private async startLocal(existingOnly = false) {
    // Inspect directory entries before any mkdir/chmod or postmaster start.
    // A dangling sidecar is also evidence of a previous archive.
    const base = lstatSync(this.dataDir, {throwIfNoEntry: false});
    if (base && (!base.isDirectory() || base.uid !== process.getuid?.())) {
      throw new StoreError('Managed PostgreSQL requires an owned directory', 409);
    }
    if(existingOnly && (!lstatSync(join(this.pgdata,'PG_VERSION'),{throwIfNoEntry:false})?.isFile() || this.postmaster()))
      throw new StoreError('Backup requires an existing, stopped PostgreSQL vault',409);
    const {pgCtl} = this.binaries;
    mkdirSync(this.dataDir, {recursive: true, mode: 0o700});
    const settings = this.settings();
    privateDirectory(this.pgdata);
    privateDirectory(this.socketDir);
    this.socketCreated = true;
    const existing = this.postmaster();
    if (existing) {
      if(existingOnly)throw new StoreError('Stop PostgreSQL before backup',409);
      if (!await this.readyOnSocket()) throw new StoreError('Managed PostgreSQL is running but unavailable', 503);
      this.master = existing;
    } else {
      if (!existsSync(join(this.pgdata, 'PG_VERSION'))) await this.initialize();
      const config = join(this.pgdata, 'postgresql.auto.conf');
      const temp = `${config}.${randomUUID()}`;
      writeFileSync(temp, settings, {flag: 'wx', mode: 0o600});
      renameSync(temp, config);
      const stale=existsSync(join(this.pgdata,'postmaster.pid'));
      const deadline=performance.now()+30_000;
      await run(pgCtl, [
        '-D', this.pgdata, '-l', join(this.pgdata, 'postgres.log'), '-w', '-t', '30', 'start',
      ], {env: localEnv()});
      // A replacement container can reuse the previous PID within seconds.
      // pg_ctl -w may then accept the old ready marker before postgres has
      // replaced it. Leave the socket directory intact for crash recovery.
      if(stale){
        for(;;){
          const remaining=Math.floor(deadline-performance.now());
          if(remaining<=0)throw new StoreError('Managed PostgreSQL did not become ready',503);
          if(await this.readyOnSocket(Math.min(remaining,5000)))break;
          await delay(Math.min(50,remaining));
        }
      }
      this.master = this.postmaster();
      if (!this.master || (!stale&&!await this.readyOnSocket())) throw new StoreError('Managed PostgreSQL did not become ready', 503);
    }
    // The filesystem owner may change during an offline volume migration.
    // Pre-upgrade clusters used the OS login (node in the original image).
    // Only accept the bootstrap role on this owned private socket. Keep its
    // name for pg_dump/psql as well, without altering roles during backup.
    const admin = {...this.poolConfig, database: 'postgres'};
    for(const user of new Set(['mote',userInfo().username,'node'])){
      try{
        await withClient({...admin,user}, async client => {
          const {rows:[config]}=await client.query(`SELECT current_setting('data_directory') AS dir,
            current_setting('listen_addresses') AS addresses, current_setting('unix_socket_permissions') AS permissions,
            current_user::regrole::oid=10 AS bootstrap`);
          if(realpathSync(config.dir)!==realpathSync(this.pgdata)||config.addresses!==''||config.permissions!=='0700')
            throw new StoreError('Managed PostgreSQL must use only its private socket',409);
          if(!config.bootstrap)throw new StoreError('Managed PostgreSQL requires its original cluster owner',409);
        });
        this.localUser=user;
        break;
      }catch(error){
        if(!hasCode(error,'28000'))throw error;
        if(user==='node')throw new StoreError('Restart under the original PostgreSQL owner and use portable backup to migrate',409);
      }
    }
    if(!existingOnly)await createDatabase({...admin,user:this.localUser}, this.databaseName);
    if (!this.monitor) {
      this.monitor = setInterval(async () => {
        if (!await this.isReady() && this.monitor) process.emitWarning('Managed PostgreSQL health check failed');
      }, 15_000).unref();
    }
  }

  /** No database creation, adoption of a live postmaster or schema installation. */
  async openForBackup() {
    this.assertCleanStart();
    try {
      if(!this.databaseUrl)await this.startLocal(true);
      return this;
    } catch(error) {
      await this.shutdown();
      throw error;
    }
  }

  private async boot() {
    this.assertCleanStart();
    try {
      if (!this.databaseUrl) await this.startLocal();
      try {
        this.hasPgVector = await withClient(this.poolConfig,client=>installExtensions(client,this.options.installVector));
      } catch (error) {
        if (!this.databaseUrl || !hasCode(error, '3D000')) throw error;
        const admin = new URL(this.databaseUrl);
        admin.pathname = '/postgres';
        await createDatabase({connectionString: admin.href}, this.databaseName);
        this.hasPgVector = await withClient(this.poolConfig,client=>installExtensions(client,this.options.installVector));
      }
    } catch (error) {
      if (this.master) await this.shutdown();
      else if (this.socketCreated) removeEmptySocketDir(this.socketDir);
      throw normalizePgError(error);
    }
  }

  start(): Promise<this> {
    const started = this.lifecycle.then(() => this.boot());
    this.lifecycle = started.catch(() => {});
    return started.then(() => this);
  }

  private get stopArgs() { return ['-D', this.pgdata, '-m', 'fast', '-w', 'stop']; }

  private async shutdown() {
    clearInterval(this.monitor);
    this.monitor = undefined;
    if (!this.master) return;
    if (this.ownsPostmaster()) await run(this.binaries.pgCtl, this.stopArgs, {env: localEnv()});
    this.master = undefined;
    this.socketCreated = false;
    removeEmptySocketDir(this.socketDir);
  }

  stop(): Promise<void> {
    const stopped = this.lifecycle.then(() => this.shutdown());
    this.lifecycle = stopped.catch(() => {});
    return stopped;
  }

  /** Last resort for Node's synchronous exit event. */
  stopSync() {
    clearInterval(this.monitor);
    this.monitor = undefined;
    if (!this.master) return;
    if (this.ownsPostmaster()) execFileSync(this.binaries.pgCtl, this.stopArgs, {env: localEnv()});
    this.master = undefined;
    this.socketCreated = false;
    removeEmptySocketDir(this.socketDir);
  }

  private connectionArgs() {
    if (!this.databaseUrl) return {
      args: ['-h', this.socketDir, '-p', String(port), '-U', this.localUser, '-d', this.databaseName],
      env: localEnv(),
    };
    // Avoid credentials in process listings and execFile error messages.
    const url = new URL(this.databaseUrl);
    const password = url.searchParams.get('password') ?? decodeURIComponent(url.password);
    url.password = '';
    url.searchParams.delete('password');
    return {args: ['-d', url.href], env: {...localEnv(), ...(password && {PGPASSWORD: password})}};
  }

  async dumpDatabase(outFile: string, dataOnly = false, signal?:AbortSignal) {
    signal?.throwIfAborted();
    const {args, env} = this.connectionArgs();
    // Keep private contents owner-only even in a shared destination directory.
    // A failed dump must also leave the previous backup intact.
    const output = resolve(outFile);
    const temp = `${output}.${randomUUID()}.tmp`;
    writeFileSync(temp, '', {flag: 'wx', mode: 0o600});
    try {
      await utility(this.binaries.pgDump, [...args, '--no-password', '-Fc', '--no-owner', '--no-privileges',
        ...(dataOnly ? ['--data-only','--schema=public','--no-blobs'] : []), '-f', temp],env,signal);
      renameSync(temp, output);
    } finally {
      rmSync(temp, {force: true});
    }
  }

  async restoreDatabase(dumpFile: string, mode: 'replace'|'empty'|'vault-data' = 'replace',signal?:AbortSignal) {
    signal?.throwIfAborted();
    const {args, env} = this.connectionArgs();
    if(mode==='vault-data'){
      // Never run DDL, functions or commands supplied by an offline archive.
      // Only import COPY rows into the host-created Epoch 8 schema.
      let magic='';
      for await(const chunk of createReadStream(dumpFile,{start:0,end:4}))magic+=chunk.toString('latin1');
      if(magic!=='PGDMP')throw Error('Unsupported backup format');
      const sql=join(this.dataDir,randomUUID()+'.sql');
      writeFileSync(sql,'',{mode:0o600,flag:'wx'});
      try {
        await utility(this.binaries.pgRestore,['--data-only','--no-owner','--no-privileges','--file',sql,resolve(dumpFile)],localEnv(),signal);
        const required=await withClient(this.poolConfig,async client=>(await client.query<{tablename:string}>(
          "SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows.map(row=>row.tablename));
        await validateDataScript(sql,required,signal);
        await utility(this.binaries.psql,[...args,'-X','--no-password','--single-transaction','-v','ON_ERROR_STOP=1','-q','-f',sql],env,signal);
      }finally{rmSync(sql,{force:true});}
    }else if(mode==='empty'){
      // Only the fresh re-dump of the verified local stage may supply DDL.
      // The caller owns this private stage and removes it after publication.
      const sql=join(this.dataDir,randomUUID()+'.sql');
      writeFileSync(sql,'',{mode:0o600,flag:'wx'});
      await utility(this.binaries.pgRestore,['--no-owner','--no-privileges','--file',sql,resolve(dumpFile)],localEnv(),signal);
      signal?.throwIfAborted();
      try{
        await utility(this.binaries.psql,[...args,'-X','--no-password','--single-transaction','-v','ON_ERROR_STOP=1','-q',
          '-c',externalRestoreGuard,'-f',sql],env,signal);
      }catch{
        // Once submitted, neither the process exit code nor its diagnostic
        // text establishes whether PostgreSQL committed the transaction.
        throw Object.assign(Error('External database restore was not acknowledged'),{code:'MOTE_RESTORE_OUTCOME_UNKNOWN'});
      }
      return;
    }else{
      await utility(this.binaries.pgRestore, [
        ...args, '--no-password', '--clean','--if-exists', '--no-owner', '--no-privileges', '--single-transaction', resolve(dumpFile),
      ],env,signal);
    }
    // A restored database has no live owners for the original cluster's
    // execution fences. Expire the claims, leaving retry accounting and
    // projections to normal scheduler recovery. Never do this on pool open.
    await withClient(this.poolConfig, async client => {
      await client.query(`DO $$ BEGIN
        IF to_regclass('runtime_state') IS NULL THEN RETURN; END IF;
        IF NOT EXISTS (SELECT FROM runtime_state WHERE key='backend_epoch' AND value='8') THEN RETURN; END IF;
        UPDATE jobs SET lease_until=0,fence=NULL WHERE state='running';
        UPDATE pipeline_work_queue SET
          revision=CASE WHEN revision='running' THEN 'waiting' ELSE revision END,
          content_text=CASE WHEN content_text='running' THEN 'waiting' ELSE content_text END
          WHERE kind='file_job' AND (revision='running' OR content_text='running');
        UPDATE pipeline_work_queue SET content_text='waiting',metadata_json=metadata_json||'{"state":"waiting"}'
          WHERE kind='file_step' AND content_text='running';
      END $$`);
    });
  }
}

export function openManagedPostgres(options: ManagedPostgresOptions) {
  return new ManagedPostgresRuntime(options).start();
}

// pg_restore is a SQL generator. A valid checksum alone is no authority to
// execute arbitrary SQL (or psql meta-commands). Reject unknown syntax.
async function validateDataScript(file:string,required:string[],signal?:AbortSignal){
  // Use exactly the same line framing as psql. A bare CR must never split a
  // comment or a COPY terminator differently in validation and execution.
  for await(const bytes of createReadStream(file,{signal}))if(bytes.includes(0)||bytes.includes(13))throw Error('Invalid backup record');
  const session=new Set([
    'SET statement_timeout = 0;', 'SET lock_timeout = 0;', 'SET idle_in_transaction_session_timeout = 0;',
    'SET transaction_timeout = 0;', "SET client_encoding = 'UTF8';", 'SET standard_conforming_strings = on;',
    "SELECT pg_catalog.set_config('search_path', '', false);", 'SET check_function_bodies = false;',
    'SET xmloption = content;', 'SET client_min_messages = warning;', 'SET row_security = off;',
  ]);
  let copying=false;
  const tables=new Set<string>();
  const stream=createReadStream(file);
  try {
    for await(const line of createInterface({input:stream,crlfDelay:Infinity})){
      signal?.throwIfAborted();
      if(line.includes('\0'))throw Error('Invalid backup record');
      if(copying){if(line==='\\.')copying=false;continue;}
      if(!line||line.startsWith('--')||session.has(line)||/^\\(?:un)?restrict [A-Za-z0-9]+$/.test(line))continue;
      if(/^SELECT pg_catalog\.setval\('public\.[a-z_0-9]+', [0-9]+, (?:true|false)\);$/.test(line))continue;
      const copy=/^COPY public\.([a-z_0-9]+) \((?:(?:"[a-z_0-9]+"|[a-z_0-9]+), )*(?:"[a-z_0-9]+"|[a-z_0-9]+)\) FROM stdin;$/.exec(line);
      if(!copy||tables.has(copy[1]))throw Error('Unsafe backup database entry');
      tables.add(copy[1]);copying=true;
    }
  }finally{stream.destroy();}
  if(copying||!tables.has('runtime_state')||tables.size!==required.length||required.some(table=>!tables.has(table)))throw Error('Unsupported backup database epoch');
}
