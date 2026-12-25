import {createBackup,restoreBackup} from '../scripts/vault-backup.mjs';

const args = process.argv.slice(2);
const usage = 'Stop the central node first. Usage: npm run backup -- --data ./data --out /absolute/new-backup-directory or --from /absolute/backup-directory';
if (args.includes('--help')) { console.info(usage + '\nEpoch 8 offline backup includes PostgreSQL data, referenced chunks, source archives and pinned packages. Restore with mote restore into an empty profile.'); process.exit(0); }
function argument(name: string, fallback?: string) {
  const index = args.indexOf(name);
  if (index < 0 && fallback !== undefined) return fallback;
  if (index < 0 || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error(usage);
  return args[index + 1];
}
const controller=new AbortController(),cancel=()=>controller.abort();
process.on('SIGINT',cancel);process.on('SIGTERM',cancel);
try {
  const data=argument('--data','data'),url=process.env.MOTE_DATABASE_URL||'';
  delete process.env.MOTE_DATABASE_URL;
  if(args.includes('--from')){
    if(args.includes('--out'))throw Error(usage);
    await restoreBackup(data,argument('--from'),url,args.includes('--volume'),controller.signal);
    console.info('Epoch 8 restore complete. Reconnect credentials before starting synchronization.');
  }else{
    await createBackup(data,argument('--out'),url,controller.signal);
    console.info('Epoch 8 backup complete. Store it privately and restore into an empty profile.');
  }
} catch(error) {
  // Native utility errors can include connection strings and SQL values.
  if(error instanceof Error&&'code' in error&&error.code==='MOTE_RESTORE_OUTCOME_UNKNOWN')
    console.error('MOTE_RESTORE_OUTCOME_UNKNOWN');
  else console.error(error instanceof Error && !('cmd' in error) && !('severity' in error) &&
    !/postgres(ql)?:|password|fatal:/i.test(error.message) ? error.message : 'Database backup or restore failed');
  process.exitCode=1;
}finally{process.off('SIGINT',cancel);process.off('SIGTERM',cancel);}
