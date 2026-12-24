import {lockEvidence,PgParams} from './pg-evidence.js';
import {asyncMap} from './async-collections.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {FastifyInstance} from 'fastify';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import {todoInputSchema} from '@mote/shared';

const {id:_,...fields}=todoInputSchema.shape;
export const todoInput=todoInputSchema;
export const archivedTodoSchema=z.object({...fields,id:z.string().uuid(),version:z.number().int().positive(),status:z.enum(['open','completed','cancelled']),createdAt:z.string().datetime({offset:true}),updatedAt:z.string().datetime({offset:true}),requestHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export type Todo={id:string;version:number;title:string;description:string;dueAt:string|null;status:'open'|'completed'|'cancelled';evidenceIds:string[];createdAt:string;updatedAt:string};
/** User-confirmed local tasks have no calendar side effect and never infer a deadline. */
export class TodoStore {
 constructor(private store:Store,private originCurrent?:(id:string)=>boolean|Promise<boolean>){}
 private async evidence(ids:string[]){
  if(new Set(ids).size!==ids.length||(await this.store.evidence(ids)).length!==ids.length)throw new StoreError('Task evidence unavailable',409);
 }
 async get(id:string):Promise<Todo>{
  await this.originCurrent?.(id);
  const row=await this.store.db.get<{json:Todo}>('SELECT json FROM todos WHERE id=$1',[id]);
  if(!row)throw new StoreError('Task not found',404);
  return row.json;
 }
 async create(raw:unknown){
  const input=todoInput.parse(raw),id=input.id??randomUUID(),hash=sha256(JSON.stringify(input));
  return this.store.db.transaction(async tx=>{
   await lockEvidence(tx,['todo:'+id,...input.evidenceIds]);
   const prior=await tx.get('SELECT request_hash FROM todos WHERE id=$1',[id]);
   if(prior){
    if(prior.request_hash!==hash)throw new StoreError('Task operation conflicts',409);
    return this.get(id);
   }
   await this.evidence(input.evidenceIds);
   const now=new Date().toISOString(),task:Todo={...input,id,status:'open',version:1,createdAt:now,updatedAt:now};
   await tx.run('INSERT INTO todos(id,created_at,status,version,request_hash,json) VALUES($1,$2,$3,1,$4,$5)',[id,now,task.status,hash,task]);
   return task;
  });
 }
 async page(raw:unknown){
  const input=z.object({status:z.enum(['open','completed','cancelled']).optional(),cursor:z.string().max(300).optional(),
    limit:z.coerce.number().int().min(1).max(100).default(30)}).strict().parse(raw),where:string[]=[],params=new PgParams();
  if(input.status)where.push('status='+params.bind(input.status));
  if(input.cursor){
   let cursor:{at:string;id:string};
   try{cursor=z.object({at:z.string().datetime({offset:true}),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(input.cursor,'base64url').toString()));}
   catch{throw new StoreError('Invalid task cursor');}
   where.push(`(created_at,id)<(${params.bind(cursor.at)},${params.bind(cursor.id)})`);
  }
  const rows=await this.store.db.all<{id:string}>(`SELECT id FROM todos ${where.length?'WHERE '+where.join(' AND '):''}
    ORDER BY created_at DESC,id DESC LIMIT ${params.bind(input.limit+1)}`,params.values);
  const items=await asyncMap(rows.slice(0,input.limit),r=>this.get(r.id)),last=items.at(-1);
  return {items,nextCursor:rows.length>input.limit&&last?Buffer.from(JSON.stringify({at:last.createdAt,id:last.id})).toString('base64url'):null};
 }
 async update(id:string,raw:unknown){
  const input=z.object({version:z.number().int().positive(),title:fields.title.optional(),description:fields.description.optional(),
    dueAt:fields.dueAt.optional(),evidenceIds:fields.evidenceIds.optional(),status:z.enum(['open','completed','cancelled']).optional()}).strict().parse(raw);
  return this.store.db.transaction(async tx=>{
   await lockEvidence(tx,['todo:'+id,...input.evidenceIds??[]]);
   const prior=await this.get(id);
   if(prior.version!==input.version)throw new StoreError('Task changed; reload before saving',409);
   if(input.evidenceIds)await this.evidence(input.evidenceIds);
   const task={...prior,...input,version:prior.version+1,updatedAt:new Date().toISOString()};
   const changed=await tx.run('UPDATE todos SET json=$1,version=$2,status=$3 WHERE id=$4 AND version=$5',[task,task.version,task.status,id,input.version]);
   if(!changed.changes)throw new StoreError('Task changed',409);
   return task;
  });
 }
}
export function registerTodoRoutes(app:FastifyInstance,todos:TodoStore){
 app.get('/api/todos',async req=>todos.page(req.query));
 app.post('/api/todos',async(req,reply)=>reply.code(201).send(await todos.create(req.body)));
 app.patch('/api/todos/:id',async req=>todos.update(z.string().uuid().parse((req.params as {id:string}).id),req.body));
 return todos;
}
