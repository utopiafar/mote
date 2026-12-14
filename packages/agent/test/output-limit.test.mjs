import {writeMessagesResponse} from '../../../scripts/fixtures/messages-provider.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createAgent,AgentResponseError} from '../dist/index.js';
const record={id:'11111111-1111-4111-8111-111111111111',capturedAt:'2026-09-16T00:00:00Z',appName:'Generated notes',ocrText:'A generated document review was completed.'};
const reader={search:async()=>[record],timeline:async()=>({items:([record]),nextCursor:null}),evidence:async()=>[record],activity:async()=>({captures:0}),devices:async()=>[]};

for(const protocol of ['deepseek','openai-completions']) {
for(const exhaustedAgain of [false,true])test(`${protocol} typed output exhaustion ${exhaustedAgain?'fails explicitly after three corrections':'retries a shorter complete answer'} without accepting a truncated turn`,{timeout:30000},async()=>{
 const requests=[];
 const provider=createServer(async(req,res)=>{
  let raw='';for await(const part of req)raw+=part;requests.push(JSON.parse(raw));const turn=requests.length;
  if(protocol==='deepseek'){writeMessagesResponse(res,{stage:turn-1,model:'generated',tool:turn===1?{name:'search_context',args:{query:'generated'}}:undefined,text:JSON.stringify({answer:`Completed the generated review. [${record.id}]`,citationIds:[record.id]}),stopReason:turn===2||exhaustedAgain?'max_tokens':'end_turn',reasoning:true});return;}
  const delta=turn===1?{role:'assistant',tool_calls:[{index:0,id:'discover',type:'function',function:{name:'search_context',arguments:'{"query":"generated"}'}}]}:{role:'assistant',content:JSON.stringify({answer:`Completed the generated review. [${record.id}]`,citationIds:[record.id]})};
  res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(`data: ${JSON.stringify({choices:[{index:0,delta,finish_reason:null}]})}\n\n`);
  res.end(`data: ${JSON.stringify({choices:[{index:0,delta:{},finish_reason:turn===1?'tool_calls':turn===2||exhaustedAgain?'length':'stop'}]})}\n\ndata: [DONE]\n\n`);
 });
 await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
 const agent=createAgent({reader,protocol,model:'generated',apiKey:'synthetic',baseUrl:`http://127.0.0.1:${provider.address().port}`,maxTokens:65536,agentTimeoutMs:20000});
 try{
  if(exhaustedAgain)await assert.rejects(agent.query({question:'总结我最近都干了啥'}),e=>e instanceof AgentResponseError&&e.reason==='output_limit');
  else {const result=await agent.query({question:'总结我最近都干了啥'});assert.equal(result.citations[0].id,record.id);assert.equal(result.trace.length,1);}
  assert.equal(requests.length,exhaustedAgain?5:3,'Initial tool discovery plus initial output and at most three corrections');
  assert.equal(requests[0].max_tokens,65536);
  const input=JSON.parse(text(requests[0].messages.find(m=>m.role==='user')));assert.equal(input.request,'总结我最近都干了啥');assert.equal(input.responseMode,'answer');
  const correction=JSON.parse(text(requests[2].messages.filter(m=>m.role==='user').at(-1)));
  assert.equal(correction.responseMode,'answer');assert.equal(correction.outputBudget,65536);assert.match(correction.recovery,/shorter/);assert.match(correction.presentation,/Do not serialize/);
  assert.ok(hasToolResult(requests[2].messages),'Evidence remains in the same session');
 }finally{await agent.close();provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));}
});

test(`${protocol} host validation receives original evidence and sends trusted feedback in the existing conversation`,{timeout:30000},async()=>{
 const requests=[];let validations=0;
 const provider=createServer(async(req,res)=>{
  let raw='';for await(const part of req)raw+=part;requests.push(JSON.parse(raw));const first=requests.length===1;
  if(protocol==='deepseek'){writeMessagesResponse(res,{stage:requests.length-1,model:'generated',tool:first?{name:'search_context',args:{query:'generated'}}:undefined,text:JSON.stringify({answer:`Generated review. [${record.id}]`,citationIds:[record.id]}),reasoning:true});return;}
  const delta=first?{role:'assistant',tool_calls:[{index:0,id:'discover',type:'function',function:{name:'search_context',arguments:'{"query":"generated"}'}}]}:{role:'assistant',content:JSON.stringify({answer:`Generated review. [${record.id}]`,citationIds:[record.id]})};
  res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(`data: ${JSON.stringify({choices:[{index:0,delta,finish_reason:null}]})}\n\n`);res.end(`data: ${JSON.stringify({choices:[{index:0,delta:{},finish_reason:first?'tool_calls':'stop'}]})}\n\ndata: [DONE]\n\n`);
 });await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
 const agent=createAgent({reader,protocol,model:'generated',apiKey:'synthetic',baseUrl:`http://127.0.0.1:${provider.address().port}`,agentTimeoutMs:20000});
 try{await agent.query({question:'Generated review',validateOutput:()=>++validations<=3?{code:['quote_ambiguous','quote_not_found','coverage'][validations-1],feedback:'Candidate 0 span 0: generated correction '+validations}:undefined});assert.equal(validations,4);assert.equal(requests.length,5);for(let i=0;i<3;i++)assert.match(text(requests[i+2].messages.filter(m=>m.role==='user').at(-1)),new RegExp(['quote_ambiguous','quote_not_found','coverage'][i]));const messages=requests[4].messages;assert.ok(hasToolResult(messages));assert.match(text(messages.filter(m=>m.role==='user').at(-1)),/coverage/);}finally{await agent.close();provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));}
});

}

