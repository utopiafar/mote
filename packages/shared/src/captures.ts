import {uiPageText} from './ui-page.js';
import { z } from 'zod';
import {platformSchema,provenanceSchema,sourceItemSchema,type SourceItem} from './sources.js';
import {stateOnly,stateSeriesSchema} from './state-series.js';
import {recordMetadataSchema,ocrSchema} from './metadata.js';

export const sourceSchema = z.enum(['screen', 'ui_page', 'activity', 'media', 'notification', 'device_event', 'file', 'note', 'calendar', 'event', 'message', 'metric', 'memory']);
// A mood is the author's own label, never inferred from note text or app identity.
export const moodSchema = z.string().max(80).refine(value => value.trim().length > 0, 'Mood cannot be blank');
export const privacySchema = z.object({
  excluded: z.boolean().default(false), redacted: z.boolean().default(false),
  mode: z.enum(['local', 'none', 'model', 'masked']).default('local'), reason: z.string().max(500).optional(),
  collection: z.enum(['content', 'activity']).optional(),
}).strict();
export const captureFields = {
  id: z.string().uuid(), deviceId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/),
  deviceName: z.string().min(1).max(200), platform: platformSchema,
  stateSeries: stateSeriesSchema.optional(),
  capturedAt: z.string().max(64).datetime({offset:true}), durationMs: z.number().int().min(0).max(300000),
  appId: z.string().max(300).default(''), appName: z.string().max(200).default(''),
  windowTitle: z.string().default(''),
  imageBase64: z.string().max(11_000_000).optional(), imageMime: z.enum(['image/jpeg','image/png','image/webp']).optional(),
  ocrText: z.string().default(''), source: sourceSchema.default('screen'),
  ocr: ocrSchema.optional(),
  mood: moodSchema.optional(),
  provenance: provenanceSchema.optional(),
  metadata: recordMetadataSchema.optional(),
  privacy: privacySchema.default({excluded:false,redacted:false,mode:'local'}),
};
export type CaptureInput = z.infer<z.ZodObject<typeof captureFields>>;

/** Inverse of source intake. Owner readback, raw revision verification and
 * portable restore must reconstruct the same immutable SourceItem fields. */
export function sourceRevisionFields(capture:Pick<CaptureInput,'capturedAt'|'windowTitle'|'ocrText'|'source'>,
  p:NonNullable<CaptureInput['provenance']>):SourceItem {
  return {
    externalId:p.externalId,revision:p.revision,observedAt:capture.capturedAt,modifiedAt:p.modifiedAt,
    title:capture.windowTitle,text:p.deleted||p.layer==='reference'?'':capture.ocrText,
    uri:p.uri,kind:capture.source as SourceItem['kind'],layer:p.layer,mimeType:p.mimeType,calendar:p.calendar,
    deleted:p.deleted,metadata:p.metadata,document:p.document,...(p.providerMeta?{providerMeta:p.providerMeta}:{}),
  };
}
/** Shared capture admission policy. Sync batch reuse evaluates it on a view where
 * a referenced blob stands in for the inline image bytes, so every image
 * presence/absence rule applies identically to blob-backed captures. */
