import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

// Each helper contains only its original DDL. The public consumer keeps its
// storage registration, private history repair and recovery outside installation.

class ConversationTurnStorage {
 constructor(db:DatabaseSync){db.exec(`CREATE TABLE IF NOT EXISTS conversation_turns(conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,idx INTEGER NOT NULL,id TEXT NOT NULL UNIQUE,json TEXT NOT NULL,PRIMARY KEY(conversation_id,idx));
      CREATE UNIQUE INDEX IF NOT EXISTS conversation_turns_client_request ON conversation_turns(json_extract(json,'$.clientRequestId')) WHERE json_extract(json,'$.clientRequestId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS conversation_turns_run_id ON conversation_turns(json_extract(json,'$.runId')) WHERE json_extract(json,'$.runId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS conversation_turns_steering_target ON conversation_turns(json_extract(json,'$.taskSteering.targetTaskId')) WHERE json_extract(json,'$.taskSteering.targetTaskId') IS NOT NULL;`);}
}

export const conversationTurnsSchemaInstallation={
 owner:'conversation-turn-storage',requires:[],
 prerequisites:[{owner:'conversation',objects:[{type:'table',name:'conversations'}]}],
 install(db:DatabaseSync){new ConversationTurnStorage(db);},
} as const satisfies SchemaInstallation;

class QueryRunStorage {
 constructor(db:DatabaseSync){db.exec('CREATE TABLE IF NOT EXISTS query_runs(id TEXT PRIMARY KEY,request_hash TEXT NOT NULL,json TEXT NOT NULL)');}
}

export const queryRunSchemaInstallation={
 owner:'query-run-storage',requires:[],
 install(db:DatabaseSync){new QueryRunStorage(db);},
} as const satisfies SchemaInstallation;

class AssistantTaskStorage {
 constructor(db:DatabaseSync){installUnifiedStorageSchema(db);db.exec(`DROP TRIGGER IF EXISTS assistant_task_record_deleted;
   DROP TRIGGER IF EXISTS assistant_task_scope_stale;
   DROP TRIGGER IF EXISTS assistant_task_turn_deleted;
   DROP TABLE IF EXISTS assistant_task_scopes;
   DROP TABLE IF EXISTS assistant_task_turns;
   CREATE UNIQUE INDEX IF NOT EXISTS assistant_control_state_att_uniq ON assistant_control_state(json_extract(metadata_json,'$.conversation_id'),json_extract(metadata_json,'$.turn_id'),CAST(json_extract(metadata_json,'$.draft_revision') AS INTEGER)) WHERE kind='assistant_task_turn';`);}
}

export const assistantTaskStorageSchemaInstallation={
 owner:'assistant-task-storage',requires:[],
 prerequisites:[
  {owner:'task-records',objects:[{type:'table',name:'task_records'}]},
  {owner:'conversation-turn-storage',objects:[{type:'table',name:'conversation_turns'}]},
 ],
 install(db:DatabaseSync){new AssistantTaskStorage(db);},
} as const satisfies SchemaInstallation;
