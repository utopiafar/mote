import type {EvidenceStore} from '../../src/evidence-store.js';

/** Strict deletion of one generated original. Ordinary release keeps private Memory receipts. */
export async function forgetFixtureOriginal(store:EvidenceStore,id:string){
  await store.db.transaction(()=>store.deleteInTransaction(id));
  await store.collectDeletedEvidence();
}
