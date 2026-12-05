import {z} from 'zod';
import {imageViewSchema,type QueryResult} from '@mote/shared';

const digest=z.string().regex(/^[a-f0-9]{64}$/);
/** A model can select a delivered view; the host binds it to runner metadata. */
export const memoryImageSelectorSchema=z.object({originalSha256:digest,viewId:digest}).strict();
const receiptSchema=z.object({id:z.string().uuid(),imageView:imageViewSchema}).strict();
export type MemoryImageReadReceipt=z.infer<typeof receiptSchema>;
export const MEMORY_VISUAL_EVIDENCE_CONTRACT='The host may supply authorized original-image locators alongside text ranges. A locator and a model interpretation are navigation, not original words or pixels already inspected. Use read_image when visual content is necessary to assess a target or verify a claim. Stay within the host image grant. After confirmed pixel delivery, a visual evidence entry is {id:"the authorized original-image anchor UUID",image:{originalSha256:"the original hash returned by the host",viewId:"the delivered viewId"}} instead of a text quote. Never quote locator JSON or a model interpretation as original image content. OCR-supported claims use exact OCR text quotes and preserve recognition uncertainty. Do not manufacture author identity, dates or ownership from a screenshot.';

/** Read only runner metadata, never a field inside the model's answer JSON. */
export function memoryImageReadReceipts(result:QueryResult):MemoryImageReadReceipt[]{
 const raw=(result as QueryResult&{imageReadReceipts?:unknown}).imageReadReceipts;
 if(raw===undefined)return [];
 const receipts=z.array(receiptSchema).parse(raw);
 if(receipts.some(receipt=>!receipt.imageView.output||receipt.imageView.transform==='metadata@1'))throw new Error('Memory image proof requires delivered pixels');
 return receipts;
}

export function hasMemoryImageProof(receipts:readonly MemoryImageReadReceipt[],span:{id?:unknown;image?:unknown}):boolean{
 const selector=memoryImageSelectorSchema.safeParse(span.image);
 return selector.success&&receipts.some(receipt=>receipt.id===span.id&&receipt.imageView.original.sha256===selector.data.originalSha256&&receipt.imageView.viewId===selector.data.viewId);
}
