import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { moteText } from '@mote/shared/i18n';
import { useOverlayBack } from '../../useOverlayBack';

export function Segments<T extends string>({ options, value, onChange }: {
  options: [T, string][]; value: T; onChange: (value: T) => void;
}) {
  return <div className="sp-segments">{options.map(([id, name]) =>
    <button key={id} type="button" aria-pressed={id === value} data-choice={id} onClick={() => onChange(id)}>{name}</button>,
  )}</div>;
}

export function Panel({ title, close, children, footer, drawer = false }: {
  title: string; close: () => void; children: ReactNode; footer?: ReactNode; drawer?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useOverlayBack(close);
  useLayoutEffect(() => {
    const node = ref.current!;
    if (node.showModal) node.showModal();
    else node.open = true;
    // Some WebViews pan and shrink only the visual viewport for the keyboard.
    const viewport = window.visualViewport;
    const fit = () => {
      if (!viewport || viewport.scale > 1.05 || viewport.height <= 0) {
        node.style.removeProperty('--sp-view-top');
        node.style.removeProperty('--sp-view-bottom');
        return;
      }
      node.style.setProperty('--sp-view-top', `${viewport.offsetTop}px`);
      node.style.setProperty('--sp-view-bottom', `${window.innerHeight - viewport.height - viewport.offsetTop}px`);
    };
    fit();
    viewport?.addEventListener('resize', fit);
    viewport?.addEventListener('scroll', fit);
    return () => {
      viewport?.removeEventListener('resize', fit);
      viewport?.removeEventListener('scroll', fit);
      node.close?.();
    };
  }, []);
  return <dialog ref={ref} aria-labelledby={id} className={'sp-panel' + (drawer ? ' sp-drawer' : '')}
    onCancel={close} onClick={event => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientY < box.top || event.clientX > box.right || event.clientY > box.bottom) close();
    }}>
    <header className="sp-between">
      <h2 id={id}>{title}</h2>
      <button type="button" aria-label={moteText('关闭')} onClick={close}><X size={18} /></button>
    </header>
    <div className="sp-panel-body">{children}</div>
    {footer && <footer className="sp-between">{footer}</footer>}
  </dialog>;
}
