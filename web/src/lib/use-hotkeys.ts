import { useEffect } from 'react';

export interface Hotkey {
  /** e.g. "mod+k", "g h", "shift+/" ; "mod" = Cmd on Mac, Ctrl elsewhere. A space means a sequence. */
  keys: string;
  handler: (e: KeyboardEvent) => void;
  /** Fire even while typing in an input (only sensible with a modifier). */
  allowInInput?: boolean;
}

function isTyping(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
}

function matchCombo(combo: string, e: KeyboardEvent): boolean {
  const parts = combo.toLowerCase().split('+');
  const key = parts.pop()!;
  const wantMod = parts.includes('mod');
  const mod = e.metaKey || e.ctrlKey;
  if (wantMod !== mod) return false;
  if (parts.includes('shift') !== e.shiftKey) return false;
  if (parts.includes('alt') !== e.altKey) return false;
  return e.key.toLowerCase() === key;
}

/** Global keyboard shortcuts. Supports single combos and two-key sequences ("g h"). */
export function useHotkeys(keys: Hotkey[]) {
  useEffect(() => {
    let pending: string | null = null;
    let timer: number | undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const typing = isTyping(e.target);
      for (const hk of keys) {
        if (hk.keys.includes(' ')) {
          const [a, b] = hk.keys.split(' ');
          if (typing || e.metaKey || e.ctrlKey || e.altKey) continue;
          if (pending === a && e.key.toLowerCase() === b) {
            e.preventDefault();
            pending = null;
            hk.handler(e);
            return;
          }
        } else if (matchCombo(hk.keys, e)) {
          if (typing && !hk.allowInInput) continue;
          e.preventDefault();
          hk.handler(e);
          return;
        }
      }
      if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const k = e.key.toLowerCase();
        if (keys.some((h) => h.keys.startsWith(`${k} `))) {
          pending = k;
          window.clearTimeout(timer);
          timer = window.setTimeout(() => (pending = null), 900);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.clearTimeout(timer);
    };
  }, [keys]);
}
