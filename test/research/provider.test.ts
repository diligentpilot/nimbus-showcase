import { describe, expect, it } from 'vitest';
import type { LLM, LLMRequest, LLMResponse } from '../../src/llm/types.js';
import { GeminiSearchProvider, SearchProviderError } from '../../src/research/toolkit/provider.js';
import { FakeSearchProvider } from './fake-provider.js';

function fakeLlm(res: Partial<LLMResponse> | Error, log: LLMRequest[] = []): LLM {
  return {
    async generate(req) {
      log.push(req);
      if (res instanceof Error) throw res;
      return { text: '', toolCalls: [], ...res };
    },
  };
}

describe('GeminiSearchProvider', () => {
  it('maps citations to results with title and url', async () => {
    const llm = fakeLlm({
      text: 'Acme opened a plant in Pune. It employs 200 people.',
      citations: [{ url: 'https://acme.example/news', title: 'Acme News' }],
    });
    const r = await new GeminiSearchProvider({ llm }).search('acme plant');
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ title: 'Acme News', url: 'https://acme.example/news' });
    expect(typeof r[0].snippet).toBe('string');
  });

  it('drops duplicate and non-http addresses and caps at 10', async () => {
    const citations = [
      { url: 'https://a.example/x', title: 'A' },
      { url: 'https://a.example/x', title: 'A again' },
      { url: 'ftp://files.example/y', title: 'FTP' },
      { url: 'javascript:alert(1)', title: 'JS' },
      { url: 'not a url', title: 'Junk' },
      ...Array.from({ length: 15 }, (_, i) => ({ url: `https://site${i}.example/p`, title: `S${i}` })),
    ];
    const r = await new GeminiSearchProvider({ llm: fakeLlm({ text: 'x', citations }) }).search('q');
    expect(r).toHaveLength(10);
    expect(r.map((x) => x.url)).not.toContain('ftp://files.example/y');
    expect(r.filter((x) => x.url === 'https://a.example/x')).toHaveLength(1);
  });

  it('adds place and period to the question text', async () => {
    const log: LLMRequest[] = [];
    await new GeminiSearchProvider({ llm: fakeLlm({ text: '' }, log) }).search('steel makers', { place: 'Pune', period: 'last 30 days' });
    expect(log).toHaveLength(1);
    expect(log[0].grounding).toBe(true);
    const q = log[0].messages.map((m) => m.content).join('\n');
    expect(q).toContain('steel makers');
    expect(q).toContain('Pune');
    expect(q).toContain('last 30 days');
  });

  it("turns a quota error into SearchProviderError('quota') without the provider's raw text", async () => {
    const llm = fakeLlm(new Error('gemini http 429: RESOURCE_EXHAUSTED project secret-123 quota'));
    const err = await new GeminiSearchProvider({ llm }).search('q').catch((e) => e);
    expect(err).toBeInstanceOf(SearchProviderError);
    expect(err.code).toBe('quota');
    expect(err.message).not.toMatch(/gemini|RESOURCE_EXHAUSTED|secret-123|429/);
  });

  it('maps 400 to bad_request and anything else to unavailable', async () => {
    const bad = await new GeminiSearchProvider({ llm: fakeLlm(new Error('gemini http 400: nope')) }).search('q').catch((e) => e);
    expect(bad.code).toBe('bad_request');
    const down = await new GeminiSearchProvider({ llm: fakeLlm(new Error('socket hang up')) }).search('q').catch((e) => e);
    expect(down).toBeInstanceOf(SearchProviderError);
    expect(down.code).toBe('unavailable');
    expect(down.message).not.toMatch(/socket/);
  });

  it('returns an empty list, not an error, when there are no citations', async () => {
    expect(await new GeminiSearchProvider({ llm: fakeLlm({ text: 'Nothing found.' }) }).search('q')).toEqual([]);
  });

  it('blocked hosts (social and people-search) are removed from results', async () => {
    const llm = fakeLlm({
      text: 'x',
      citations: [
        { url: 'https://www.linkedin.com/in/someone', title: 'Someone' },
        { url: 'https://truecaller.com/search/x', title: 'TC' },
        { url: 'https://acme.example/', title: 'Acme' },
      ],
    });
    const r = await new GeminiSearchProvider({ llm }).search('q');
    expect(r.map((x) => x.url)).toEqual(['https://acme.example/']);
  });
});

