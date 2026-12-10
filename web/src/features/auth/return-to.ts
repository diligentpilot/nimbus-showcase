/** Where to go after signing in (the invite link, mostly). Kept in localStorage so it survives the verify-email round trip in another tab. */
import { readString, removeKey, writeString } from '@/lib/storage';

const KEY = 'gtm.returnTo';

/** Only same-app paths are accepted (never a full URL or a protocol-relative one), so a link cannot send people elsewhere. */
export function safeNext(v: string | null | undefined): string | null {
  if (!v || v.length > 400) return null;
  return /^\/(?!\/)[A-Za-z0-9\-._~/?=&%]*$/.test(v) ? v : null;
}
const TTL_MS = 60 * 60_000; // an old invite link must not hijack a sign-in days later
export const rememberReturnTo = (path: string) => { const p = safeNext(path); if (p) writeString(KEY, JSON.stringify({ p, at: Date.now() })); };
export const readReturnTo = (): string | null => {
  try {
    const v = JSON.parse(readString(KEY, 'null')) as { p?: string; at?: number } | null;
    return v && typeof v.at === 'number' && Date.now() - v.at < TTL_MS ? safeNext(v.p) : null;
  } catch { return null; }
};
export const clearReturnTo = () => removeKey(KEY);
