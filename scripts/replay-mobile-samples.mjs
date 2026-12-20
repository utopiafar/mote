import {existsSync,readdirSync,readFileSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {performance} from 'node:perf_hooks';
import {defaultAppLayoutParserRegistry,ocrBoxesFromTranscript} from '../apps/server/dist/mobile-layout-parsers/registry.js';

const box=(text,x,y,w,h=0.035)=>({text,bbox:{x,y,w,h}});
const node=(text,x,y,w,h,extra={})=>({text,bounds:{x,y,w,h},...extra});
const syntheticSamples=[
  {sampleId:'synthetic-wechat-chat',packageName:'com.tencent.mm',screenWidth:1080,screenHeight:2400,ocrBoxes:[
    box('项目讨论群(3)',0.32,0.035,0.38),box('10:20',0.45,0.14,0.1,0.025),box('设计稿已更新',0.06,0.24,0.34,0.05),box('收到，我来看一下',0.58,0.36,0.34,0.05),
  ]},
  {sampleId:'synthetic-alipay-receipt',packageName:'com.eg.android.AlipayGphone',screenWidth:1080,screenHeight:2400,capturedAt:'2026-12-19T12:40:00+08:00',ocrBoxes:[
    box('支付成功',0.38,0.08,0.24),box('¥48.50',0.35,0.18,0.3,0.06),box('商户全称：',0.08,0.36,0.2),box('示例餐饮有限公司',0.42,0.36,0.46),box('付款方式：',0.08,0.44,0.2),box('余额宝',0.42,0.44,0.3),box('交易时间：',0.08,0.52,0.2),box('2026年12月19日 12:30:45',0.42,0.52,0.5),box('交易单号：',0.08,0.6,0.2),box('2026121920004001110001',0.42,0.6,0.5),
  ]},
  {sampleId:'synthetic-xhs-note',packageName:'com.xingin.xhs',activityName:'com.xingin.matrix.notedetail.NoteDetailActivity',screenWidth:1200,screenHeight:2608,rawUiTree:{children:[
    node('合成作者',270,202,180,54,{viewId:'com.xingin.xhs:id/nickNameTV'}),node('合成笔记标题',45,1498,1110,59),node('这是一段用于验证确定性版面解析的合成正文，不包含任何真实样本。',45,1587,1110,180),
  ]}},
  {sampleId:'synthetic-xhs-feed',packageName:'com.xingin.xhs',activityName:'com.xingin.xhs.index.v2.IndexActivityV2',screenWidth:1200,screenHeight:2608,ocrBoxes:[
    box('合成卡片标题甲',0.04,0.35,0.4,0.05),box('合成作者甲',0.04,0.43,0.2),box('12',0.4,0.43,0.06),box('合成卡片标题乙',0.55,0.35,0.4,0.05),box('合成作者乙',0.55,0.43,0.2),box('24',0.9,0.43,0.06),
  ]},
  {sampleId:'synthetic-zhihu-article',packageName:'com.zhihu.android',activityName:'com.zhihu.android.mix.activity.ContentMixProfileActivity',screenWidth:1080,screenHeight:2400,ocrBoxes:[
    box('离线移动解析的架构边界',0.08,0.12,0.76,0.055),box('作者：示例作者',0.08,0.22,0.35),box('确定性几何规则先覆盖高置信度页面，并为正文保留足够的合成内容。',0.08,0.34,0.82,0.05),box('https://example.com/mobile-layout',0.08,0.44,0.76),
  ]},
  {sampleId:'synthetic-bilibili-video',packageName:'tv.danmaku.bili',activityName:'com.bilibili.ship.theseus.detail.UnitedBizDetailsActivity',screenWidth:1200,screenHeight:2608,ocrBoxes:[
    box('合成视频标题',0.04,0.4,0.7,0.05),box('UP主：合成创作者',0.04,0.48,0.4),box('播放：1200',0.04,0.55,0.2),box('点赞：24',0.28,0.55,0.2),box('投币：6',0.52,0.55,0.18),box('这是一段合成视频简介，用于验证媒体结构化字段。',0.04,0.64,0.8,0.05),
  ]},
  {sampleId:'synthetic-idlefish-listing',packageName:'com.taobao.idlefish',activityName:'com.idlefish.flutterbridge.flutterboost.boost.FishFlutterBoostActivity',screenWidth:1200,screenHeight:2608,ocrBoxes:[
    box('合成商品标题',0.04,0.28,0.7,0.05),box('¥42.50',0.04,0.38,0.3,0.06),box('卖家：合成卖家',0.04,0.48,0.35),box('发货地：合成地区',0.04,0.55,0.4),box('几乎全新',0.04,0.62,0.2),
  ]},
  {sampleId:'synthetic-lark-chat',packageName:'com.ss.android.lark',activityName:'com.ss.android.lark.chatwindow.ChatWindowActivity',screenWidth:1200,screenHeight:2608,ocrBoxes:[
    box('合成项目群(3)',0.32,0.06,0.36),box('10:20',0.45,0.14,0.1,0.025),box('合成成员',0.06,0.21,0.18,0.025),box('合成对方消息',0.06,0.26,0.35,0.05),box('合成本人消息',0.6,0.38,0.34,0.05),box('输入消息',0.35,0.93,0.3),
  ]},
  {sampleId:'synthetic-unmatched',packageName:'com.example.other',screenWidth:1080,screenHeight:2400,ocrBoxes:[box('普通文本',0.1,0.2,0.4)]},
];

function parseArguments(argv){
  let directory,noOcr=false;
  for(let index=0;index<argv.length;index++){
    if(argv[index]==='--samples-dir'){
      if(!argv[index+1])throw new Error('missing_samples_dir');
      directory=resolve(argv[++index]);
    }else if(argv[index]==='--no-ocr')noOcr=true;
    else if(index===0&&!argv[index].startsWith('-'))directory=resolve(argv[index]);
    else throw new Error('invalid_arguments');
  }
  return {directory,noOcr};
}

function loadSamples(directory){
  if(!directory)return syntheticSamples;
  return readdirSync(directory,{withFileTypes:true}).filter(entry=>entry.isFile()&&entry.name.endsWith('.json')).map(entry=>{
    const sample=JSON.parse(readFileSync(join(directory,entry.name),'utf8'));
    return {...sample,sampleId:sample.sampleId??entry.name.slice(0,-5),directory};
  });
}

function parseInput(sample){
  return {
    packageName:String(sample.packageName??''),screenWidth:Number(sample.screenWidth),screenHeight:Number(sample.screenHeight),
    ...(sample.activityName?{activityName:sample.activityName}:{}),...(sample.appVersionName?{appVersionName:sample.appVersionName}:{}),
    ...(sample.appVersionCode!==undefined?{appVersionCode:sample.appVersionCode}:{}),...(sample.densityDpi?{densityDpi:sample.densityDpi}:{}),
    ...(sample.capturedAt?{capturedAt:sample.capturedAt}:{}),...(sample.rawUiTree?{rawUiTree:sample.rawUiTree}:{}),...(sample.ocrBoxes?{ocrBoxes:sample.ocrBoxes}:{}),
  };
}

function coverage(result){
  const fact=result.fact;
  if(!fact)return {covered:0,total:0};
  const fields=fact.kind==='chat_session'?['app','chatTitle','messages']:
    fact.kind==='payment_receipt'?['app','amount','currency','merchant']:
    fact.kind==='order_record'?['app','merchant','items']:
    fact.kind==='content_view'?['app','title','author','bodyPreview']:
    fact.kind==='content_feed'?['app','title','items']:
    fact.kind==='media_view'?['app','title','author','stats']:
    fact.kind==='product_listing'?['app','title','price','currency','seller']:['app','body'];
  const covered=fields.filter(field=>{const value=fact[field];return value!==undefined&&value!==null&&(!Array.isArray(value)||value.length>0)&&(typeof value!=='object'||Array.isArray(value)||Object.keys(value).length>0);}).length;
  return {covered,total:fields.length};
}

function screenshotPath(sample){
  const file=sample.screenshot?.file;
  if(!sample.directory||typeof file!=='string'||basename(file)!==file)return undefined;
  const path=join(sample.directory,file);
  return existsSync(path)?path:undefined;
}

function createOfflineOcr(directory){
  const profile=dirname(dirname(directory)),modelRoot=join(profile,'models','ocr'),runtime=join(profile,'media-runtime','ocr');
  if(!existsSync(join(modelRoot,'complete.json'))||!existsSync(runtime))return undefined;
  const candidates=[process.env.MOTE_OCR_PYTHON,...readdirSync(runtime,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&entry.name.startsWith('environment-')).map(entry=>join(runtime,entry.name,'bin','python')).sort().reverse()].filter(Boolean);
  const python=candidates.find(candidate=>existsSync(candidate));
  if(!python)return undefined;
  const script=fileURLToPath(new URL('replay-mobile-ocr.py',import.meta.url));
  const child=spawn(python,[script,'--model-root',modelRoot],{cwd:dirname(script),env:{PATH:process.env.PATH??'',HOME:process.env.HOME??'',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',DO_NOT_TRACK:'1',PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK:'True'},stdio:['pipe','pipe','ignore']});
  const iterator=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let failed=false;child.on('error',()=>{failed=true;});child.on('exit',()=>{failed=true;});
  return {
    async recognize(path){
      if(failed)throw new Error('ocr_unavailable');
      child.stdin.write(`${JSON.stringify({imagePath:path})}\n`);
      const {value,done}=await iterator.next();
      if(done||failed)throw new Error('ocr_unavailable');
      const response=JSON.parse(value);
      if(!response.ok)throw new Error('ocr_failed');
      return response.transcript;
    },
    close(){child.stdin.end();child.kill();},
  };
}

const {directory,noOcr}=parseArguments(process.argv.slice(2)),samples=loadSamples(directory),groups=new Map();
const ocrTargets=new Set(['com.xingin.xhs','com.zhihu.android','tv.danmaku.bili','com.taobao.idlefish','com.ss.android.lark']);
let ocrRunner,ocrAttempts=0,ocrUnavailable=0;
try{
  for(const sample of samples){
    const started=performance.now(),app=String(sample.packageName??'unknown');
    let result,usedOcr=Boolean(sample.ocrBoxes?.length&&!sample.rawUiTree);
    try{result=defaultAppLayoutParserRegistry.parse(parseInput(sample));}catch{result={matched:false,confidence:0,parserId:'replay',parserVersion:'1',diagnostics:['parse_error']};}
    if(directory&&!noOcr&&!result.matched&&ocrTargets.has(app)&&screenshotPath(sample)){
      try{
        ocrRunner??=createOfflineOcr(directory);
        if(!ocrRunner)throw new Error('ocr_unavailable');
        ocrAttempts++;
        const transcript=await ocrRunner.recognize(screenshotPath(sample));
        const converted=ocrBoxesFromTranscript(transcript);
        if(converted.boxes.length){
          const base=parseInput(sample);usedOcr=true;
          result=defaultAppLayoutParserRegistry.parse({...base,screenWidth:converted.screenWidth??base.screenWidth,screenHeight:converted.screenHeight??base.screenHeight,ocrBoxes:converted.boxes});
        }
      }catch{ocrUnavailable++;}
    }
    const elapsed=performance.now()-started,group=groups.get(app)??{total:0,matched:0,confidence:0,covered:0,fields:0,elapsed:0,channels:{ui_tree:0,ocr:0,hybrid:0},unmatched:0};
    group.total++;group.elapsed+=elapsed;
    if(result.matched&&result.fact){
      group.matched++;group.confidence+=result.confidence;const current=coverage(result);group.covered+=current.covered;group.fields+=current.total;
      const channel=result.channel??(usedOcr?'ocr':'ui_tree');group.channels[channel]++;
    }else group.unmatched++;
    groups.set(app,group);
  }
}finally{ocrRunner?.close();}

console.log(directory?`Local replay: ${samples.length} samples (sanitized aggregate only)`:`Synthetic replay: ${samples.length} built-in samples`);
for(const [app,group] of [...groups].sort(([a],[b])=>a.localeCompare(b))){
  const matchRate=group.total?group.matched/group.total*100:0,confidence=group.matched?group.confidence/group.matched:0,fieldCoverage=group.fields?group.covered/group.fields*100:0,averageMs=group.elapsed/group.total;
  console.log(`\n${app}\n  samples: ${group.total}\n  matched: ${group.matched}/${group.total} (${matchRate.toFixed(1)}%)\n  required-field coverage: ${fieldCoverage.toFixed(1)}%\n  average confidence: ${confidence.toFixed(3)}\n  average frame time: ${averageMs.toFixed(1)} ms\n  channels: ui_tree=${group.channels.ui_tree} ocr=${group.channels.ocr} hybrid=${group.channels.hybrid}\n  unmatched: ${group.unmatched}`);
}
if(directory)console.log(`\nOCR fallback: attempts=${ocrAttempts} unavailable=${ocrUnavailable}`);
