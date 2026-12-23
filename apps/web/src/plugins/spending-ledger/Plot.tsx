import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export function usePlotWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(500);
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([box]) => setWidth(Math.max(280, Math.floor(box.contentRect.width))));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

// One tooltip for the dashboard, including SVG elements inside horizontal scrollers.
export function Plots({ children }: { children: ReactNode }) {
  const tip = useRef<HTMLDivElement>(null);
  const hide = () => { if (tip.current) tip.current.hidden = true; };
  const show = (target: EventTarget, x?: number, y?: number) => {
    const node = (target as Element).closest<HTMLElement>('[data-tip]');
    const popup = tip.current;
    if (!popup || !node?.dataset.tip) return hide();
    if (x === undefined || y === undefined) {
      const rect = node.getBoundingClientRect();
      x = rect.x + rect.width / 2;
      y = rect.y + rect.height;
    }
    popup.textContent = node.dataset.tip;
    popup.hidden = false;
    popup.style.left = Math.max(6, Math.min(x + 14, window.innerWidth - popup.offsetWidth - 8)) + 'px';
    popup.style.top = Math.max(6, y + 22 + popup.offsetHeight > window.innerHeight ? y - popup.offsetHeight - 10 : y + 16) + 'px';
  };
  return <div className="sp-grid" onPointerMove={e => { if (e.pointerType !== 'touch') show(e.target, e.clientX, e.clientY); }}
    onFocus={e => show(e.target)} onBlur={hide} onPointerLeave={hide} onClick={hide} onScrollCapture={hide}>
    {children}
    {createPortal(<div ref={tip} hidden role="tooltip" className="sp-tooltip" />, document.body)}
  </div>;
}

export function point(tip: string, action: () => void) {
  return {
    role: 'button', tabIndex: 0, 'aria-label': tip, 'data-tip': tip,
    onClick: action,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); action(); }
    },
  };
}
export const accent = 'var(--mote-accent)';
export const soft = 'var(--mote-surface-sunken)';
export const ink = 'var(--mote-ink)';
export const muted = 'var(--mote-muted)';
export const green = 'var(--mote-success)';
export const orange = 'var(--sp-cat-0)';
export const heat = (level: number) => level ? `color-mix(in srgb, var(--sp-hot) ${[0, 17, 32, 46, 59, 79, 100][level]}%, var(--mote-surface))` : soft;
export const shortNumber = (amount: number) => amount < 1000 ? String(Math.round(amount)) :
  amount < 1_000_000 ? (amount / 1000).toFixed(1) + 'k' : (amount / 1_000_000).toFixed(1) + 'M';
