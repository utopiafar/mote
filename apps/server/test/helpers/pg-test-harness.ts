import {cp,mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {existsSync, readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {after} from 'node:test';
import {escapeIdentifier} from 'pg';
import {EvidenceStore} from '../../src/evidence-store.js';
import {PgDatabase} from '../../src/pg-database.js';
import {ManagedPostgresRuntime} from '../../src/pg-runtime.js';
import {verifyVaultIdentity,installPgEpoch8Schema} from '../../src/pg-schema.js';

const template = 'mote_epoch8_template';
const clusters = new Set<ManagedPostgresRuntime>();
const stores = new Set<EvidenceStore>();
const databasesByDirectory = new Map<string, Promise<string>>();
const openDatabases = new Set<PgDatabase>();
let shared: Promise<{runtime: ManagedPostgresRuntime; admin: PgDatabase}> | undefined;

function removeStoppedCluster(runtime: ManagedPostgresRuntime) {
  if (existsSync(join(runtime.pgdata, 'postmaster.pid'))) throw new Error('Test PostgreSQL cluster still running');
  rmSync(runtime.dataDir, {recursive: true, force: true});
  clusters.delete(runtime);
}

async function dispose(runtime: ManagedPostgresRuntime) {
  await runtime.stop();
  removeStoppedCluster(runtime);
}

// A timed-out health child cannot close its managed postmaster on SIGKILL.
// Verify the private socket and PID through the runtime before removing files.
export async function disposeChildVault(directory:string) {
  const runtime = new ManagedPostgresRuntime({dataDir:directory, databaseUrl:''});
  if (existsSync(join(runtime.pgdata, 'postmaster.pid'))) await runtime.start();
  await dispose(runtime);
}

// node:test normally uses the async hook. process.exit() cannot await it.
function cleanupSync() {
  for (const runtime of clusters) {
    runtime.stopSync();
    removeStoppedCluster(runtime);
  }
}
const interrupt = () => process.exit(130);
const terminate = () => process.exit(143);
process.once('exit', cleanupSync);
process.once('SIGINT', interrupt);
process.once('SIGTERM', terminate);
after(async () => {
  try {
    await Promise.all(Array.from(stores, store => store.close()));
    await Promise.all(Array.from(openDatabases, db => db.close()));
    await Promise.all(Array.from(clusters, dispose));
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    if (!clusters.size) process.off('exit', cleanupSync);
  }
});

async function cluster(databaseName: string, fastTestMode: boolean) {
  // Explicitly mask any developer/CI MOTE_DATABASE_URL. Fixtures only ever
  // connect to their own local sockets, including for CREATE/DROP DATABASE.
  const runtime = new ManagedPostgresRuntime({
    dataDir: mkdtempSync('/tmp/mote-pg-test-'), databaseUrl: '', databaseName, fastTestMode,
  });
  clusters.add(runtime);
  try {
    await runtime.start();
    const db = new PgDatabase(runtime.poolConfig);
    try {
      await installPgEpoch8Schema(db, {hasPgVector: runtime.hasPgVector});
    } catch (error) {
      await db.close();
      throw error;
    }
    return {runtime, db};
  } catch (error) {
    await dispose(runtime);
    throw error;
  }
}

async function initializeSharedCluster() {
  const {runtime, db} = await cluster(template, true);
  await db.close(); // A template cannot have active sessions while cloning.
  const admin = new PgDatabase({...runtime.poolConfig, database: 'postgres', allowExitOnIdle: true});
  openDatabases.add(admin);
  return {runtime, admin};
}

async function cloneDatabase(empty = false) {
  const {runtime, admin} = await (shared ??= initializeSharedCluster());
  const databaseName = 'mote_test_' + randomUUID().replaceAll('-', '');
  const identifier = escapeIdentifier(databaseName);
  await admin.exec(`CREATE DATABASE ${identifier} TEMPLATE ${empty ? 'template0' : template} STRATEGY FILE_COPY`);
  return {runtime, admin, databaseName, identifier};
}

// Each generated directory owns a database for the lifetime of this test file.
// Reopening the same directory exercises real pool shutdown and schema startup.
// Tests of postmaster lifecycle or legacy files use managed startup directly.
async function cloneUrl(directory:string) {
  const {runtime, databaseName} = await cloneDatabase();
  const url=socketUrl(runtime,databaseName);
  const db=new PgDatabase(url);
  try{await verifyVaultIdentity(db,directory,true);}finally{await db.close();}
  return url;
}

function socketUrl(runtime:ManagedPostgresRuntime,databaseName:string){
  const url = new URL('postgresql:///' + databaseName);
  url.searchParams.set('host', runtime.socketDir);
  url.searchParams.set('port', String(runtime.poolConfig.port));
  url.searchParams.set('user', runtime.poolConfig.user!);
  return url.href;
}

// An app-owned cluster must remain running when an independent peer closes.
export function openTestPeer(directory:string){
  const runtime=new ManagedPostgresRuntime({dataDir:directory,databaseUrl:''});
  return EvidenceStore.open(directory,{databaseUrl:socketUrl(runtime,runtime.databaseName)});
}

// Process-crash tests leave the postmaster owned by the parent runner.
export function testDatabaseUrl(directory: string) {
  const path = resolve(directory);
  const url = databasesByDirectory.get(path) ?? cloneUrl(path);
  databasesByDirectory.set(path, url);
  return url;
}

export async function openTestStore(directory: string, options: Parameters<typeof EvidenceStore.open>[1] = {}) {
  const store = await EvidenceStore.open(resolve(directory), {...options, databaseUrl: await testDatabaseUrl(directory)});
  stores.add(store);
  return store;
}

// A server-level round trip between independent test databases. Only the
// generated immutable chunks accompany the native dump. CLI manifest and
// archive validation are separate integration tests.
export async function dumpTestStore(directory:string,snapshot:string) {
  const pg=new ManagedPostgresRuntime({dataDir:directory,databaseUrl:await testDatabaseUrl(directory)});
  await mkdir(snapshot,{mode:0o700});
  await pg.dumpDatabase(join(snapshot,'database.dump'));
  await cp(join(directory,'files','objects'),join(snapshot,'objects'),{recursive:true});
}

export async function restoreTestStore(snapshot:string,directory:string) {
  const pg=new ManagedPostgresRuntime({dataDir:directory,databaseUrl:await testDatabaseUrl(directory)});
  await mkdir(join(directory,'files'),{recursive:true,mode:0o700});
  await cp(join(snapshot,'objects'),join(directory,'files','objects'),{recursive:true});
  await pg.restoreDatabase(join(snapshot,'database.dump'));
  const db=new PgDatabase(pg.poolConfig);
  try{await db.run("UPDATE runtime_state SET value=$1 WHERE key='vault-id'",[readFileSync(join(directory,'files','.vault-id'),'utf8')]);}
  finally{await db.close();}
  return openTestStore(directory);
}

// Start installer probes from template0. Regular fixtures clone the installed epoch.
export async function createTestPgDatabase({max = 10, empty = false} = {}) {
  const {runtime, admin, databaseName, identifier} = await cloneDatabase(empty);
  const db = new PgDatabase({
    ...runtime.poolConfig, database: databaseName, max, connectionTimeoutMillis: 5000, allowExitOnIdle: true,
  });
  openDatabases.add(db);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= db.close().then(async () => {
    openDatabases.delete(db);
    await admin.exec(`DROP DATABASE ${identifier} WITH (FORCE)`);
  });
  return {db, databaseName, close};
}

/** A separate, durable cluster for destructive restore and restart tests. */
export async function createTestPgVaultDir() {
  const {runtime, db} = await cluster('mote', false);
  openDatabases.add(db);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= db.close().then(async () => {
    openDatabases.delete(db);
    await dispose(runtime);
  });
  return {dir: runtime.dataDir, db, runtime, close};
}
