import {moteText} from '@mote/shared/i18n';
import type {NoteDraft} from './note-draft';
import {renderReadableFailure} from './ui-diagnostic';

/** The same draft editor is used in both local documents. Only the main
 * workspace has a status renderer, content library and update coordinator. */
export function mountNoteComposer(actions:{
  dismiss:()=>void;
  saved:()=>void;
  busy?:()=>boolean;
  perform?:(action:()=>Promise<void>,localFailure:boolean)=>Promise<void>;
}){
  const api=window.mote;
  const field=(name:string)=>document.getElementById(name) as HTMLTextAreaElement;
  const text=field('note-text'),description=field('note-description');
  const submit=document.getElementById('save-note') as HTMLButtonElement;
  const panel=document.getElementById('note-description-panel') as HTMLDetailsElement;
  const feedback=document.getElementById('note-feedback')!;
  let draft:NoteDraft|undefined;
  let saving=false,composing=false;

  function controls(){submit.disabled=text.disabled||!text.value.trim();}
  function lock(locked:boolean){text.disabled=description.disabled=locked;controls();}
  function render(value:NoteDraft){
    draft=value;
    text.value=value.text;
    description.value=value.description;
    panel.open=Boolean(value.description);
    text.readOnly=description.readOnly=Boolean(value.prepared);
    controls();
  }
  function input(value:NoteDraft):NoteDraft{
    return {...value,text:text.value,description:description.value,mood:value.mood??'',revision:value.revision+1};
  }
  function message(value:string,hidden=false){
    feedback.classList.toggle('visually-hidden',hidden);
    feedback.textContent=value;
  }
  lock(true);
  void api.noteDraft().then(value=>{
    render(value);
    lock(false);
    if(value.prepared)message(moteText('发现上次未完成的保存，点击保存可用原 ID 重试。'));
  }).catch(()=>message(moteText('无法恢复记录草稿，重启应用。')));
  for(const editor of [text,description]){
    editor.addEventListener('compositionstart',()=>{composing=true;});
    editor.addEventListener('compositionend',()=>{composing=false;});
    editor.addEventListener('input',()=>{
      controls();
      if(!draft||saving)return;
      const changed=draft=input(draft);
      void api.updateNoteDraft(changed).then(()=>{
        if(draft===changed&&!saving)message(moteText('草稿已保存到本机。'),true);
      }).catch(()=>{
        if(draft===changed&&!saving)message(moteText('草稿未保存。保留正文，重开窗口恢复上次保存。'));
      });
    });
  }
  for(const id of ['note-dismiss','note-collapse'])document.getElementById(id)!.addEventListener('click',actions.dismiss);
  document.getElementById('note-form')!.addEventListener('submit',event=>{
    event.preventDefault();
    if(!draft||saving||composing||submit.disabled||actions.busy?.())return;
    const next=input(draft);
    saving=true;lock(true);
    document.body.classList.remove('note-save-failed');
    message('',true);
    const save=async()=>{
      try{
        const result=await api.saveNote(next);
        render(result.draft);
        actions.saved();
      }catch(error){
        const reason=error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''):moteText('保存未完成，重试');
        feedback.classList.remove('visually-hidden');
        renderReadableFailure(feedback,moteText('保存未完成，重试'),reason);
        document.body.classList.add('note-save-failed');
        const persisted=await api.noteDraft().catch(()=>undefined);
        if(persisted&&(persisted.prepared||persisted.id!==next.id))render(persisted);
        else draft={...next,revision:Math.max(next.revision,persisted?.revision??0)};
      }finally{saving=false;lock(false);}
    };
    void (actions.perform?actions.perform(save,true):save());
  });
  return {
    get busy(){return saving||composing;},
    lock,
    async flush(){if(draft&&!draft.prepared)draft=await api.updateNoteDraft(input(draft));},
  };
}
