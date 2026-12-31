import {z} from 'zod';
import {boundedJsonRecordSchema} from './event-time.js';

// Observed page labels are untrusted evidence. In particular, "user" does not
// establish the identity of the owner, authorship of a decision or consent.
const opaqueId=z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:-]+$/);
const foregroundMs=z.number().int().positive().max(86_400_000);
export const browserEvidenceSchema=z.discriminatedUnion('kind',[
  z.object({version:z.literal(1),kind:z.literal('article'),foregroundMs}).strict(),
  z.object({version:z.literal(1),kind:z.literal('answer'),answerId:opaqueId,foregroundMs}).strict(),
  z.object({
    version:z.literal(1),kind:z.literal('message'),sessionId:opaqueId,turnId:opaqueId,
    role:z.enum(['user','assistant']),order:z.number().int().nonnegative().safe(),final:z.literal(true),
  }).strict(),
]);
export type BrowserEvidence=z.infer<typeof browserEvidenceSchema>;

// Keep other providers' bounded fields (e.g. calendar UIDs). A Browser
// declaration has one closed shape, with no second, unvalidated payload.
const browserMetadata=z.object({browser:browserEvidenceSchema}).strict();
export type SourceProviderMetadata=Record<string,unknown>&{browser?:BrowserEvidence};
export const sourceProviderMetadataSchema:z.ZodType<SourceProviderMetadata,z.ZodTypeDef,Record<string,unknown>>=
  boundedJsonRecordSchema.transform((value,ctx):SourceProviderMetadata=>{
    if(!Object.hasOwn(value,'browser'))return structuredClone(value);
    const parsed=browserMetadata.safeParse(value);
    if(parsed.success)return parsed.data;
    ctx.addIssue({code:'custom',path:['browser'],message:'Invalid browser observation'});
    return z.NEVER;
  });

export function isBrowserEvidenceUrl(uri:string|undefined):boolean{
  if(!uri||!/^https?:\/\//.test(uri)||/[?#\\\s]/.test(uri))return false;
  try{
    const url=new URL(uri);
    return !url.username&&!url.password&&url.href===uri;
  }catch{return false;}
}
