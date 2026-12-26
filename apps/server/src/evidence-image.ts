import type {EvidenceStore as Store} from './evidence-store.js';
import {StoreError} from './evidence-store.js';
import type {FileStore} from './files.js';
import type {ArchivedFileStore} from './archived-files.js';
import {FileRawReader,fileOriginalRawRef,archivedOriginalRawRef} from './file-raw-reader.js';
import sharp from 'sharp';
import {createHash} from 'node:crypto';
import {ContextToolError} from '@mote/agent';
import {imageReadSchema,IMAGE_MAX_BYTES,IMAGE_MAX_PIXELS,IMAGE_REGION_MAX_SIDE,type ImageReadInput,type ImageReadResult,type ImageView} from '@mote/shared';

const MAX_IMAGE_BYTES=IMAGE_MAX_BYTES;
const imageTypes=new Set(['image/png','image/jpeg','image/webp']);

/** Read an exact original under the parent evidence grant. A referenced archive
 * ID alone is not authority: both the source declaration and saved link must
 * still exist. This reader never fetches paths/URLs or schedules processing. */
export async function readEvidenceImage(store:Store,files:FileStore|undefined,archived:ArchivedFileStore,
  input:ImageReadInput,authorize:()=>boolean|Promise<boolean>){
  const denied=()=>new StoreError('Image not found in authorized evidence',404);
  let currentOriginal:(()=>Promise<boolean>)|undefined;
  const permitted=async ()=>{try{return await authorize()===true&&(!currentOriginal||await currentOriginal());}catch{return false;}};
  if(!await permitted())throw denied();
  const attached=async (id:string)=>Boolean(await store.db.get(`SELECT 1 FROM file_control_state f JOIN items c ON c.id=f.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
    WHERE f.kind='capture_file' AND f.item_id=$1 AND f.content_text=$2 AND EXISTS(SELECT 1 FROM jsonb_array_elements(c.payload_json#>'{provenance,document,attachments}') a
      WHERE a.value->>'id'=f.content_text)`,[input.id,id]));
  let ref:string,mimeType:string,sizeBytes:number;
  if(input.attachmentId!==undefined){
    if(!/^[0-9a-f-]{36}$/.test(input.attachmentId)||!await attached(input.attachmentId))throw denied();
    const file=await archived.get(input.attachmentId);currentOriginal=async ()=>(await archived.get(file.id)).hash===file.hash&&await attached(file.id);ref=archivedOriginalRawRef(file.id,file.hash);mimeType=file.mimeType;sizeBytes=file.sizeBytes;
  }else{
    const version=await store.db.get("SELECT NULLIF(content_text,'') AS object_hash,metadata_json->>'manifest' AS manifest FROM file_control_state WHERE id=$1 AND kind='file_version'",['fv:'+input.id]);
    if(version?.object_hash){
      currentOriginal=async ()=>(await store.db.get("SELECT NULLIF(content_text,'') AS object_hash FROM file_control_state WHERE id=$1 AND kind='file_version'",['fv:'+input.id]))?.object_hash===version.object_hash;
      const manifest=JSON.parse(String(version.manifest));ref=fileOriginalRawRef(input.id,String(version.object_hash));mimeType=manifest.item.mimeType;sizeBytes=manifest.sizeBytes;
    }else{
      const image=await store.db.get('SELECT asset_hash AS blob_hash,mime FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL',[input.id]);
      if(!image?.blob_hash)throw denied();
      currentOriginal=async ()=>(await store.db.get('SELECT asset_hash AS blob_hash FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL',[input.id]))?.blob_hash===image.blob_hash;
      sizeBytes=(await store.assets.get(String(image.blob_hash))).bytes;mimeType=String(image.mime);
      validateImage(mimeType,sizeBytes);const value=await imageOutput((await store.image(input.id)).bytes,mimeType,input,permitted);if(!await permitted())throw denied();
      return value;
    }
  }
  validateImage(mimeType,sizeBytes);
  // The archive branch does not use FileStore, but FileRawReader also supports
  // normal uploaded files, so both paths share byte/range/hash validation.
  if(!files)throw denied();
  const reader=new FileRawReader(store,files,archived,{
    mayReadFileVersion:async (_source,id)=>id===input.id&&input.attachmentId===undefined&&await permitted(),
    mayReadArchivedFile:async id=>id===input.attachmentId&&await attached(id)&&await permitted(),
    mayListSourceFiles:()=>false,mayListArchivedFiles:()=>false,
  });
  const full=await reader.readFull(ref,MAX_IMAGE_BYTES);
  if(full.status!=='available'||full.totalBytes!==sizeBytes||full.mediaType!==mimeType||full.bytes.length!==sizeBytes)throw denied();
  const value=await imageOutput(Buffer.from(full.bytes),mimeType,input,async ()=>await permitted()&&(input.attachmentId===undefined||await attached(input.attachmentId)));
  if(!await permitted()||input.attachmentId!==undefined&&!await attached(input.attachmentId))throw denied();
  return value;
}
function validateImage(mimeType:string,sizeBytes:number){
  if(!imageTypes.has(mimeType)&&mimeType!=='application/octet-stream')throw new StoreError('Evidence is not a supported image',415);
  if(!Number.isSafeInteger(sizeBytes)||sizeBytes<1||sizeBytes>MAX_IMAGE_BYTES)throw new StoreError('Image disclosure size limit exceeded',413);
}
/** libvips does not expose APNG pages. Count the bounded PNG animation header
 * rather than silently cropping its default frame. This is file structure only. */
