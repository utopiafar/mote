import type {OcrResult} from '@mote/shared';
/** Projection only: retained originals and job state are never rewritten. */
export function centralOcrState(job:{state:string;error?:string|null},enabled:boolean):OcrResult {
  if(!enabled||job.error==='processing_disabled')return {status:'disabled'};
  if(job.state==='cancelled')return {status:'disabled'};
  if(job.state==='waiting'||job.state==='running')return {status:'pending'};
  // A succeeded job without a retained current result cannot claim completion.
  return {status:'failed'};
}

/** Match centralOcrState for a queued screenshot on both filtered and hydrated
 * reads. Only a retained product can supply a completed result. */
export const centralOcrStatusSql=`CASE WHEN i.central_ocr_status IS NULL OR i.central_ocr_status='completed'
  THEN i.central_ocr_status ELSE coalesce((
    SELECT CASE WHEN j.content_text='cancelled' OR j.metadata_json->>'error'='processing_disabled'
      OR (SELECT value::jsonb->>'enabled' FROM runtime_state WHERE key='perception-effective')='false' THEN 'disabled'
      WHEN j.content_text IN ('waiting','running') THEN 'pending' ELSE 'failed' END
    FROM pipeline_work_queue j WHERE j.id='pjob:'||i.id||':ocr' AND j.kind='perception_job'
  ),i.central_ocr_status) END`;
