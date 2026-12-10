import { useEffect, useId } from 'react';
import { cn } from '@/lib/utils';

export type NimbusMood = 'idle' | 'happy' | 'think' | 'sleep';

/** Eyes follow the pointer: one shared listener writes --ex / --ey on <html> while any Nimbus is mounted (skipped under reduced motion). */
let gazeUsers = 0;
let gazeOff: (() => void) | null = null;
function useGaze() {
  useEffect(() => {
    gazeUsers += 1;
    if (gazeUsers === 1 && typeof window !== 'undefined' && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      const root = document.documentElement;
      const move = (e: PointerEvent) => {
        root.style.setProperty('--ex', ((e.clientX / window.innerWidth - 0.5) * 9).toFixed(1));
        root.style.setProperty('--ey', ((e.clientY / window.innerHeight - 0.5) * 7).toFixed(1));
      };
      window.addEventListener('pointermove', move);
      gazeOff = () => window.removeEventListener('pointermove', move);
    }
    return () => { gazeUsers -= 1; if (gazeUsers === 0) { gazeOff?.(); gazeOff = null; } };
  }, []);
}

/**
 * The Nimbus cloud character (copied from docs/design/v2). Moods: idle, happy, think, sleep. `speaking` pulses two rings.
 * Size comes from `width` (px) or from CSS on `className` (the Home hero animates its width). Art colours are fixed on purpose
 * (a white cloud with a dark face reads on every sky); the character itself is decorative unless `label` is set.
 */
export function Nimbus({ mood = 'idle', speaking = false, width, className, label }: { mood?: NimbusMood; speaking?: boolean; width?: number; className?: string; label?: string }) {
  const gid = `nimbus-cg-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  useGaze();
  return (
    <svg className={cn('nimbus', className)} viewBox="0 0 200 150" width={width} height={width ? (width * 3) / 4 : undefined} data-mood={mood} data-speaking={speaking ? 'true' : 'false'}
      role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <defs><linearGradient id={gid} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#FFFFFF" /><stop offset="1" stopColor="#D3E6F5" /></linearGradient></defs>
      <circle className="ring" cx="100" cy="80" r="62" /><circle className="ring r2" cx="100" cy="80" r="62" />
      <ellipse cx="100" cy="140" rx="54" ry="6" fill="#2A5E86" opacity=".12" />
      <g className="float">
        <g fill={`url(#${gid})`}><circle cx="62" cy="92" r="30" /><circle cx="100" cy="68" r="42" /><circle cx="141" cy="90" r="32" /><rect x="36" y="90" width="136" height="36" rx="18" /></g>
        <g className="look">
          <g className="eyes-open"><ellipse cx="82" cy="92" rx="5" ry="6.5" fill="#2A2E35" /><circle cx="83.8" cy="89.5" r="1.8" fill="#fff" /><ellipse cx="118" cy="92" rx="5" ry="6.5" fill="#2A2E35" /><circle cx="119.8" cy="89.5" r="1.8" fill="#fff" /></g>
          <g className="eyes-happy" fill="none" stroke="#2A2E35" strokeWidth="3" strokeLinecap="round"><path d="M76 94 Q82 86 88 94" /><path d="M112 94 Q118 86 124 94" /></g>
          <g className="eyes-sleep" fill="none" stroke="#2A2E35" strokeWidth="3" strokeLinecap="round"><path d="M76 92 Q82 98 88 92" /><path d="M112 92 Q118 98 124 92" /></g>
          <ellipse cx="68" cy="106" rx="8" ry="5" fill="#FFB89A" opacity=".6" /><ellipse cx="132" cy="106" rx="8" ry="5" fill="#FFB89A" opacity=".6" />
          <path className="m-smile" d="M92 104 Q100 111 108 104" fill="none" stroke="#2A2E35" strokeWidth="2.8" strokeLinecap="round" />
          <path className="m-happy" d="M90 102 Q100 120 110 102 Z" fill="#F29C86" stroke="#2A2E35" strokeWidth="2.6" strokeLinejoin="round" />
          <circle className="m-think" cx="100" cy="106" r="3.2" fill="none" stroke="#2A2E35" strokeWidth="2.6" />
        </g>
        <text className="zz" x="146" y="60">z</text>
      </g>
    </svg>
  );
}
