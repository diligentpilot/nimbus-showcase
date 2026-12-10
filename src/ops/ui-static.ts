import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type http from 'node:http';

// The legacy operator UI (served at /legacy/; the new React app in web/ owns /app/, see web-static.ts) is plain static files in ui/ (no build step). In dist the build copies them to dist/ui;
// under tsx they live at <repo>/ui. Resolve relative to this file so both work regardless of the cwd.
export function findUiDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const c of [join(here, '..', 'ui'), join(here, '..', '..', 'ui')]) {
    if (existsSync(join(c, 'index.html'))) return c;
  }
  return null;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const FILES = new Set([
  'index.html', 'app.js', 'lib.js', 'core.js', 'dom.js', 'today.js', 'conversations.js', 'leads.js', 'setup.js', 'setup-lib.js', 'setup-forms.js', 'details.js',
  'styles.css', 'sample-leads.csv', 'favicon.svg',
]);

export const UI_SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cache-control': 'no-cache',
};

// Serves /legacy, /legacy/ and /legacy/<file> from a fixed allow-list (no path traversal possible). Returns false if not a UI path.
export function serveUi(path: string, method: string, res: http.ServerResponse): boolean {
  if (path !== '/legacy' && !path.startsWith('/legacy/')) return false;
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', ...UI_SECURITY_HEADERS });
    res.end();
    return true;
  }
  // The router strips trailing slashes, so /legacy and /legacy/ are the same page (no redirect, which would loop).
  const name = path === '/legacy' || path === '/legacy/' ? 'index.html' : path.slice('/legacy/'.length);
  const dir = findUiDir();
  if (!dir || !FILES.has(name)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...UI_SECURITY_HEADERS });
    res.end('not found');
    return true;
  }
  const ext = name.slice(name.lastIndexOf('.'));
  const body = readFileSync(join(dir, name));
  const headers: Record<string, string | number> = { 'content-type': TYPES[ext] ?? 'application/octet-stream', 'content-length': body.length, ...UI_SECURITY_HEADERS };
  if (ext === '.csv') headers['content-disposition'] = 'attachment; filename="sample-leads.csv"';
  res.writeHead(200, headers);
  res.end(method === 'HEAD' ? undefined : body);
  return true;
}
