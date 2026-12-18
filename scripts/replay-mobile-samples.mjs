import {readdirSync,readFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {defaultAppLayoutParserRegistry} from '../apps/server/dist/mobile-layout-parsers/registry.js';

const box=(text,x,y,w,h=0.035)=>({text,bbox:{x,y,w,h}});
const syntheticSamples=[
  {sampleId:'synthetic-wechat-chat',packageName:'com.tencent.mm',screenWidth:1080,screenHeight:2400,ocrBoxes:[
    box('项目讨论群(3)',0.32,0.035,0.38),box('10:20',0.45,0.14,0.1,0.025),box('设计稿已更新',0.06,0.24,0.34,0.05),box('收到，我来看一下',0.58,0.36,0.34,0.05),
  ]},
  {sampleId:'synthetic-alipay-receipt',packageName:'com.eg.android.AlipayGphone',screenWidth:1080,screenHeight:2400,capturedAt:'2026-12-19T12:40:00+08:00',ocrBoxes:[
    box('支付成功',0.38,0.08,0.24),box('¥48.50',0.35,0.18,0.3,0.06),box('商户全称：',0.08,0.36,0.2),box('示例餐饮有限公司',0.42,0.36,0.46),box('付款方式：',0.08,0.44,0.2),box('余额宝',0.42,0.44,0.3),box('交易时间：',0.08,0.52,0.2),box('2026年12月19日 12:30:45',0.42,0.52,0.5),box('交易单号：',0.08,0.6,0.2),box('2026121920004001110001',0.42,0.6,0.5),
  ]},
  {sampleId:'synthetic-article',packageName:'com.zhihu.android',screenWidth:1080,screenHeight:2400,ocrBoxes:[
    box('离线移动解析的架构边界',0.08,0.12,0.76,0.055),box('作者：示例作者',0.08,0.22,0.35),box('确定性几何规则先覆盖高置信度页面。',0.08,0.34,0.82,0.05),box('https://example.com/mobile-layout',0.08,0.44,0.76),
  ]},
  {sampleId:'synthetic-unmatched',packageName:'com.example.other',screenWidth:1080,screenHeight:2400,ocrBoxes:[box('普通文本',0.1,0.2,0.4)]},
];

function loadSamples(directory){
  if(!directory)return syntheticSamples;
  return readdirSync(directory,{withFileTypes:true}).filter(entry=>entry.isFile()&&entry.name.endsWith('.json')).map(entry=>{
    const sample=JSON.parse(readFileSync(join(directory,entry.name),'utf8'));
    return {...sample,sampleId:sample.sampleId??entry.name.slice(0,-5)};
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
  const fields=fact.kind==='chat_session'?['app','chatTitle','messages']:fact.kind==='payment_receipt'?['app','amount','currency','merchant']:fact.kind==='order_record'?['app','merchant','items']:fact.kind==='content_view'?['app','title']:['app','body'];
  const covered=fields.filter(field=>{const value=fact[field];return value!==undefined&&value!==null&&(!Array.isArray(value)||value.length>0);}).length;
  return {covered,total:fields.length};
}

const directory=process.argv[2]?resolve(process.argv[2]):undefined;
const samples=loadSamples(directory),groups=new Map();
for(const sample of samples){
  let result;
  try{result=defaultAppLayoutParserRegistry.parse(parseInput(sample));}catch(error){result={matched:false,confidence:0,parserId:'replay',parserVersion:'1',diagnostics:[error instanceof Error?error.message:String(error)]};}
  const app=String(sample.packageName??'unknown'),group=groups.get(app)??{total:0,matched:0,confidence:0,covered:0,fields:0,failures:[]};
  group.total++;
  if(result.matched){group.matched++;group.confidence+=result.confidence;const current=coverage(result);group.covered+=current.covered;group.fields+=current.total;}
  else group.failures.push(`${sample.sampleId}: ${(result.diagnostics??['no_parser_matched']).join(', ')}`);
  groups.set(app,group);
}
console.log(directory?`Replayed ${samples.length} samples from ${directory}`:`Replayed ${samples.length} built-in synthetic samples`);
for(const [app,group] of [...groups].sort(([a],[b])=>a.localeCompare(b))){
  const matchRate=group.total?group.matched/group.total*100:0,confidence=group.matched?group.confidence/group.matched:0,fieldCoverage=group.fields?group.covered/group.fields*100:0;
  console.log(`\n${app}\n  matched: ${group.matched}/${group.total} (${matchRate.toFixed(1)}%)\n  average confidence: ${confidence.toFixed(3)}\n  required-field coverage: ${fieldCoverage.toFixed(1)}%`);
  for(const failure of group.failures)console.log(`  FAILED ${failure}`);
}
