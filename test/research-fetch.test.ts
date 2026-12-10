import { describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import {
  assertSafeUrl, fetchSite, htmlToText, isPrivateIp, parseRobots, pickLinks, robotsAllows, safeGet, FetchBlocked,
  type Lookup, type Transport,
} from '../src/research/fetch.js';

const pub: Lookup = async () => ['93.184.216.34'];

interface Route { status?: number; headers?: Record<string, string>; body?: string | Readable }
function transportFor(routes: Record<string, Route>, log: string[] = []): Transport {
  return async (url, ip) => {
    log.push(`${url.toString()}@${ip}`);
    const r = routes[url.toString()];
    if (!r) return { status: 404, headers: { 'content-type': 'text/html' }, body: Readable.from([]), destroy() {} };
    const body = typeof r.body === 'string' || r.body === undefined ? Readable.from([Buffer.from(r.body ?? '')]) : r.body;
    return { status: r.status ?? 200, headers: { 'content-type': 'text/html; charset=utf-8', ...r.headers }, body, destroy: () => body.destroy() };
  };
}

describe('SSRF protection', () => {
  it('classifies private / reserved addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe']) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111']) expect(isPrivateIp(ip), ip).toBe(false);
  });

  it('blocks literal private IPs, metadata IP, localhost, odd ports, non-http schemes, credentials', async () => {
    for (const u of ['http://127.0.0.1/', 'http://10.0.0.5/x', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://localhost/', 'http://2130706433/', 'http://0x7f.1/', 'http://foo.internal/', 'https://example.com:8080/', 'ftp://example.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'https://user:pw@example.com/']) {
      await expect(assertSafeUrl(new URL(u), pub), u).rejects.toBeInstanceOf(FetchBlocked);
    }
  });

  it('blocks a hostname whose DNS resolves to a private address (any of several answers)', async () => {
    await expect(assertSafeUrl(new URL('https://evil.example/'), async () => ['10.0.0.1'])).rejects.toThrow(/private/);
    await expect(assertSafeUrl(new URL('https://evil.example/'), async () => ['93.184.216.34', '127.0.0.1'])).rejects.toThrow(/private/);
  });

  it('blocks a redirect to a private IP, and never connects to it', async () => {
    const log: string[] = [];
    const t = transportFor({ 'https://good.example/': { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } } }, log);
    await expect(safeGet('https://good.example/', { lookup: pub, transport: t })).rejects.toBeInstanceOf(FetchBlocked);
    expect(log).toEqual(['https://good.example/@93.184.216.34']);
  });

  it('blocks a redirect to a host that resolves privately', async () => {
    const lookup: Lookup = async (h) => (h === 'internal.example' ? ['192.168.0.9'] : ['93.184.216.34']);
    const t = transportFor({ 'https://good.example/': { status: 301, headers: { location: 'https://internal.example/' } } });
    await expect(safeGet('https://good.example/', { lookup, transport: t })).rejects.toBeInstanceOf(FetchBlocked);
  });

  it('follows at most 3 redirects', async () => {
    const routes: Record<string, Route> = {};
    for (let i = 0; i < 6; i++) routes[`https://a.example/${i}`] = { status: 302, headers: { location: `/${i + 1}` } };
    routes['https://a.example/6'] = { body: '<html>ok</html>' };
    await expect(safeGet('https://a.example/0', { lookup: pub, transport: transportFor(routes) })).rejects.toThrow(/redirects/);
    routes['https://a.example/3'] = { body: '<html>ok</html>' };
    expect((await safeGet('https://a.example/0', { lookup: pub, transport: transportFor(routes) })).text).toContain('ok');
  });

  it('refuses personal social profile hosts', async () => {
    await expect(assertSafeUrl(new URL('https://www.linkedin.com/in/someone'), pub)).rejects.toThrow(/social/);
    await expect(assertSafeUrl(new URL('https://x.com/someone'), pub)).rejects.toThrow(/social/);
  });
});