function text(message){return typeof message.content==='string'?message.content:message.content.find(block=>block.type==='text').text;}
function hasToolResult(messages){return messages.some(m=>m.role==='tool'||Array.isArray(m.content)&&m.content.some(block=>block.type==='tool_result'));}

for(const protocol of ['deepseek','openai-completions']){
 test(`${protocol} strips unexecuted tool calls from history when max_tokens interrupts a tool turn`,{timeout:30000},async()=>{
  const requests=[];
  const provider=createServer(async(req,res)=>{
   let raw='';for await(const part of req)raw+=part;requests.push(JSON.parse(raw));const turn=requests.length;
   if(protocol==='deepseek'){
    if(turn===1){
     res.writeHead(200,{'Content-Type':'text/event-stream'});
     const send=v=>res.write(`event: ${v.type}\ndata: ${JSON.stringify(v)}\n\n`);
     send({type:'message_start',message:{id:'trunc-1',type:'message',role:'assistant',model:'generated',content:[],stop_reason:null,usage:{input_tokens:80,output_tokens:0}}});
     send({type:'content_block_start',index:0,content_block:{type:'tool_use',id:'call_truncated',name:'search_context',input:{}}});
     send({type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"query":"gen'}});
     send({type:'content_block_stop',index:0});
     send({type:'message_delta',delta:{stop_reason:'max_tokens',stop_sequence:null},usage:{output_tokens:40}});
     send({type:'message_stop'});res.end();
     return;
    }
    writeMessagesResponse(res,{stage:turn-1,model:'generated',text:JSON.stringify({answer:'Recovered cleanly after truncated tool call.',citationIds:[]}),stopReason:'end_turn',reasoning:false});
    return;
   }
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   const delta=turn===1
    ? {role:'assistant',tool_calls:[{index:0,id:'call_truncated',type:'function',function:{name:'search_context',arguments:'{"query":"gen'}}]}
    : {role:'assistant',content:JSON.stringify({answer:'Recovered cleanly after truncated tool call.',citationIds:[]})};
   res.write(`data: ${JSON.stringify({choices:[{index:0,delta,finish_reason:null}]})}\n\n`);
   res.end(`data: ${JSON.stringify({choices:[{index:0,delta:{},finish_reason:turn===1?'length':'stop'}]})}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const agent=createAgent({reader,protocol,model:'generated',apiKey:'synthetic',baseUrl:`http://127.0.0.1:${provider.address().port}`,maxTokens:4096,agentTimeoutMs:20000});
  try{
   const result=await agent.query({question:'Summarize recent notes'});
   assert.equal(result.answer,'Recovered cleanly after truncated tool call.');
   assert.equal(requests.length,2);
   const repairMessages=requests[1].messages;
   const hasDanglingToolCall=repairMessages.some(m=>m.role==='assistant'&&(Array.isArray(m.tool_calls)&&m.tool_calls.length>0||Array.isArray(m.content)&&m.content.some(b=>b.type==='tool_use')));
   assert.equal(hasDanglingToolCall,false,'repair history must not retain unexecuted tool calls after max_tokens');
   const systemText=protocol==='deepseek'?requests[0].system:requests[0].messages.find(m=>m.role==='system').content;
   assert.match(systemText,/Return ONLY one valid JSON object matching this exact JSON Schema/,'DSH forwards outputSchema guidance');
  }finally{await agent.close();provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));}
 });
}

test('http-runner rejects malformed tool call JSON arguments with invalid_tool_arguments instead of executing empty args',async()=>{
 const requests=[];let searchCalls=0;
 const countingReader={...reader,search:async()=>{searchCalls++;return [record];}};
 const provider=createServer(async(req,res)=>{
  let raw='';for await(const part of req)raw+=part;requests.push(JSON.parse(raw));const turn=requests.length;
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  if(turn===1){
   res.write(`data: ${JSON.stringify({choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'call_bad',type:'function',function:{name:'search_context',arguments:'{"query": "unterminated'}}]},finish_reason:null}]})}\n\n`);
   res.end(`data: ${JSON.stringify({choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})}\n\ndata: [DONE]\n\n`);
   return;
  }
  res.write(`data: ${JSON.stringify({choices:[{index:0,delta:{role:'assistant',content:JSON.stringify({answer:'Handled invalid tool arguments.',citationIds:[]})},finish_reason:null}]})}\n\n`);
  res.end(`data: ${JSON.stringify({choices:[{index:0,delta:{},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`);
 });
 await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
 const agent=createAgent({reader:countingReader,protocol:'openai-completions',model:'generated',apiKey:'synthetic',baseUrl:`http://127.0.0.1:${provider.address().port}`,agentTimeoutMs:20000});
 try{
  const result=await agent.query({question:'Check malformed tool call'});
  assert.equal(result.answer,'Handled invalid tool arguments.');
  assert.equal(searchCalls,0,'malformed tool JSON must not execute the underlying tool with {}');
  const toolReply=requests[1].messages.find(m=>m.role==='tool'&&m.tool_call_id==='call_bad');
  assert.ok(toolReply);
  assert.equal(JSON.parse(toolReply.content).toolError.code,'invalid_tool_arguments');
 }finally{await agent.close();provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));}
});
