import { useEffect, useState } from 'react';

export type Period = 'morning' | 'day' | 'evening' | 'night';
/** Mirror of scripts/sky-palette.mjs (a unit test keeps them equal). Edit both, then run `npm run contrast`. */
export const appSkyLight: Record<Period, [string, string, string]> = {
  morning: ['#C6E1F6', '#F7E3D6', '#FFF3E3'],
  day: ['#B5DEF7', '#D3ECFB', '#EEF8FE'],
  evening: ['#B9CDEB', '#F1D5CC', '#FFE8C8'],
  night: ['#BDD0EC', '#D2DEF0', '#E8EFF9'],
};
const SLATE: [string, string, string] = ['#3A455B', '#48546E', '#566280'];
export const appSkyDark: Record<Period, [string, string, string]> = { morning: SLATE, day: SLATE, evening: SLATE, night: SLATE };
/** [top, bottom, primary text, secondary text] */
export const welcomePalette: Record<Period, [string, string, string, string]> = {
  morning: ['#C6E1F6', '#FFF3E3', '#2A2E35', '#4B5563'],
  day: ['#B5DEF7', '#EEF8FE', '#2A2E35', '#4B5563'],
  evening: ['#B9CDEB', '#FFE8C8', '#2A2E35', '#4B5563'],
  night: ['#3A455B', '#566280', '#F4F7FB', '#E2E8F2'],
};
/** Sun / moon glow per period: [x%, y%, css colour]. */
export const orb: Record<Period, [number, number, string]> = {
  morning: [16, 60, 'rgba(255,226,170,.95)'],
  day: [78, 14, 'rgba(255,246,200,.85)'],
  evening: [84, 58, 'rgba(255,200,150,.9)'],
  night: [80, 16, 'rgba(240,244,255,.9)'],
};

/** Hour 0-23 in Indian Standard Time. */
export function istHour(now: Date): number {
  return Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Asia/Kolkata' }).format(now));
}
/** morning 5-10, day 11-16, evening 17-19, night 20-4 (IST). */
export function periodFor(now: Date): Period {
  const h = istHour(now);
  if (h >= 5 && h <= 10) return 'morning';
  if (h >= 11 && h <= 16) return 'day';
  if (h >= 17 && h <= 19) return 'evening';
  return 'night';
}
/** Parses ?sky=. Legacy names dawn and dusk still work. */
export function parsePeriod(v: string | null): Period | null {
  if (v === 'dawn') return 'morning';
  if (v === 'dusk') return 'evening';
  return v === 'morning' || v === 'day' || v === 'evening' || v === 'night' ? v : null;
}
const override = (): Period | null => {
  try { return parsePeriod(new URLSearchParams(window.location.search).get('sky')); } catch { return null; }
};
/** Current period; re-evaluated every minute. `?sky=evening` in the URL forces one (design review and screenshots). */
export function usePeriod(): Period {
  const [p, setP] = useState<Period>(() => override() ?? periodFor(new Date()));
  useEffect(() => {
    if (override()) return;
    const t = window.setInterval(() => setP(periodFor(new Date())), 60_000);
    return () => window.clearInterval(t);
  }, []);
  return p;
}
