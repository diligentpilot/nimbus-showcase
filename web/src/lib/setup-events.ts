/**
 * The return path of setup. A card in the Nimbus conversation (or the welcome question) sends the owner to a setup screen (an Integrations drawer, the People
 * import). When that finishes, the screen announces it here; the shell listens, brings the owner back to Nimbus and lets Nimbus carry on by itself
 * ("WhatsApp is connected. Next: ..."), so nobody has to repeat what they asked for.
 */
export type SetupKind = 'whatsapp' | 'email' | 'people';
export interface SetupDone { kind: SetupKind; /** True when the owner came from a Nimbus card: Nimbus continues the conversation. */ fromNimbus: boolean }

const EVENT = 'gtm:setup-done';
const KEY = 'gtm.fromNimbus';
const TTL_MS = 30 * 60_000;

/** A Nimbus card button was pressed: remember that the next setup that finishes should return to the conversation. */
export function markFromNimbus(): void {
  try { window.sessionStorage.setItem(KEY, String(Date.now())); } catch { /* storage can be blocked: then the owner simply stays where they are */ }
}
function takeFromNimbus(): boolean {
  try {
    const t = Number(window.sessionStorage.getItem(KEY));
    window.sessionStorage.removeItem(KEY);
    return Number.isFinite(t) && t > 0 && Date.now() - t < TTL_MS;
  } catch { return false; }
}

/** A setup step finished for real (WhatsApp connected, email connected, people imported). */
export function announceSetupDone(kind: SetupKind): void {
  window.dispatchEvent(new CustomEvent<SetupDone>(EVENT, { detail: { kind, fromNimbus: takeFromNimbus() } }));
}
export function onSetupDone(cb: (d: SetupDone) => void): () => void {
  const h = (e: Event) => cb((e as CustomEvent<SetupDone>).detail);
  window.addEventListener(EVENT, h);
  return () => window.removeEventListener(EVENT, h);
}

/** What the app tells Nimbus when a step finished. The `[setup]` prefix is the server prompt's cue to call check_readiness and carry on. */
export const setupFollowUp = (kind: SetupKind): string =>
  kind === 'whatsapp' ? '[setup] WhatsApp is now connected.' : kind === 'email' ? '[setup] Email is now connected.' : '[setup] My people are now imported.';
