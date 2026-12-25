import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {Script} from 'node:vm';
import {build} from 'esbuild';
import {JSDOM} from 'jsdom';
import {expect,it,vi} from 'vitest';

it('boots the actual Quick Note document, retries and saves without starting any main-window work',async()=>{
  const entry=fileURLToPath(new URL('../src/ui-bootstrap.ts',import.meta.url));
  const bundle=await build({entryPoints:[entry],bundle:true,write:false,platform:'browser',format:'iife',target:'chrome130'});
  const dom=new JSDOM(readFileSync(new URL('../src/index.html',import.meta.url),'utf8'),{
    runScripts:'outside-only',url:'file:///generated/index.html#quick-note',pretendToBeVisual:true,
  });
  const {window}=dom,{document}=window;
  const dispose=window.close.bind(window),close=vi.fn(),unexpected:string[]=[],timer=vi.spyOn(window,'setInterval');
  const draft={id:'generated-id',revision:0,text:'',description:'',mood:''};
  const updateNoteDraft=vi.fn(async value=>value);
  const saveNote=vi.fn().mockRejectedValueOnce(Error('Generated write failed')).mockResolvedValueOnce({id:draft.id,draft:{...draft,id:'fresh'}});
  const api={
    initialAppearance:{preference:'auto',scheme:'dark'},onAppearance:vi.fn(),language:async()=>({locale:'zh-CN',preference:'auto'}),
    noteDraft:async()=>draft,updateNoteDraft,saveNote,resizeQuickNote:vi.fn(),
  };
  Object.assign(window,{TextEncoder,TextDecoder,structuredClone,ResizeObserver:class {observe(){} disconnect(){}},close,scrollTo:vi.fn(),mote:new Proxy(api,{
    get(target,key){if(key in target)return Reflect.get(target,key);return ()=>{unexpected.push(String(key));return Promise.resolve()};},
  })});
  try{
    new Script(bundle.outputFiles[0].text).runInContext(dom.getInternalVMContext());
    const editor=document.getElementById('note-text') as HTMLTextAreaElement;
    const submit=document.getElementById('save-note') as HTMLButtonElement;
    await vi.waitFor(()=>expect(document.querySelector<HTMLElement>('[data-page="notes"]')!.hidden).toBe(false));
    expect(document.documentElement.dataset.colorScheme).toBe('dark');
    expect(document.querySelectorAll('[data-page]:not([hidden])')).toHaveLength(1);
    editor.value='Generated Quick Note';
    editor.dispatchEvent(new window.Event('input',{bubbles:true}));
    expect(updateNoteDraft).toHaveBeenCalledOnce();
    submit.click();
    await vi.waitFor(()=>expect(document.body.classList.contains('note-save-failed')).toBe(true));
    expect(editor.value).toBe('Generated Quick Note');
    expect(close).not.toHaveBeenCalled();
    submit.click();
    await vi.waitFor(()=>expect(close).toHaveBeenCalledOnce());
    expect(saveNote).toHaveBeenCalledTimes(2);
    expect(saveNote.mock.calls[1][0]).toMatchObject({id:draft.id,text:'Generated Quick Note'});
    expect(unexpected).toEqual([]);
    expect(timer).not.toHaveBeenCalled();
  }finally{timer.mockRestore();window.dispatchEvent(new window.Event('beforeunload'));dispose();}
});
