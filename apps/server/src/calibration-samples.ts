import {mkdirSync,readdirSync,readFileSync} from 'node:fs';
import {mkdir,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {rawUiTreeNodeSchema} from '@mote/shared';
import {StoreError} from './evidence-store.js';

const screenshotMimes=['image/png','image/jpeg','image/webp'] as const;
export const calibrationSampleInputSchema=z.object({
  sampleId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  capturedAt:z.string().max(64).datetime({offset:true}),
  deviceId:z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/),
  platform:z.string().min(1).max(40),
  packageName:z.string().min(1).max(300),
  activityName:z.string().max(1000).optional(),
  appVersionName:z.string().max(200).optional(),
  appVersionCode:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  screenWidth:z.number().int().positive().max(32768),
  screenHeight:z.number().int().positive().max(32768),
  densityDpi:z.number().int().positive().max(2000).optional(),
  rawUiTree:rawUiTreeNodeSchema.optional(),
  screenshotBase64:z.string().max(11_000_000).optional(),
  screenshotMime:z.enum(screenshotMimes).optional(),
  notes:z.string().max(12000).optional(),
}).strict().superRefine((value,ctx)=>{
  if(Boolean(value.screenshotBase64)!==Boolean(value.screenshotMime))ctx.addIssue({code:'custom',message:'screenshotBase64 and screenshotMime must be supplied together'});
});
export type CalibrationSampleInput=z.infer<typeof calibrationSampleInputSchema>;

const extensions:Record<CalibrationSampleInput['screenshotMime']&string,string>={'image/png':'png','image/jpeg':'jpg','image/webp':'webp'};

export class CalibrationSampleStore {
  constructor(readonly directory:string){}
  async save(raw:unknown){
    const input=calibrationSampleInputSchema.parse(raw),savedAt=new Date().toISOString();
    await mkdir(this.directory,{recursive:true,mode:0o700});
    const {screenshotBase64,screenshotMime,...metadata}=input;
    let screenshot:{file:string;mime:string;sizeBytes:number}|undefined;
    if(screenshotBase64&&screenshotMime){
      const bytes=Buffer.from(screenshotBase64,'base64');
      if(!bytes.length||bytes.length>8*1024*1024||bytes.toString('base64')!==screenshotBase64)throw new StoreError('Invalid calibration screenshot',400);
      const file=`${input.sampleId}.${extensions[screenshotMime]}`;
      await writeFile(join(this.directory,`${file}.tmp`),bytes,{mode:0o600});
      await rename(join(this.directory,`${file}.tmp`),join(this.directory,file));
      screenshot={file,mime:screenshotMime,sizeBytes:bytes.length};
    }
    const document={...metadata,savedAt,...(screenshot?{screenshot}:{})};
    const path=join(this.directory,`${input.sampleId}.json`);
    await writeFile(`${path}.tmp`,JSON.stringify(document,null,2),{mode:0o600});
    await rename(`${path}.tmp`,path);
    return {ok:true as const,sampleId:input.sampleId,savedAt};
  }
  list(){
    mkdirSync(this.directory,{recursive:true,mode:0o700});
    const items=readdirSync(this.directory,{withFileTypes:true}).filter(entry=>entry.isFile()&&entry.name.endsWith('.json')).flatMap(entry=>{
      try{
        const path=join(this.directory,entry.name),value=JSON.parse(readFileSync(path,'utf8')) as Record<string,unknown>;
        const sampleId=String(value.sampleId??'');
        if(!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sampleId)||entry.name!==`${sampleId}.json`)return [];
        const screenshot=value.screenshot&&typeof value.screenshot==='object'?value.screenshot as {mime?:string;sizeBytes?:number}:undefined;
        return [{
          sampleId,capturedAt:String(value.capturedAt??''),savedAt:String(value.savedAt??''),deviceId:String(value.deviceId??''),platform:String(value.platform??''),packageName:String(value.packageName??''),
          ...(typeof value.activityName==='string'?{activityName:value.activityName}:{}),
          ...(typeof value.appVersionName==='string'?{appVersionName:value.appVersionName}:{}),
          ...(typeof value.appVersionCode==='number'?{appVersionCode:value.appVersionCode}:{}),
          screenWidth:Number(value.screenWidth),screenHeight:Number(value.screenHeight),
          ...(typeof value.densityDpi==='number'?{densityDpi:value.densityDpi}:{}),
          hasRawUiTree:Boolean(value.rawUiTree),hasScreenshot:Boolean(screenshot),
          ...(screenshot?{screenshotMime:screenshot.mime,screenshotBytes:screenshot.sizeBytes}:{}),
          ...(typeof value.notes==='string'?{notes:value.notes}:{}),
        }];
      }catch{return [];}
    });
    items.sort((a,b)=>(b.savedAt||b.capturedAt).localeCompare(a.savedAt||a.capturedAt)||b.capturedAt.localeCompare(a.capturedAt)||a.sampleId.localeCompare(b.sampleId));
    return {items,total:items.length};
  }
}

export function registerCalibrationSampleRoutes(app:FastifyInstance,input:{dataDir:string;owner:(request:FastifyRequest)=>void;store?:CalibrationSampleStore}){
  const store=input.store??new CalibrationSampleStore(join(input.dataDir,'calibration-samples'));
  app.post('/api/dev/calibration-samples',{bodyLimit:12*1024*1024},async(request,reply)=>{
    input.owner(request);
    const result=await store.save(request.body);
    return reply.code(201).send(result);
  });
  app.get('/api/dev/calibration-samples',async request=>{
    input.owner(request);
    return store.list();
  });
}
