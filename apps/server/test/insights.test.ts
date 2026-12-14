import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildContextEnvelope,prepareTaskContext,skillCatalog} from '@mote/agent';
import {staticReportHtml,insightResult,validateInsightOutput} from '../src/insights.js';
import {SEMANTIC_EXTRACTION_PROMPT} from '../src/semantic-extraction.js';
import modelPrompts from '../src/model-prompts.json' with {type:'json'};

const id='11111111-1111-4111-8111-111111111111',missing='22222222-2222-4222-8222-222222222222';
test('plain text and malformed JSON request repair instead of completing without a report',()=>{
 for(const answer of ['Generated ordinary prose','{broken JSON','{}','null','{"title":"Generated","markdown":"","html":"<p>Empty</p>"}']){
  const value={answer,citations:[],trace:[],runId:'generated-invalid-report'};
  assert.throws(()=>insightResult(value),{statusCode:502});
  assert.equal(validateInsightOutput(value)?.code,'insight_shape');
 }
 assert.equal(validateInsightOutput({answer:JSON.stringify({title:'Generated',markdown:'No evidence in this generated window.',html:'<p>No evidence in this generated window.</p>'}),citations:[],trace:[],runId:'generated-valid-report'}),undefined);
});
test('registered insight descriptor assembles a partial snapshot and its report passes host validation',()=>{
 const sourceStates=Array.from({length:32},(_,i)=>({sourceId:'generated-source-'+i,state:'ready'})),snapshot={version:3,seriesId:'generated-series',asOf:'2026-10-01T00:00:00Z',scope:{after:'2026-09-01T00:00:00Z',before:'2026-10-01T00:00:00Z',timeZone:'UTC'},coverage:{sourceStates,limitations:['generated_partial']}};
 const input={question:'Generated review',skill:'personal-insight',responseMode:'personal-insight',insightSnapshot:snapshot},prepared=prepareTaskContext(input),envelope=buildContextEnvelope(input,[]);
 assert.equal(prepared.id,'insight');assert.equal(prepared.version,'1');assert.equal(prepared.responseMode,'personal-insight');assert.equal(prepared.skill?.version,'1.0.6');
 assert.equal(envelope.taskId,'insight');assert.deepEqual(envelope.taskProfile,{output:'personal-insight',retrieval:'archive'});assert.equal(envelope.hostInsightSnapshot.coverage.sourceStates.length,30);assert.equal(envelope.hostInsightSnapshot.coverage.sourceStatesTotal,32);assert.equal(envelope.hostInsightSnapshot.coverage.sourceStatesTruncated,true);
 const candidate={answer:JSON.stringify({title:'Generated partial review',markdown:'Only the inspected samples are described.',html:'<p>Only the inspected samples are described.</p>'}),citations:[],trace:[],runId:'generated-insight'};
 assert.equal(validateInsightOutput(candidate),undefined);assert.equal(snapshot.coverage.sourceStates.length,32,'assembly never mutates the host snapshot');
});
test('stored report provenance identifies the selected insight policy version',()=>{
  const result=insightResult({answer:JSON.stringify({title:'Generated recap',markdown:`A bounded observation [${id}]`,html:`<p>A bounded observation [${id}]</p>`}),citations:[{id,capturedAt:'2026-01-01T00:00:00Z',appName:'Generated',excerpt:'Generated fixture'}],trace:[],runId:'generated-run'});
  assert.equal(result.artifact?.skillId,'personal-insight');
  assert.equal(result.artifact?.skillVersion,skillCatalog().find(skill=>skill.id==='personal-insight')?.version);
});
test('work citations keep exact delivered passage coordinates in saved reports',()=>{
  const coordinates={id,offset:12,length:28};
  const report={title:'Generated work',markdown:`Supported [${id}]`,html:`<a href="#evidence-${id}">Original</a>`,citationPassages:[coordinates]};
  const candidate={answer:JSON.stringify(report),citations:[{id,capturedAt:'2026-01-01T00:00:00Z',appName:'Generated',excerpt:'Generated fixture'}],
    trace:[{tool:'material_read',arguments:{includeWorkRecords:true},count:1}],runId:'generated-work',evidenceReadRanges:[coordinates]};
  assert.deepEqual(insightResult(candidate).citations[0].passage,{offset:12,length:28});
  for(const ranges of [[],[{id,offset:11,length:29}],[{id:missing,offset:12,length:28}]]){
    assert.equal(validateInsightOutput({...candidate,evidenceReadRanges:ranges})?.code,'insight_passage');
  }
  assert.equal(validateInsightOutput({...candidate,answer:JSON.stringify({...report,citationPassages:[coordinates,coordinates]})})?.code,'insight_passage');
  assert.equal(validateInsightOutput({...candidate,answer:JSON.stringify({...report,citationPassages:[]})})?.code,'insight_passage');
  assert.equal(validateInsightOutput({...candidate,trace:[],evidenceReadRanges:[],answer:JSON.stringify({...report,citationPassages:[]})}),undefined);
});
test('HTML report citations follow the same retrieved-ID boundary as its Markdown fallback',()=>{
  const result={answer:JSON.stringify({title:'Generated report',markdown:`Supported [${id}]`,html:`<p>Unsupported [${missing}]</p>`}),citations:[{id,capturedAt:'2026-01-01T00:00:00Z',appName:'Generated',excerpt:'Generated fixture'}],trace:[],runId:'generated-run'};
  assert.throws(()=>insightResult(result),/not retrieved/);
  assert.throws(()=>staticReportHtml(`<p>&#91;<span>${missing}</span>&#93;</p>`,[id]),/not retrieved/);
  assert.throws(()=>staticReportHtml(`<p>[${id.slice(0,8)}]</p>`,[id]),/truncated/);
  assert.throws(()=>staticReportHtml(`<p>[${missing}](ordinary visible text)</p>`,[id]),/not retrieved/);
});

