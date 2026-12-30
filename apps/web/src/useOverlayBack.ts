import { useLayoutEffect, useRef } from 'react';
import { registerPageNativeBackHandler } from './native-bridge';

/** Keep the overlay's place in the page stack while its content and callbacks change. */
export function useOverlayBack(close: () => void, open = true) {
  const latest = useRef(close);
  useLayoutEffect(() => { latest.current = close; }, [close]);
  useLayoutEffect(() => {
    if (!open) return;
    return registerPageNativeBackHandler(() => {
      latest.current();
      return true;
    });
  }, [open]);
}
