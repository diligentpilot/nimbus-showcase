import { beforeEach, describe, expect, it, vi } from 'vitest';

const createVertex = vi.fn((_opts: any) => (modelId: string) => ({ provider: 'google.vertex', modelId, specificationVersion: 'v4' }));
vi.mock('@ai-sdk/google-vertex', () => ({ createVertex: (o: any) => createVertex(o) }));

import { resolveModelAsync, resolveModel } from '../../src/assistant/engine/provider.js';

const VERTEX = { GOOGLE_CLOUD_PROJECT: 'proj-1', GOOGLE_CLOUD_LOCATION: 'global' };
beforeEach(() => createVertex.mockClear());

describe('provider selection matrix (no network, no credentials)', () => {
  const pick = async (env: Record<string, string>) => {
    const r = await resolveModelAsync(env);
    return r.ok ? r.value.provider : `${r.reason}`;
  };

  it('key only -> gemini', async () => { expect(await pick({ GEMINI_API_KEY: 'k' })).toBe('gemini'); expect(createVertex).not.toHaveBeenCalled(); });
  it('vertex backend only -> vertex', async () => { expect(await pick({ GEMINI_BACKEND: 'vertex', ...VERTEX })).toBe('vertex'); });
  it('project and location alone imply vertex', async () => { expect(await pick(VERTEX)).toBe('vertex'); });
  it('only one of project/location and no backend -> not_configured', async () => {
    expect(await pick({ GOOGLE_CLOUD_PROJECT: 'p' })).toBe('not_configured');
  });
  it('an explicit GEMINI_BACKEND=vertex wins over a key (same rule as the engine agents)', async () => { expect(await pick({ GEMINI_API_KEY: 'k', GEMINI_BACKEND: 'vertex', ...VERTEX })).toBe('vertex'); });
  it('a key with project and location but no explicit backend -> gemini', async () => { expect(await pick({ GEMINI_API_KEY: 'k', ...VERTEX })).toBe('gemini'); });
  it('explicit vertex beats a key; explicit gemini beats vertex settings', async () => {
    expect(await pick({ ASSISTANT_PROVIDER: 'vertex', GEMINI_API_KEY: 'k', ...VERTEX })).toBe('vertex');
    expect(await pick({ ASSISTANT_PROVIDER: 'gemini', GEMINI_API_KEY: 'k', ...VERTEX })).toBe('gemini');
  });
  it('explicit gemini without a key is not_configured even with vertex settings', async () => {
    expect(await pick({ ASSISTANT_PROVIDER: 'gemini', ...VERTEX })).toBe('not_configured');
  });
  it('neither -> not_configured, with a message naming both ways', async () => {
    const r = await resolveModelAsync({});
    expect(r).toMatchObject({ ok: false, reason: 'not_configured' });
    if (!r.ok) expect(r.message).toMatch(/GEMINI_API_KEY/), expect(r.message).toMatch(/GEMINI_BACKEND=vertex/);
  });
  it('mock wins over everything and never loads vertex', async () => {
    expect(await pick({ ASSISTANT_PROVIDER: 'mock', GEMINI_API_KEY: 'k', ...VERTEX })).toBe('mock');
    expect(createVertex).not.toHaveBeenCalled();
  });
  it('unknown value is an error', async () => { expect(await pick({ ASSISTANT_PROVIDER: 'nope', GEMINI_API_KEY: 'k' })).toBe('unknown_provider'); });
  it('explicit vertex without project/location names the missing variables', async () => {
    const a = await resolveModelAsync({ ASSISTANT_PROVIDER: 'vertex' });
    expect(a).toMatchObject({ ok: false, reason: 'not_configured' });
    if (!a.ok) expect(a.message).toMatch(/GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION/);
    const b = await resolveModelAsync({ ASSISTANT_PROVIDER: 'vertex', GOOGLE_CLOUD_PROJECT: 'p' });
    if (!b.ok) expect(b.message).toMatch(/GOOGLE_CLOUD_LOCATION/), expect(b.message).not.toMatch(/GOOGLE_CLOUD_PROJECT/);
    expect(createVertex).not.toHaveBeenCalled();
  });
});

describe('vertex branch', () => {
  it('builds a model with createVertex({project, location}) using ADC, no API key, no call', async () => {
    const r = await resolveModelAsync({ GEMINI_BACKEND: 'vertex', GOOGLE_CLOUD_PROJECT: 'proj-1', GOOGLE_CLOUD_LOCATION: 'europe-west4', GEMINI_API_KEY: '' });
    expect(r).toMatchObject({ ok: true, value: { provider: 'vertex', modelName: 'gemini-flash-latest' } });
    expect(createVertex).toHaveBeenCalledTimes(1);
    expect(createVertex).toHaveBeenCalledWith({ project: 'proj-1', location: 'europe-west4' });
    if (r.ok) expect(r.value.model).toMatchObject({ provider: 'google.vertex', modelId: 'gemini-flash-latest' });
  });
  it('model name resolution is the same as for gemini', async () => {
    const m = async (e: Record<string, string>) => { const r = await resolveModelAsync({ ...VERTEX, ...e }); return r.ok ? r.value.modelName : ''; };
    expect(await m({ GEMINI_MODEL: 'a' })).toBe('a');
    expect(await m({ GEMINI_MODEL: 'a', GEMINI_MODEL_ASSISTANT: 'b' })).toBe('b');
    expect(await m({ GEMINI_MODEL: 'a', GEMINI_MODEL_ASSISTANT: 'b', ASSISTANT_MODEL: 'c' })).toBe('c');
  });
});

describe('unchanged legacy behaviour (sync resolver)', () => {
  it('gemini and mock still resolve synchronously', () => {
    expect(resolveModel({ GEMINI_API_KEY: 'k' })).toMatchObject({ ok: true, value: { provider: 'gemini' } });
    expect(resolveModel({ ASSISTANT_PROVIDER: 'mock' })).toMatchObject({ ok: true, value: { provider: 'mock' } });
    expect(resolveModel({})).toMatchObject({ ok: false, reason: 'not_configured' });
  });
});
