import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { buildApp, type App } from '../src/server.js';

// The new React app is served at /app/ from WEB_DIR (a fixture here, so the test does not need a web build).
const INDEX = '<!doctype html><html><head><script type="module" src="/app/assets/index-abc123.js"></script></head><body><div id="root"></div></body></html>';
let dir: string, app: App, base: string, port: number;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gtm-web-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), INDEX);
  writeFileSync(join(dir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(dir, 'theme-init.js'), 'var a=1;');
  writeFileSync(join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
  writeFileSync(join(dir, 'assets', 'index-abc123.css'), 'body{}');
  writeFileSync(join(dir, '.secret'), 'nope');
  writeFileSync(join(dir, '..', 'gtm-web-outside.txt'), 'outside');
  app = await buildApp({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', APPROVAL_MODE: 'all', WEB_DIR: dir });
  port = await app.listen(0);
  base = `http://127.0.0.1:${port}`;
});
afterAll(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); rmSync(join(dir, '..', 'gtm-web-outside.txt'), { force: true }); });

// fetch() normalises "../" before sending; raw http keeps the path exactly as written.
const raw = (path: string, method = 'GET') => new Promise<{ status: number; headers: Record<string, any>; body: string }>((resolve, reject) => {
  const r = request({ host: '127.0.0.1', port, path, method }, (res) => {
    let body = ''; res.on('data', (c) => (body += c)); res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
  });
  r.on('error', reject); r.end();
});

describe('new app at /app/', () => {
  it('serves index.html at /app and /app/ with no-cache and the app CSP', async () => {
    for (const p of ['/app', '/app/']) {
      const r = await fetch(base + p);
      expect(r.status, p).toBe(200);
      expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(r.headers.get('cache-control')).toBe('no-cache');
      expect(await r.text()).toBe(INDEX);
    }
  });
  it('falls back to index.html for client-side routes, including auth-email links and query strings', async () => {
    for (const p of ['/app/agents/ws_x', '/app/verify-email?token=abc', '/app/reset-password?token=abc', '/app/accept-invite?token=t', '/app/inbox/thr_1/']) {
      const r = await fetch(base + p);
      expect(r.status, p).toBe(200);
      expect(r.headers.get('content-type')).toContain('text/html');
      expect(r.headers.get('cache-control')).toBe('no-cache');
      expect(await r.text()).toBe(INDEX);
    }
  });
  it('serves hashed assets immutable with the right types, and other files with no-cache', async () => {
    const js = await fetch(base + '/app/assets/index-abc123.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(js.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(js.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await fetch(base + '/app/assets/index-abc123.css')).headers.get('content-type')).toBe('text/css; charset=utf-8');
    const svg = await fetch(base + '/app/favicon.svg');
    expect(svg.headers.get('content-type')).toBe('image/svg+xml');
    expect(svg.headers.get('cache-control')).toBe('no-cache');
    expect((await fetch(base + '/app/theme-init.js')).headers.get('content-type')).toContain('javascript');
  });
  it('answers HEAD with headers and no body, and rejects other methods', async () => {
    const h = await raw('/app/assets/index-abc123.js', 'HEAD');
    expect(h.status).toBe(200); expect(h.body).toBe('');
    expect(h.headers['content-length']).toBe(String('console.log(1)'.length));
    expect(h.headers['cache-control']).toContain('immutable');
    const hi = await raw('/app/agents/x', 'HEAD');
    expect(hi.status).toBe(200); expect(hi.body).toBe('');
    const p = await raw('/app/', 'POST');
    expect(p.status).toBe(405); expect(p.headers.allow).toBe('GET, HEAD');
  });
  it('404s missing files with an extension and anything missing under assets/, never index.html', async () => {
    for (const p of ['/app/missing.js', '/app/assets/index-zzz.js', '/app/assets/nothing', '/app/robots.png', '/app/agents/x.map']) {
      const r = await fetch(base + p);
      expect(r.status, p).toBe(404);
      expect(await r.text()).not.toContain('<div id="root">');
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
  });
  it('blocks path traversal, encoded separators, NUL bytes and dotfiles', async () => {
    for (const p of ['/app/../package.json', '/app/..%2fpackage.json', '/app/%2e%2e/package.json', '/app/%2e%2e%2f%2e%2e%2fpackage.json', '/app/assets/..%2f..%2fpackage.json',
      '/app/..%5cpackage.json', '/app/%00', '/app/index.html%00.js', '/app/.secret', '/app/%2esecret', '/app/..%2fgtm-web-outside.txt', '/app/%ZZ']) {
      const r = await raw(p);
      expect([400, 404], p).toContain(r.status);
      expect(r.body, p).not.toContain('outside');
      expect(r.body, p).not.toContain('nope');
      expect(r.body, p).not.toContain('"name": "gtm-agents"');
    }
  });
  it('/ still redirects to /app/', async () => {
    const r = await fetch(base + '/', { redirect: 'manual' });
    expect(r.status).toBe(302); expect(r.headers.get('location')).toBe('/app/');
  });
});

describe('CSP per prefix', () => {
  it('/app/ allows inline styles only, keeps script-src self and frame-ancestors none', async () => {
    for (const p of ['/app/', '/app/agents/x', '/app/assets/index-abc123.js']) {
      const csp = (await fetch(base + p)).headers.get('content-security-policy')!;
      expect(csp, p).toContain("script-src 'self';");
      expect(csp).toContain("style-src 'self' 'unsafe-inline'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("object-src 'none'");
      expect(csp.match(/script-src[^;]*/)![0]).not.toContain('unsafe');
      expect(csp).not.toContain('unsafe-eval');
    }
  });
  it('/legacy/ keeps the strict policy (no inline anything)', async () => {
    const csp = (await fetch(base + '/legacy/')).headers.get('content-security-policy')!;
    expect(csp).toContain("style-src 'self';");
    expect(csp).toContain("script-src 'self';");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).toContain("frame-ancestors 'none'");
  });
});

describe('other prefixes are untouched', () => {
  it('serves the legacy UI at /legacy/ with /legacy asset paths', async () => {
    const r = await fetch(base + '/legacy/');
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain('/legacy/app.js');
    expect(html).not.toContain('"/app/');
    expect((await fetch(base + '/legacy/app.js')).status).toBe(200);
    expect((await fetch(base + '/legacy/package.json')).status).toBe(404);
  });
  it('/admin still needs the token and /health still answers', async () => {
    expect((await fetch(base + '/admin/stats')).status).toBe(401);
    const ok = await fetch(base + '/admin/stats', { headers: { authorization: 'Bearer adm' } });
    expect(ok.headers.get('content-type')).toContain('application/json');
    expect((await fetch(base + '/health')).status).toBe(200);
  });
  it('unknown /api paths are a JSON 404, never index.html', async () => {
    for (const p of ['/api/v1/nope', '/api/nope', '/api/v1/workspaces/ws_x/nope']) {
      const r = await fetch(base + p);
      expect(r.status, p).toBeGreaterThanOrEqual(400);
      expect(r.headers.get('content-type'), p).toContain('application/json');
      expect(await r.text()).not.toContain('<div id="root">');
    }
    expect((await fetch(base + '/nope')).headers.get('content-type')).toContain('application/json');
  });
});
