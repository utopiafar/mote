import {readFileSync} from 'node:fs';
import {uiRulesSchema,uiSnapshotSchema,extractUiPages} from '../packages/shared/dist/ui-page.js';
const [command,input,rulesFile,platform='android']=process.argv.slice(2);
if(command==='replay'||command==='replay-all'){
 const snapshot=uiSnapshotSchema.parse(JSON.parse(readFileSync(input,'utf8')));
 const rules=uiRulesSchema.parse(JSON.parse(readFileSync(rulesFile??'adapters/ui/builtin.json','utf8')));
 if(!['android','macos'].includes(platform))throw Error('Invalid platform');
 const pages=extractUiPages(snapshot,rules,platform);console.log(JSON.stringify(command==='replay-all'?pages:pages[0]??{status:'unsupported'},null,2));
}else if(command==='validate'){
 const rules=uiRulesSchema.parse(JSON.parse(readFileSync(input??'adapters/ui/builtin.json','utf8')));
 console.log(`Validated ${rules.length} UI rules.`);
}else throw Error('Usage: node scripts/ui-adapters.mjs replay|replay-all SNAPSHOT [RULES] [android|macos] | validate [RULES]');
