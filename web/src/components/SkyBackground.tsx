import { cn } from '@/lib/utils';
import { appSkyDark, appSkyLight, orb, usePeriod, type Period } from '@/lib/sky';

/**
 * THE one background of the app (v2 "Cloud"): a fixed full-viewport sky that sits behind every page, tile and drawer.
 * - Light: baby-blue gradient tinted by time of day (morning, day, evening, night; IST; `?sky=morning|day|evening|night` forces one).
 * - Dark: calm soft-slate night sky (never navy) with a few faint stars.
 * - `variant="work"` (default): quiet, a white veil and 3 faint clouds. `variant="home"` (Nimbus): no veil, 8 clouds, a visible sun or moon glow.
 * Pure CSS and one inline SVG symbol, no network assets. Cloud drift is a small alternate translation, so the reduced-motion rule
 * in styles/index.css (which stops animations) leaves them parked in a sensible place.
 * Text placed directly on the sky must use `text-foreground` or `text-sky-text` (AA on every stop, see scripts/contrast.mjs).
 * `contained` positions it inside a relative parent (design page previews) instead of the viewport.
 */
// [top %, width px, drift seconds, delay seconds, left %, drift distance vw, opacity offset]
const CLOUDS: [number, number, number, number, number, number, number][] = [
  [3, 300, 260, 0, 6, 10, 0], [12, 220, 170, -60, 38, 18, 0.06], [66, 380, 300, -30, 4, 20, 0.12], [76, 200, 210, -120, 58, 14, 0],
  [6, 170, 240, -90, 74, 12, 0.06], [84, 260, 330, -200, 30, 16, 0.12], [72, 210, 180, -20, 84, 8, 0], [90, 300, 380, -150, 52, 14, 0.06],
];
const STARS: [number, number][] = [[12, 18], [33, 9], [58, 22], [91, 40], [70, 8], [22, 34], [47, 14], [84, 27]];
const grad = (s: readonly string[]) => `linear-gradient(180deg, ${s[0]} 0%, ${s[1]} 60%, ${s[2]} 100%)`;

export function SkyBackground({ className, period, variant = 'work', contained = false }: { className?: string; period?: Period; variant?: 'work' | 'home'; contained?: boolean }) {
  const auto = usePeriod();
  const p = period ?? auto;
  const home = variant === 'home';
  const [ox, oy, oc] = orb[p];
  const clouds = home ? CLOUDS : CLOUDS.slice(0, 3);
  return (
    <div aria-hidden="true" data-testid="sky-background" data-period={p} data-variant={variant}
      className={cn('pointer-events-none inset-0 -z-10 overflow-hidden bg-background', contained ? 'absolute' : 'fixed', className)}>
      <div className="absolute inset-0 dark:hidden" style={{ background: grad(appSkyLight[p]) }} />
      <div className="absolute inset-0 hidden dark:block" style={{ background: grad(appSkyDark[p]) }} />
      <svg className="absolute inset-x-0 top-0 hidden h-1/2 w-full dark:block" aria-hidden="true">
        {STARS.map(([x, y], i) => <circle key={i} cx={`${x}%`} cy={`${y}%`} r={1.4} fill="#fff" opacity={0.5} />)}
      </svg>
      <div className="absolute size-[320px] -translate-x-1/2 -translate-y-1/2 rounded-full" style={{ left: `${ox}%`, top: `${oy}%`, background: `radial-gradient(circle, ${oc} 0%, transparent 68%)`, opacity: home ? 1 : 0.55 }} />
      <svg width="0" height="0" className="absolute"><defs><symbol id="sky-cloud" viewBox="0 0 240 100"><circle cx="70" cy="62" r="32" /><circle cx="116" cy="45" r="40" /><circle cx="168" cy="60" r="33" /><rect x="38" y="60" width="164" height="34" rx="17" /></symbol></defs></svg>
      {clouds.map(([top, w, dur, delay, left, rm, off], i) => (
        <svg key={i} viewBox="0 0 240 100" data-cloud className="absolute fill-white dark:fill-[#C9D3E6] opacity-[var(--co)] dark:opacity-30 animate-[sky-drift_var(--d)_ease-in-out_infinite_alternate]"
          style={{ top: `${top}%`, left: `${left}%`, width: w, aspectRatio: '240 / 100', animationDelay: `${delay}s`, ['--d' as string]: `${dur}s`, ['--co' as string]: home ? 0.92 - off : 0.38, ['--rm' as string]: `${rm}vw` }}>
          <use href="#sky-cloud" />
        </svg>
      ))}
      <div className={cn('absolute inset-0', home ? 'bg-white/5 dark:bg-[#1E232B]/15' : 'bg-white/[0.38] dark:bg-[#1E232B]/20')} />
    </div>
  );
}
