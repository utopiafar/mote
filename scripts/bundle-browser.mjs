import {mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {build} from 'esbuild';
import {zipSync,strToU8} from 'fflate';
import sharp from 'sharp';
import {messages} from '../apps/browser/messages.js';

const root=fileURLToPath(new URL('../',import.meta.url));
const src=join(root,'apps/browser');
const {values}=parseArgs({options:{'out-dir':{type:'string'}}});
const out=resolve(values['out-dir']??join(root,'dist/browser'));
const files={};
for(const name of ['manifest.json','popup.html','popup.css'])files[name]=await readFile(join(src,name));
for(const size of [16,48,128])files['icon'+size+'.png']=await sharp(join(src,'mark.svg')).resize(size,size).png().toBuffer();
for(const [index,locale] of ['en','zh_CN'].entries()){
  const entries=Object.entries(messages).map(([id,values])=>[id,{message:values[index]}]);
  files['_locales/'+locale+'/messages.json']=strToU8(JSON.stringify(Object.fromEntries(entries)));
}
for(const name of ['popup','worker','page']){
  const result=await build({
    absWorkingDir:root,entryPoints:[join(src,name+'.js')],bundle:true,write:false,
    target:'chrome120',platform:'browser',format:name==='worker'?'esm':'iife',minify:true,charset:'utf8',
    alias:{'@mote/shared/connection':join(root,'packages/shared/src/connection.ts'),
      '@mote/shared/browser-evidence':join(root,'packages/shared/src/browser-evidence.ts')},
  });
  files[name+'.js']=result.outputFiles[0].contents;
}
// ZIP records local date fields. Use the same local calendar date in every timezone.
const bytes=zipSync(files,{level:9,mtime:new Date(2020,0,1,0,0,0)});
await mkdir(out,{recursive:true});
const temp=join(out,randomUUID()+'.tmp'),target=join(out,'mote-browser.zip');
await writeFile(temp,bytes,{flag:'wx'});
await rename(temp,target);
console.log(createHash('sha256').update(bytes).digest('hex'),target);
