import { moteText } from '@mote/shared/i18n';
import {useEffect,useRef,useState} from 'react';
import {Download} from 'lucide-react';
import {type Api,errorMessage,isAbortError} from './api';
import { LoadingRing } from './Loading';

export function ArchivedFileButton({api,id,name=moteText("原始文件")}:{api:Api;id:string;name?:string}) {
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const controllerRef=useRef<AbortController|null>(null);
  useEffect(()=>()=>{controllerRef.current?.abort();controllerRef.current=null;},[api,id]);
  async function download(){
    controllerRef.current?.abort();
    const controller=new AbortController();
    controllerRef.current=controller;
    setBusy(true);setError('');
    try{
      const response=await api.raw('/api/archived-files/'+encodeURIComponent(id)+'/content',{signal:controller.signal});
      if(controller.signal.aborted)return;
      const url=URL.createObjectURL(await response.blob());
      if(controller.signal.aborted){URL.revokeObjectURL(url);return;}
      const link=document.createElement('a');link.href=url;link.download=name;link.click();
      setTimeout(()=>URL.revokeObjectURL(url),30000);
    }catch(e){
      if(!controller.signal.aborted&&!isAbortError(e))setError(errorMessage(e));
    }finally{
      if(controllerRef.current===controller){controllerRef.current=null;setBusy(false);}
    }
  }
  return <span className="archived-download"><button className="button subtle" disabled={busy} aria-busy={busy} onClick={()=>void download()}>{busy?<LoadingRing/>:<Download size={14}/>}{moteText("下载原件")}</button>{error&&<span role="alert" className="download-error">{error}</span>}</span>;
}
