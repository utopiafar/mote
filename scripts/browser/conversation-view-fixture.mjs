import assert from 'node:assert/strict';

// Resolve the owner's published material back to the exact source revisions.
// Other sessions in the same source can have their own valid groups.
export async function conversationView(link,rows){
  const feed=await link.organize();
  const expected=rows.map(row=>'capture:'+row.captureId);
  const matches=[];
  for(const {material} of feed){
    if(material.kind!=='mote.browser-conversation')continue;
    const items=[],seen=new Set();
    let cursor={block:0,offset:0};
    do{
      const query=new URLSearchParams({revision:material.revision,...cursor});
      assert.ok(!seen.has(query.toString())&&seen.size<8,'short generated transcript must paginate and terminate');
      seen.add(query.toString());
      const view=await link.read('/api/materials/'+material.id+'/source-view?'+query);
      items.push(...view.items);
      cursor=view.next;
    }while(cursor);
    if(items.some(block=>expected.includes(block.sourceRef)))matches.push(items);
  }
  assert.equal(matches.length,1,'one Library conversation containing the new turn');
  assert.deepEqual(matches[0].map(block=>block.sourceRef),expected,'Library must preserve transcript order');
  assert.deepEqual(matches[0].map(block=>block.text),rows.map(row=>row.text));
  assert.deepEqual(matches[0].map(block=>block.locator.observedRole),rows.map(row=>row.providerMeta.browser.role));
  assert.ok(matches[0].every(block=>block.locator.roleBasis==='unverified_page_label'));
}