describe('GeminiSearchProvider redirect links and error text', () => {
  const R = (n: number) => `https://vertexaisearch.cloud.google.com/grounding-api-redirect/tok${n}`;
  const run = (citations: { url: string; title: string }[]) =>
    new GeminiSearchProvider({ llm: fakeLlm({ text: 'x', citations }) }).search('q');

  it.each(['linkedin.com', 'www.instagram.com', 'truecaller.com', 'LinkedIn.com/company/acme'])(
    'drops a Google redirect link whose title is %s',
    async (title) => {
      expect(await run([{ url: R(1), title }])).toEqual([]);
    },
  );

  it('keeps a Google redirect link with a normal site title', async () => {
    const r = await run([{ url: R(1), title: 'acme.example' }]);
    expect(r).toHaveLength(1);
  });

  it('dedupes redirect links by title, not by address', async () => {
    expect(await run([{ url: R(1), title: 'Acme.example ' }, { url: R(2), title: 'acme.example' }])).toHaveLength(1);
    expect(await run([{ url: R(1), title: 'a.example' }, { url: R(2), title: 'b.example' }])).toHaveLength(2);
  });

  it('counts 429 as quota only when it is an HTTP status', async () => {
    for (const m of ['gemini http 429: x', 'status 429', '429 Too Many Requests']) {
      const e = await new GeminiSearchProvider({ llm: fakeLlm(new Error(m)) }).search('q').catch((x) => x);
      expect(e.code).toBe('quota');
    }
    for (const m of ['order 4290 failed', 'port 1429 refused']) {
      const e = await new GeminiSearchProvider({ llm: fakeLlm(new Error(m)) }).search('q').catch((x) => x);
      expect(e.code).toBe('unavailable');
    }
  });
});

describe('GeminiSearchProvider social titles', () => {
  const R = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/tokx';
  const run = (citations: { url: string; title: string }[]) =>
    new GeminiSearchProvider({ llm: fakeLlm({ text: 'x', citations }) }).search('q');
  const bad = ['LinkedIn', 'Facebook', 'Acme - LinkedIn', 'Jane Doe | Facebook', 'Truecaller', 'linkedin.com.', 'linkedin.com:443', 'www.facebook.com.:443', 'acme (@acme) \u2022 Instagram photos and videos'];
  const good = ['The jewellery labels built on Instagram', 'How Facebook ads grew this brand', 'Telegram channels for founders: a guide', 'Fax and mail services'];

  it.each(bad)('drops title %s on a redirect link and on a normal link', async (title) => {
    expect(await run([{ url: R, title }])).toEqual([]);
    expect(await run([{ url: 'https://acme.example/page', title }])).toEqual([]);
  });

  it.each(good)('keeps article title %s on a redirect link and on a normal link', async (title) => {
    expect(await run([{ url: R, title }])).toHaveLength(1);
    expect(await run([{ url: 'https://acme.example/page', title }])).toHaveLength(1);
  });
});

describe('FakeSearchProvider', () => {
  it('returns scripted results, logs calls, and can throw', async () => {
    const f = new FakeSearchProvider({ a: [{ title: 'T', url: 'https://t.example', snippet: '' }] });
    expect(await f.search('a', { place: 'X' })).toHaveLength(1);
    expect(await f.search('b')).toEqual([]);
    expect(f.calls).toEqual([{ query: 'a', options: { place: 'X' } }, { query: 'b', options: undefined }]);
    await expect(new FakeSearchProvider({}, new SearchProviderError('quota')).search('a')).rejects.toBeInstanceOf(SearchProviderError);
  });
});
