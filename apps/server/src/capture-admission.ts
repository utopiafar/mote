import type {CaptureInput} from '@mote/shared';
import {assertActivityMetadata,StoreError} from './evidence-store.js';
import type {FileStore} from './files.js';
import {collectorAllowsSource,type ConnectionCredential} from './connections.js';

/** Correction provenance is minted only by the owner's reviewed Memory service. */
export function assertExternalCaptures(inputs:CaptureInput[],owner=false){
 for(const input of inputs){
  assertActivityMetadata(input);
  if(input.provenance?.providerMeta?.browser)throw new StoreError('Browser observations require source item intake',400);
  if(input.metadata?.memoryCorrection)throw new StoreError('Memory correction provenance is reserved for the host review service',400);
  if(input.metadata?.ownerDescription!==undefined&&!owner)throw new StoreError('Only the owner may declare record context',403);
 }
}

/** Reference declarations never authorize a device to attach another device's bytes. */
export async function assertCaptureAttachments(inputs:CaptureInput[],files:FileStore,credential?:ConnectionCredential){
 for(const input of inputs)for(const id of input.metadata?.attachments??[]){
  const attachment=await files.detail(id);
  if(credential?.scope==='collector'){
    const source=await files.sources.getSource(attachment.sourceId);
    if(source.deviceId!==credential.deviceId||source.platform!==(credential.platform==='other'?'import':credential.platform)||!collectorAllowsSource(credential,source.id))throw new StoreError('Attachment outside collector scope',403);
  }
 }
}