test('HTML report validation handles formatted visible references without treating styles or code examples as prose',()=>{
  const html=staticReportHtml(`<style>p[data-label="[${missing}]"]{color:green}</style><p>&#91;<strong>${id}</strong>&#93;</p><pre>[${missing}]</pre><code>[${missing}]</code>`,[id]);
  assert.match(html,/color:green/);assert.match(html,new RegExp(`<strong>${id}</strong>`));assert.match(html,new RegExp(`<pre>\\[${missing}\\]</pre>`));
});

test('localized insight/file-summary prompts and semantic extraction prompt require second-person voice for confirmed owner without fabricating identity',()=>{
  const locales=['zh-CN','en','de','es','fr','ja','ru'] as const;
  const secondPersonPattern=/第二人称|second person|zweiten Person|segunda persona|deuxième personne|二人称|втором лице/i;
  for(const key of ['defaultInsight','fileSummary','scheduledInsight'] as const){
    for(const locale of locales){
      assert.match(modelPrompts[key][locale],secondPersonPattern,`${key}.${locale} instructs second-person voice`);
    }
  }
  assert.match(SEMANTIC_EXTRACTION_PROMPT,/second person/);
  assert.match(SEMANTIC_EXTRACTION_PROMPT,/third parties in third person/i);
  assert.match(SEMANTIC_EXTRACTION_PROMPT,/unverified speakers neutral/i);
});

test('insightResult and validateInsightOutput support host-jailed reportFiles with bare title JSON and edit_report_file citation repair hints',()=>{
  const files={markdown:`# Weekly Recap\n\nObserved progress [${id}].`,html:`<!doctype html><html><body><p>Observed progress [${id}].</p></body></html>`};
  const bare={answer:JSON.stringify({title:'Weekly Recap',extraNote:'stripped'}),citations:[{id,capturedAt:'2026-01-01T00:00:00Z',appName:'Generated',excerpt:'Generated fixture'}],trace:[],runId:'generated-file-backed'};
  assert.equal(validateInsightOutput(bare,files),undefined);
  const parsed=insightResult(bare,files);
  assert.equal(parsed.answer,files.markdown);
  assert.equal(parsed.artifact?.title,'Weekly Recap');
  assert.match(parsed.artifact!.html,new RegExp(id));
  // Bad citation in HTML slot returns an actionable edit_report_file hint.
  const badFiles={...files,html:`<p>Fabricated [${missing}]</p>`};
  const issue=validateInsightOutput(bare,badFiles);
  assert.equal(issue?.code,'insight_citations');
  assert.match(issue!.feedback,/edit_report_file/);
  // Host-owned authority keys remain rejected.
  const forged={...bare,answer:JSON.stringify({title:'Forged',citationIds:[id]})};
  assert.throws(()=>insightResult(forged,files),{statusCode:502});
});
