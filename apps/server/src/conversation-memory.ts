import {moteConversationSourceId,pageHash} from '@mote/shared';
import type {ConversationMessage} from './conversations.js';
import {safeError,type ServerDiagnostics} from './diagnostics.js';
import type {EvidenceStore} from './evidence-store.js';
import type {MemoryPipeline} from './memory-pipeline.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from './memory-range-selection-policy.js';
import {captureModelIdentity,conversationModelIdentity,type ModelAuthorizationHost} from './model-authorization-host.js';
import {hasTimeOrDeviceScope} from './query-scope.js';

const chatOriginPrefix='mote-chat:';

export function conversationMemoryInstruction(originKey?:string){
  if(!originKey?.startsWith(chatOriginPrefix))return '';
  return `\nThe original is the owner's message from a Mote chat. Select clear, enduring facts the owner states about themself and stable global preferences that matter across most unrelated chats. Direct self-described names and nicknames qualify without a request to remember them. Preserve what the owner said a name represents. Treat quotations, questions, fictional examples, one-off task instructions and sensitive secrets as inappropriate for this automatic chat memory. Return no candidates when there is no supported fact or preference.`;
}

function ordinaryChat(message:ConversationMessage){
  const {scope}=message;
  return message.status==='running'&&message.disposition?.kind==='independent'&&
    !message.amendedBy?.length&&!message.supersededBy?.length&&!message.steering&&!message.taskSteering&&!message.supplementTask&&
    scope.kind==='all'&&!hasTimeOrDeviceScope(scope)&&scope.evidenceIds===undefined&&
    !scope.anchorEvidenceIds&&!scope.anchorMaterialRef&&!message.attachments?.length;
}

/** The chat model can select the current owner message. Memory owns its
 * evidence projection, background job and publication. */
export function createConversationMemory({
  store,pipeline,modelAuthorizationHost,diagnostics,enabled,
}:{
  store:EvidenceStore;
  pipeline:Pick<MemoryPipeline,'create'|'wake'>;
  modelAuthorizationHost:Pick<ModelAuthorizationHost,'control'>;
  diagnostics:Pick<ServerDiagnostics,'record'>;
  enabled:()=>boolean|Promise<boolean>;
}){
  const {control}=modelAuthorizationHost;
  const canSelect=async(message:ConversationMessage)=>{
    if(!ordinaryChat(message)||!await enabled())return false;
    const authority=await control.view();
    return authority.state==='on'&&!authority.excludedSourceIds.includes(moteConversationSourceId);
  };
  return {
    canSelect,
    async acceptSelection(message:ConversationMessage){
      try{
        if(!await canSelect(message))return;
        const {id,conversationId,question,createdAt,scope}=message;
        await store.projectOriginalText({
          id,source:'message',deviceId:moteConversationSourceId,deviceName:'Mote',platform:'import',
          capturedAt:createdAt,durationMs:0,appId:moteConversationSourceId,appName:'Mote',windowTitle:'',ocrText:question,
          privacy:{excluded:false,redacted:false,mode:'local'},
          provenance:{sourceId:moteConversationSourceId,externalId:id,revision:'1',layer:'original',deleted:false,
            uri:pageHash('chat',{conversation:conversationId,turn:id}),document:{contentRole:'authored'}},
        },async()=>{
          if(!await canSelect(message))throw new Error("Automatic memory admission changed");
          await control.derive(captureModelIdentity(id),[conversationModelIdentity(id)]);
          await pipeline.create({evidenceIds:[id],recipes:[SINGLE_PASS_PERSONAL_RECIPE],originKey:chatOriginPrefix+id,contextTime:createdAt,timeZone:scope.timeZone},{
            activateAutomatically:(jobId,enqueue)=>control.automaticCommand('automatic-memory:'+jobId,[captureModelIdentity(id)],'memory',enqueue),
          });
        });
        store.db.afterCommit(()=>pipeline.wake());
      }catch(error){
        diagnostics.record('memory.chat_intake_failed',{category:safeError(error).category},'warn');
      }
    },
  };
}

export type ConversationMemory=ReturnType<typeof createConversationMemory>;
