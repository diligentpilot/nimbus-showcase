import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type http from 'node:http';

// The new React app (web/, built with Vite `base: '/app/'`) is served at /app/. In dist the build copies web/dist to dist/web;
// under tsx it is read from <repo>/web/dist. WEB_DIR overrides both (tests, odd layouts).
export function findWebDir(override?: string): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const c of [override, join(here, '..', 'web'), join(here, '..', '..', 'web', 'dist')]) {
    if (c && existsSync(join(c, 'index.html'))) return resolve(c);
  }
  return null;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

// CSP for the new app only. Scripts stay 'self' (the build has no inline scripts); frames, objects and base are locked.
// Styles: the app and its libraries (Radix, sonner, charts) set `style="..."` attributes and may inject <style>, which a plain
// `style-src 'self'` blocks, so /app/ gets 'unsafe-inline' for styles ONLY. The legacy UI keeps the strict policy (UI_SECURITY_HEADERS).
export const WEB_SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; " +
    "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

const IMMUTABLE = 'public, max-age=31536000, immutable'; // Vite fingerprints everything under assets/
const REVALIDATE = 'no-cache'; // index.html and other un-hashed files: always check for a new build

function send(res: http.ServerResponse, status: number, headers: Record<string, string | number>, body?: Buffer | string) {
  res.writeHead(status, { ...headers, ...WEB_SECURITY_HEADERS });
  res.end(body);
}

/** Resolves a request path (below /app/) to a file inside dir, or null. Rejects traversal, encoded separators, NUL and dotfiles. */
function resolveFile(dir: string, rel: string): string | null | 'bad' {
  let decoded: string;
  try { decoded = decodeURIComponent(rel); } catch { return 'bad'; }
  if (decoded.includes('\0') || decoded.includes('\\')) return 'bad';
  const parts = decoded.split('/').filter(Boolean);
  if (parts.some((p) => p.startsWith('.'))) return 'bad';
  const full = resolve(dir, ...parts);
  if (full !== dir && !full.startsWith(dir + sep)) return 'bad';
  try { return statSync(full).isFile() ? full : null; } catch { return null; }
}

/**
 * Serves the SPA at /app, /app/ and /app/<anything>. Returns false when the path is not under /app.
 * A real file is sent as is (hashed assets/* immutable, everything else no-cache). A missing path whose last segment has an
 * extension, or anything under assets/, is a 404 (so a stale hashed file never answers with HTML). Any other missing path is a
 * client-side route (/app/agents/ws_x, /app/verify-email?token=...) and gets index.html.
 */
export function serveWeb(path: string, method: string, res: http.ServerResponse, dirOverride?: string): boolean {
  if (path !== '/app' && !path.startsWith('/app/')) return false;
  if (method !== 'GET' && method !== 'HEAD') {
    send(res, 405, { allow: 'GET, HEAD' });
    return true;
  }
  const dir = findWebDir(dirOverride);
  if (!dir) {
    send(res, 503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, 'The app is not built. Run npm run build.');
    return true;
  }
  const rel = path.slice('/app'.length); // '' or '/...'
  const found = rel === '' || rel === '/' ? join(dir, 'index.html') : resolveFile(dir, rel);
  let file: string;
  if (typeof found === 'string' && found !== 'bad') file = found;
  else if (found === 'bad' || rel.startsWith('/assets/') || extname(rel) !== '') {
    send(res, 404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, 'not found');
    return true;
  } else file = join(dir, 'index.html'); // client-side route
  const body = readFileSync(file);
  const ext = extname(file).toLowerCase();
  const hashed = file.startsWith(join(dir, 'assets') + sep);
  send(res, 200, {
    'content-type': TYPES[ext] ?? 'application/octet-stream',
    'content-length': body.length,
    'cache-control': hashed ? IMMUTABLE : REVALIDATE,
  }, method === 'HEAD' ? undefined : body);
  return true;
}