describe('limits', () => {
  it('rejects non-html content types', async () => {
    const t = transportFor({ 'https://a.example/': { headers: { 'content-type': 'application/pdf' }, body: '%PDF' } });
    await expect(safeGet('https://a.example/', { lookup: pub, transport: t })).rejects.toThrow(/content-type/);
  });

  it('caps the body at the byte limit', async () => {
    const big = Readable.from((function* () { for (let i = 0; i < 100; i++) yield Buffer.alloc(10_000, 'a'); })());
    const t = transportFor({ 'https://a.example/': { body: big } });
    const d = await safeGet('https://a.example/', { lookup: pub, transport: t, maxBytes: 500 * 1024 });
    expect(d.text.length).toBe(500 * 1024);
    expect(d.truncated).toBe(true);
  });

  it('times out a stalled body', async () => {
    const stalled = new Readable({ read() { /* never pushes */ } });
    const t = transportFor({ 'https://a.example/': { body: stalled } });
    await expect(safeGet('https://a.example/', { lookup: pub, transport: t, timeoutMs: 80 })).rejects.toThrow(/timeout/);
  });
});

describe('robots.txt', () => {
  const ua = 'GtmResearchBot/1.0 (+x)';
  it('honours disallow for our UA and for *, with allow overrides and wildcards', () => {
    const r = parseRobots('User-agent: *\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.json$\n\nUser-agent: OtherBot\nDisallow: /', ua);
    expect(robotsAllows(r, '/about')).toBe(true);
    expect(robotsAllows(r, '/private/x')).toBe(false);
    expect(robotsAllows(r, '/private/ok')).toBe(true);
    expect(robotsAllows(r, '/a.json')).toBe(false);
    const ours = parseRobots('User-agent: GtmResearchBot\nDisallow: /\n\nUser-agent: *\nAllow: /', ua);
    expect(robotsAllows(ours, '/')).toBe(false);
  });

  it('fetchSite skips disallowed pages but proceeds when robots.txt cannot be fetched', async () => {
    const home = '<html><head><title>Acme</title></head><body><p>' + 'We build billing software for schools. '.repeat(5) + '</p><a href="/about">About</a><a href="/products">Products</a></body></html>';
    const page = (t: string) => `<html><head><title>${t}</title></head><body><p>${'Page text about the company. '.repeat(5)}</p></body></html>`;
    const routes: Record<string, Route> = {
      'https://acme.example/robots.txt': { headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nDisallow: /about' },
      'https://acme.example/': { body: home },
      'https://acme.example/about': { body: page('About') },
      'https://acme.example/products': { body: page('Products') },
    };
    const pages = await fetchSite('acme.example', { lookup: pub, transport: transportFor(routes) });
    expect(pages.map((p) => p.url)).toEqual(['https://acme.example/', 'https://acme.example/products']);
    delete routes['https://acme.example/robots.txt']; // 404
    const all = await fetchSite('acme.example', { lookup: pub, transport: transportFor(routes) });
    expect(all.length).toBe(3);
    const broken: Transport = async (u, ip, h, s) => {
      if (u.pathname === '/robots.txt') throw new Error('boom');
      return transportFor(routes)(u, ip, h, s);
    };
    expect((await fetchSite('acme.example', { lookup: pub, transport: broken })).length).toBe(3);
  });

  it('never fetches more than 3 pages and stays on the same site', async () => {
    const links = ['/about', '/products', '/services', '/company'].map((l) => `<a href="${l}">x</a>`).join('') + '<a href="https://other.example/about">o</a>';
    expect(pickLinks(`<body>${links}</body>`, 'https://acme.example/', 2).length).toBe(2);
    expect(pickLinks(links, 'https://acme.example/', 5).every((u) => u.startsWith('https://acme.example/'))).toBe(true);
  });
});

describe('htmlToText', () => {
  it('strips scripts, styles and tags; keeps title, description and entities', () => {
    const r = htmlToText(`<html><head><title>A &amp; B</title><meta name="description" content="We make &quot;things&quot;"><style>p{}</style></head>
      <body><script>alert('x')</script><nav>menu</nav><h1>Hello</h1><p>World&nbsp;of <b>work</b></p><!-- hidden --></body></html>`);
    expect(r.title).toBe('A & B');
    expect(r.description).toBe('We make "things"');
    expect(r.text).toBe('Hello\nWorld of work');
    expect(r.text).not.toMatch(/alert|menu|hidden/);
  });
});