export function capturePolicy(v:CaptureInput,ctx:z.RefinementCtx){
  const noteContent=v.source==='note'&&Boolean(v.metadata?.attachments?.length||v.metadata?.noteOrigin?.text?.trim());
  if(v.metadata?.noteOrigin&&v.source!=='note')ctx.addIssue({code:'custom',message:'Note origin belongs only to notes'});
  const selected=v.metadata?.captureObservation?.selected;
  const screenPermitted = Boolean(selected && (selected.screenshots || (!v.imageBase64 && Boolean(v.ocrText.trim()) && selected.structured)));
  if(selected && (v.source==='ui_page'&&!selected.structured || v.source==='screen'&&!screenPermitted || v.source==='activity'&&!selected.duration || v.source==='media'&&(!selected.structured||!selected.duration&&v.durationMs!==0) || ['screen','ui_page'].includes(v.source)&&v.durationMs!==0))ctx.addIssue({code:'custom',message:'Capture channels disagree with the selected sampling policy'});
  if (v.metadata?.uiPage && v.source !== 'ui_page') ctx.addIssue({code:'custom',message:'Page evidence belongs to ui_page'});
  if (v.source === 'ui_page') {
    const p=v.metadata?.uiPage;
    if(v.platform==='android'&&p?.version!==3)ctx.addIssue({code:'custom',message:'Android requires the current named-field representation'});
    if (!p || !['android','macos','ios'].includes(v.platform) || !v.appId || v.durationMs!==0 || v.imageBase64 || v.imageMime || v.windowTitle || v.provenance || v.mood || v.privacy.collection!=='content' || !['accessibility','browser_dom'].includes(v.metadata?.collector?.method??'') || v.metadata?.capture || v.metadata?.media || v.metadata?.notification || v.metadata?.deviceEvent || p && v.ocrText!==uiPageText(p)) ctx.addIssue({code:'custom',message:'Invalid UI page observation'});
    if(v.metadata?.collector?.method==='browser_dom'&&(v.platform!=='macos'||v.appId!=='com.google.Chrome'||p?.version!==3))ctx.addIssue({code:'custom',message:'Browser DOM requires a current macOS Chrome observation'});
    if (p?.version === 3 && (v.capturedAt !== p.observations.lastAt || v.metadata?.observedAt !== p.observations.lastAt))
      ctx.addIssue({code:'custom',message:'Structured page capture and metadata times must match the last observation'});
  }
  if (v.appId && !v.appName.trim()) ctx.addIssue({code:'custom',path:['appName'],message:'An application identifier requires a nonblank application name'});
  if(v.stateSeries){const series=v.stateSeries.samples;const first=series[0];if(!first){ctx.addIssue({code:'custom',message:'Empty state series'});return;}if(!stateOnly(v)||first.at!==v.capturedAt||first.durationMs!==v.durationMs||series.some((s,i)=>i>0&&(Date.parse(s.at)<=Date.parse(series[i-1].at)||Date.parse(s.at)-Date.parse(series[i-1].at)>300000))||Date.parse(series.at(-1)!.at)-Date.parse(first.at)>21600000)ctx.addIssue({code:'custom',message:'Invalid state observation series'});}
  if (v.metadata?.capture?.deduplication && (v.source !== 'screen' || v.imageBase64 || v.imageMime || v.ocrText || v.ocr?.status !== 'disabled')) ctx.addIssue({code:'custom',message:'Duplicate screenshots require metadata only and disabled OCR'});
  if (v.ocr && v.source !== 'screen') ctx.addIssue({code:'custom',message:'OCR processing state belongs only to screenshots'});
  if (v.ocr?.status === 'pending' && (!v.imageBase64 || v.ocrText)) ctx.addIssue({code:'custom',message:'Pending OCR requires a screenshot without recognized text'});
  if (Boolean(v.imageBase64) !== Boolean(v.imageMime)) ctx.addIssue({code:'custom',message:'imageBase64 and imageMime must be supplied together'});
  if (v.privacy.excluded) ctx.addIssue({code:'custom',message:'Excluded captures must never be uploaded'});
  if (!v.imageBase64 && !v.ocrText.trim() && !noteContent && !v.provenance && !v.metadata?.capture?.deduplication && !['activity','media','notification','device_event'].includes(v.source)) ctx.addIssue({code:'custom',message:'An image or text is required'});
  if (v.source === 'activity') {
    if (v.privacy.collection !== 'activity' || !v.appId.trim() || v.imageBase64 !== undefined || v.imageMime !== undefined || v.ocrText || v.windowTitle || v.mood !== undefined || v.provenance || v.privacy.redacted)
      ctx.addIssue({code:'custom',message:'Activity records require an app identity and activity collection, without content, images or source references'});
    if (v.metadata?.capture && Object.keys(v.metadata.capture).some(key => key !== 'intervalMs'))
      ctx.addIssue({code:'custom',path:['metadata','capture'],message:'Activity metadata cannot describe screen content processing'});
  } else if (v.privacy.collection === 'activity' && !['media','notification'].includes(v.source)) ctx.addIssue({code:'custom',message:'Activity collection must use the activity or media source'});
  if (v.privacy.collection === 'activity' && v.metadata?.media?.sessions.some(session =>
    ['title','artist','album','displaySubtitle','mediaId'].some(key => key in session)))
    ctx.addIssue({code:'custom',path:['metadata','media'],message:'Activity collection cannot contain media titles or content identifiers'});
  if (v.source === 'media') {
    const media = v.metadata?.media;
    if (!media || v.imageBase64 !== undefined || v.imageMime !== undefined || v.ocrText || v.windowTitle || v.mood !== undefined || v.provenance || v.privacy.redacted)
      ctx.addIssue({code:'custom',message:'Media observations require media metadata without images, OCR, titles, notes or source references'});
    if (v.metadata?.capture && Object.keys(v.metadata.capture).some(key => key !== 'intervalMs'))
      ctx.addIssue({code:'custom',path:['metadata','capture'],message:'Media metadata cannot describe screen content processing'});
    if (v.durationMs > 60000 || (v.durationMs > 0 && (media?.status !== 'available' || media.sessions.length !== 1 || media.sessions[0]?.playbackState !== 'playing' || media.sessions[0]?.appId !== v.appId || media.sessions[0]?.appName !== v.appName)))
      ctx.addIssue({code:'custom',message:'Media intervals require one matching playing session and at most 60 seconds of observed time'});
  }
  if (v.metadata?.notification && v.source !== 'notification' || v.metadata?.deviceEvent && v.source !== 'device_event')
    ctx.addIssue({code:'custom',message:'System event payload must match its source'});
  if (v.source === 'notification' || v.source === 'device_event') {
    if (v.durationMs !== 0 || !['android','macos','ios'].includes(v.platform) || v.imageBase64 !== undefined || v.ocrText || v.windowTitle || v.mood !== undefined || v.provenance || v.metadata?.media || v.metadata?.capture)
      ctx.addIssue({code:'custom',message:'System observations require zero duration and no unrelated content'});
    if (!v.metadata?.observation || !(v.metadata.collector?.method === 'notification_listener' || v.platform === 'ios' && v.metadata.collector?.method === 'shortcuts' || v.platform === 'macos' && v.metadata.collector?.method === 'accessibility'))
      ctx.addIssue({code:'custom',message:'System observations require observer provenance'});
    if (v.source === 'notification') {
      const n=v.metadata?.notification;
      if (!n || !v.appId.trim()) ctx.addIssue({code:'custom',message:'Notifications require payload and source app'});
      if (v.platform === 'ios' && n?.action !== 'posted') ctx.addIssue({code:'custom',message:'iOS notifications are posted observations'});
      if ((v.privacy.collection === 'activity' || n?.action === 'removed') && n && ['title','text','bigText','subText','textLines','channelId'].some(key=>key in n))
        ctx.addIssue({code:'custom',message:'Activity-only and removed notifications cannot contain content'});
      if (n?.removalReason !== undefined && n.action !== 'removed') ctx.addIssue({code:'custom',message:'Removal reason requires removal action'});
    } else if (!v.metadata?.deviceEvent || v.privacy.collection === 'activity' || v.appId || v.appName)
      ctx.addIssue({code:'custom',message:'Device observations require device state without app attribution'});
  }
  if(v.provenance&&(v.provenance.layer==='reference'||v.provenance.deleted)&&v.ocrText)ctx.addIssue({code:'custom',message:'Reference and deletion records must not contain original text'});
  if(v.provenance&&(v.durationMs!==0||v.imageBase64||['screen','activity','note'].includes(v.source)))ctx.addIssue({code:'custom',message:'Versioned source records require zero duration and no screen/activity/note payload'});
  if(v.provenance?.providerMeta?.browser&&(v.platform!=='import'||v.metadata||v.ocr||!sourceItemSchema.safeParse(sourceRevisionFields(v,v.provenance)).success))
    ctx.addIssue({code:'custom',message:'Invalid browser source snapshot'});
  if (v.provenance?.metadata?.file && v.source !== 'file') ctx.addIssue({code:'custom',message:'File metadata belongs to file sources'});
  if (v.provenance?.metadata?.file?.deletionObservedAt && !v.provenance.deleted) ctx.addIssue({code:'custom',message:'Deletion observation requires a deletion revision'});
  if (v.mood !== undefined && v.source !== 'note') ctx.addIssue({code:'custom',path:['mood'],message:'Mood must be explicitly supplied for a user note'});
  if (v.source === 'note' && (v.durationMs !== 0 || v.imageBase64 || !v.ocrText.trim()&&!noteContent)) ctx.addIssue({code:'custom',message:'Notes require text or attachments, zero duration and no inline image'});
}
export const captureSchema = z.object(captureFields).strict().superRefine(capturePolicy);
export const noteSchema = z.object({
  client: z.literal('web').optional(),
  id: z.string().uuid(), deviceId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/),
  deviceName: z.string().min(1).max(200), platform: platformSchema,
  capturedAt: z.string().max(64).datetime({offset:true}),
  text: z.string().max(100000),
  mood: moodSchema.optional(),
  metadata: recordMetadataSchema.optional(),
}).strict().refine(v=>Boolean(v.text.trim()||v.metadata?.attachments?.length||v.metadata?.noteOrigin?.text?.trim()),'Note requires text or attachments');
export type NoteInput = z.infer<typeof noteSchema>;
export function noteCapture(note: NoteInput): CaptureInput {
  return captureSchema.parse({
    id:note.id,deviceId:note.deviceId,deviceName:note.deviceName,platform:note.platform,capturedAt:note.capturedAt,
    source:'note',durationMs:0,appId:note.client === 'web' ? 'dev.mote.web.notes' : 'dev.mote.notes',appName:'记录',windowTitle:'',ocrText:note.text,
    ...(note.mood === undefined ? {} : {mood:note.mood}),privacy:{excluded:false,redacted:false,mode:'none'},
    ...(note.metadata === undefined ? {} : {metadata:note.metadata}),
  });
}
export type CaptureRecord = Omit<CaptureInput,'imageBase64'|'imageMime'> & {
  /** Host-resolved view metadata; not accepted by capture ingestion. */
  attributionContext?:import('./material-context.js').AttributionContext;
  browserOrigin?:{
    originalId:string;
    uri:string;
    evidence:import('./browser-evidence.js').BrowserEvidence;
    roleBasis?:'unverified_page_label';
  };
  receivedAt: string; blobHash: string | null; imageMime: string | null;
  indexingStatus: 'text_ready'|'pending'|'indexed'|'failed'; summary?: string;
};
