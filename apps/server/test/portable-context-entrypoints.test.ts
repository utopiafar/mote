import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

// Each entry needs its own ESM graph: an earlier Store import otherwise masks
// the initialization cycle that prevented the standalone Agent view starting.
for(const entry of ['plugins/agent-view-routes','context-annotations','source-context','material-portable']){
  test(`standalone ${entry} starts before Store and preserves unified context validation`,()=>{
    const url=(name:string)=>new URL(`../src/${name}.ts`,import.meta.url).href;
    const result=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',`
      import assert from 'node:assert/strict';
      await import(${JSON.stringify(url(entry))});
      const {contextAnnotationSchema}=await import('@mote/shared');
      const {portableSourceContextSchema}=await import(${JSON.stringify(url('source-context'))});
      const row={targetType:'item',targetId:'11111111-1111-4111-8111-111111111111',ownerRelation:'owner',note:${JSON.stringify('  Generated owner description\n')},revision:1};
      assert.deepEqual(contextAnnotationSchema.parse(row),row);
      assert.equal(contextAnnotationSchema.safeParse({...row,untrustedExtra:true}).success,false);
      assert.deepEqual(portableSourceContextSchema.parse({declarations:[]}),{declarations:[]});
    `],{encoding:'utf8',timeout:15000});
    assert.equal(result.error,undefined,result.error?.message);
    assert.equal(result.status,0,result.stderr||result.stdout);
  });
}
