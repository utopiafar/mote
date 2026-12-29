import assert from 'node:assert/strict';
import test from 'node:test';
import * as policy from '../src/memory-attribution.js';
import {explanation,offer} from './fixtures/memory-semantic.js';

// Resolve inside the test so a missing RED export cannot prevent any pipeline test from running.
function classify(proposal:unknown,linked:readonly unknown[]){
  const gate=Reflect.get(policy,'classifyAttributionAssessment');
  assert.equal(typeof gate,'function','the candidate must export its own pure structural gate for shadow use');
  return gate(proposal,linked);
}
function freeze(value:unknown){
  if(value&&typeof value==='object'){
    for(const field of Object.values(value))freeze(field);
    Object.freeze(value);
  }
}
const first=offer('deck','fallback');
const displayed={...first.question,reason:explanation};
const paraphrase={question:{...offer('radio','quoted','attribution').question,
  prompt:'Al oír la orden desde el puente, ¿a quién pertenece la voz de fondo?',
  choices:[{id:'bridge',label:'交班后接手舵轮的那位船员',answer:'这句话听起来像是接班后在驾驶台值守的那个人说的。'}]}};

test('semantic shadow preserves every link and finds a later origin without judging language or returning evidence',()=>{
  const linked=[paraphrase,first,offer('mast','obligation'),offer('bow','fallback disclosure'),offer('stern','plain')];
  freeze(displayed);freeze(linked);
  const expected={presented:'assess',members:linked.map(()=>'assess'),matched:true,disposition:'assess'};
  assert.deepEqual(classify(displayed,linked),expected);
  assert.deepEqual(classify(displayed,linked),expected);
  assert.deepEqual(classify(displayed,[{...first,question:{...first.question,reason:null}}]),
    {...expected,members:['assess']});
  assert.deepEqual(classify(displayed,[{...first,reason:'Different member description',question:displayed}]),
    {...expected,members:['assess']});
});

test('semantic shadow keeps explicit protections on either side of the origin and never short-circuits the inventory',()=>{
  for(const reserved of [
    {...displayed,purpose:'decision'},{...displayed,purpose:'permission'},{...displayed,purpose:'external_action'},
    {...displayed,choices:[{id:'mine',declaration:'my_words'}]},
    {...displayed,choices:[{id:'other',declaration:'not_my_words'}]},
  ]){
    assert.deepEqual(classify(displayed,[first,{question:reserved},paraphrase]),
      {presented:'assess',members:['assess','owner_required','assess'],matched:true,disposition:'owner_required'});
    assert.deepEqual(classify(reserved,[{question:reserved},first]),
      {presented:'owner_required',members:['owner_required','assess'],matched:true,disposition:'owner_required'});
    assert.deepEqual(classify(reserved,[first]),
      {presented:'owner_required',members:['assess'],matched:Boolean(reserved.purpose),disposition:'owner_required'});
  }
});

test('semantic shadow rejects damaged rows, empty inventories and prompt-only matches',()=>{
  assert.deepEqual(classify(displayed,[]),{presented:'assess',members:[],matched:false,disposition:'ineligible'});
  const [choice]=displayed.choices;
  for(const question of [undefined,{...displayed,prompt:'  '},{...displayed,choices:undefined},
    {...displayed,choices:[{...choice,answer:' '}]},{...displayed,choices:[{...choice,label:''}]},
    {...displayed,choices:[choice,choice]},{...displayed,purpose:'unspecified'},{...displayed,reason:42}]){
    assert.deepEqual(classify(displayed,[first,{question},paraphrase]),
      {presented:'assess',members:['assess','ineligible','assess'],matched:true,disposition:'ineligible'});
  }
  assert.deepEqual(classify({...displayed,prompt:' '},[first]),
    {presented:'ineligible',members:['assess'],matched:false,disposition:'ineligible'});
  for(const different of [{reason:'Changed explanation'},{choices:[...displayed.choices].reverse()},
    ...[{answer:'Different answer.'},{id:'changed'},{label:'Changed caption'}].map(delta=>({
      choices:[{...choice,...delta},...displayed.choices.slice(1)],
    }))]){
    assert.deepEqual(classify({...displayed,...different},[first,paraphrase]),
      {presented:'assess',members:['assess','assess'],matched:false,disposition:'ineligible'});
  }
});
