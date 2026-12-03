import { moteText } from '@mote/shared/i18n';
import { useEffect, useRef, useState } from 'react';

export function GlobalRetrieval() {
  const [query,setQuery]=useState('');
  const input=useRef<HTMLInputElement>(null);
  useEffect(()=>{
    const key=(event:KeyboardEvent)=>{
      const field=input.current;
      if(!field||field.closest('[inert]')||event.defaultPrevented||!(event.metaKey||event.ctrlKey)||event.key.toLowerCase()!=='k')return;
      event.preventDefault();
      field.focus();
    };
    window.addEventListener('keydown',key);
    return ()=>window.removeEventListener('keydown',key);
  },[]);
  return <form className="global-retrieval" role="search" aria-label={moteText('搜索资料')} onSubmit={event=>{event.preventDefault();if(query.trim())window.location.hash='/search?query='+encodeURIComponent(query.trim());}}>
  <input ref={input} type="search" aria-label={moteText('搜索资料')} placeholder={moteText('搜索资料')} value={query} onChange={event=>setQuery(event.target.value)} maxLength={500}/><kbd aria-hidden="true">⌘ K</kbd>
  </form>;
}
