import type {OcrBox} from '@mote/shared';

export type Bbox=OcrBox['bbox'];
export type TextLine={text:string;boxes:OcrBox[];bbox:Bbox};

const clamp=(value:number)=>Math.round(Math.max(0,Math.min(1,value))*1_000_000_000_000)/1_000_000_000_000;
const centerX=(box:Bbox)=>box.x+box.w/2;
const centerY=(box:Bbox)=>box.y+box.h/2;

export function polygonToBBox(polygon:readonly (readonly [number,number])[],screenWidth:number,screenHeight:number):Bbox{
  if(polygon.length<3||screenWidth<=0||screenHeight<=0)throw new Error('A polygon and positive screen dimensions are required');
  const xs=polygon.map(point=>point[0]/screenWidth),ys=polygon.map(point=>point[1]/screenHeight);
  const x=clamp(Math.min(...xs)),y=clamp(Math.min(...ys));
  return {x,y,w:clamp(Math.max(...xs)-x),h:clamp(Math.max(...ys)-y)};
}

export function unionBBox(boxes:readonly OcrBox[]):Bbox{
  const x=Math.min(...boxes.map(box=>box.bbox.x)),y=Math.min(...boxes.map(box=>box.bbox.y));
  const right=Math.max(...boxes.map(box=>box.bbox.x+box.bbox.w)),bottom=Math.max(...boxes.map(box=>box.bbox.y+box.bbox.h));
  return {x,y,w:Math.max(0,right-x),h:Math.max(0,bottom-y)};
}

function joinText(boxes:readonly OcrBox[]):string{
  return boxes.map(box=>box.text.trim()).filter(Boolean).join(' ').replace(/\s+([，。！？；：、）】》])/g,'$1').replace(/([（【《])\s+/g,'$1');
}

export function groupOcrLines(boxes:readonly OcrBox[],yTolerance=0.012):TextLine[]{
  const sorted=boxes.filter(box=>box.text.trim()).slice().sort((a,b)=>centerY(a.bbox)-centerY(b.bbox)||a.bbox.x-b.bbox.x);
  const lines:OcrBox[][]=[];
  for(const box of sorted){
    const line=lines.at(-1);
    if(!line){lines.push([box]);continue;}
    const previous=unionBBox(line);
    const threshold=Math.max(yTolerance,Math.min(previous.h,box.bbox.h)*0.65);
    if(Math.abs(centerY(previous)-centerY(box.bbox))<=threshold)line.push(box);
    else lines.push([box]);
  }
  return lines.map(line=>{
    line.sort((a,b)=>a.bbox.x-b.bbox.x);
    return {text:joinText(line),boxes:line,bbox:unionBBox(line)};
  }).sort((a,b)=>a.bbox.y-b.bbox.y||a.bbox.x-b.bbox.x);
}

export function bubbleSide(box:Bbox,screenMidpoint=0.5):'left'|'right'|'center'{
  const center=centerX(box);
  if(Math.abs(center-screenMidpoint)<0.035)return 'center';
  return center<screenMidpoint?'left':'right';
}

export const timestampTextPattern=/^(?:(?:昨天|今天|前天|星期[一二三四五六日天])\s*)?(?:\d{1,4}[年/-])?\d{1,2}(?::|：)\d{2}(?::\d{2})?(?:\s*[AP]M)?$/i;

export function isCenteredTimestampPill(line:Pick<TextLine,'text'|'bbox'>):boolean{
  return timestampTextPattern.test(line.text.trim())&&Math.abs(centerX(line.bbox)-0.5)<0.13&&line.bbox.w<0.62;
}

export interface KeyValueRow {key:string;value:string;line:TextLine}

export function extractKeyValueRows(boxes:readonly OcrBox[]):KeyValueRow[]{
  const rows:KeyValueRow[]=[];
  for(const line of groupOcrLines(boxes)){
    const labeled=line.text.match(/^([^:：]{1,40})[:：]\s*(.+)$/);
    if(labeled){rows.push({key:labeled[1]!.trim(),value:labeled[2]!.trim(),line});continue;}
    if(line.boxes.length>=2){
      const first=line.boxes[0]!,rest=line.boxes.slice(1);
      const value=joinText(rest);
      if(first.text.trim().length<=40&&value&&rest[0]!.bbox.x-first.bbox.x-first.bbox.w>0.015)
        rows.push({key:first.text.trim().replace(/[:：]$/,''),value,line});
    }
  }
  return rows;
}

export function lineCenterX(line:Pick<TextLine,'bbox'>):number{return centerX(line.bbox)}
export function lineCenterY(line:Pick<TextLine,'bbox'>):number{return centerY(line.bbox)}