function pngPages(bytes:Buffer){
 let offset=8,pages=1,animation=false,frames=0;
 const invalid=()=>new StoreError('Evidence is not a supported image: invalid PNG frame structure',415);
 while(offset+12<=bytes.length){
  const length=bytes.readUInt32BE(offset),end=offset+12+length;if(end>bytes.length)throw invalid();
  const kind=bytes.toString('ascii',offset+4,offset+8);
  if(kind==='acTL'){if(animation||length!==8)throw invalid();pages=bytes.readUInt32BE(offset+8);if(!pages)throw invalid();animation=true;}
  if(kind==='fcTL'){if(length!==26)throw invalid();frames++;}
  if(kind==='IEND')return Math.max(pages,frames);
  offset=end;
 }
 throw invalid();
}
/** Decode/crop under the caller's original grant. No OCR, orientation inference,
 * persistence or provider-specific image API. The metadata path returns no bytes. */
export async function imageOutput(bytes:Buffer,declaredMime:string,input:ImageReadInput,authorize:()=>boolean|Promise<boolean>):Promise<ImageReadResult> {
 const permitted=async ()=>{try{return await authorize()===true;}catch{return false;}};
 const denied=()=>new ContextToolError('image_unavailable','The image is no longer available in the authorized scope.','use_existing_evidence');
 if(!await permitted())throw denied();
 const parsed=imageReadSchema.safeParse(input);
 if(!parsed.success)throw new ContextToolError('invalid_image_region','Use integer original pixel coordinates; a region requires expectedImageSha256 and each side must be 1–2048.','correct_arguments',{maxRegionSide:IMAGE_REGION_MAX_SIDE});
 validateImage(declaredMime,bytes.length);
 let metadata:Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>;
 try{metadata=await sharp(bytes,{limitInputPixels:IMAGE_MAX_PIXELS}).metadata();}catch{if(!await permitted())throw denied();throw new StoreError('Evidence is not a supported image',415);}
 if(!await permitted())throw denied();
 const mimeType:ImageView['original']['mimeType']|undefined=metadata.format==='png'?'image/png':metadata.format==='jpeg'?'image/jpeg':metadata.format==='webp'?'image/webp':undefined;
 if(!mimeType||declaredMime!=='application/octet-stream'&&declaredMime!==mimeType)throw new StoreError('Image format does not match its declaration',415);
 const width=metadata.width!,height=metadata.height!,sha256=createHash('sha256').update(bytes).digest('hex');
 if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||width*height>IMAGE_MAX_PIXELS)throw new StoreError('Image dimensions unsupported',413);
 if(input.expectedImageSha256&&input.expectedImageSha256!==sha256)throw new ContextToolError('image_version_changed','The original image does not match expectedImageSha256. Read metadata again before selecting a region.','correct_arguments');
 const original={sha256,width,height,mimeType,orientation:metadata.orientation??1,pages:metadata.format==='png'?pngPages(bytes):metadata.pages??1};
 const region=input.region??null,transform=input.view==='metadata'?'metadata@1':region?'crop-encoded-raster-png@1':'original-bytes@1';
 const imageView:ImageView={original,coordinateSpace:'encoded-raster-pixels-v1',region,transform,viewId:createHash('sha256').update(JSON.stringify([sha256,'encoded-raster-pixels-v1',region,transform])).digest('hex')};
 if(input.view==='metadata')return {mimeType,imageView};
 let output=bytes,outputMime=mimeType;
 if(region){
  if(original.pages!==1)throw new ContextToolError('image_region_multiframe','Regions of multi-frame images are not supported. Use the original image or existing evidence.','use_existing_evidence');
  if(region.x+region.width>width||region.y+region.height>height)throw new ContextToolError('invalid_image_region','The region must fit entirely within the original encoded raster.','correct_arguments',{width,height,maxRegionSide:IMAGE_REGION_MAX_SIDE});
  try{output=await sharp(bytes,{limitInputPixels:IMAGE_MAX_PIXELS}).extract({left:region.x,top:region.y,width:region.width,height:region.height}).toColourspace('srgb').png().toBuffer();}
  catch{if(!await permitted())throw denied();throw new ContextToolError('image_decode_failed','The selected image region could not be decoded. Use available evidence.','use_existing_evidence');}
  outputMime='image/png';
 }
 if(!await permitted())throw denied();
 if(output.length>IMAGE_MAX_BYTES)throw new ContextToolError('image_output_too_large','The selected image exceeds the output byte limit. Choose a smaller region.','correct_arguments',{maxOutputBytes:IMAGE_MAX_BYTES});
 imageView.output={sha256:region?createHash('sha256').update(output).digest('hex'):sha256,width:region?.width??width,height:region?.height??height,mimeType:outputMime,sizeBytes:output.length};
 return {mimeType:outputMime,data:output.toString('base64'),imageView};
}
