import { describe, it, expect, vi } from 'vitest';
import { openDb } from '../src/db.js';
import { SettingsStore } from '../src/settings/store.js';
import { createWorkspaceSettings } from '../src/workspaces/settings.js';
import { createChannelRegistry } from '../src/channels/registry.js';
import {
  DEFAULT_PLACES_DISPLAY_TTL_HOURS,
  DEFAULT_PLACES_TEXT_SEARCH_COST_INR,
  GooglePlacesSource,
  PLACES_MAX_PAGE_SIZE,
  PLACES_TEXT_SEARCH_FIELD_MASK,
  PLACES_TEXT_SEARCH_URL,
  PROSPECT_HARD_MAX_RESULTS,
  ProspectSourceError,
  createPlacesSourceForWorkspace,
  estimatePlacesSearchCostInr,
  resolvePlacesApiKey,
} from '../src/prospecting/index.js';

const ENC_KEY = 'ab'.repeat(32);

function makeFakePlace(i: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `place_${i}`,
    displayName: { text: `Acme Pumps Studio ${i}` },
    formattedAddress: `${i} Industrial Estate, Pune, Maharashtra`,
    addressComponents: [
      { longText: 'Pune', shortText: 'Pune', types: ['locality', 'political'] },
      { longText: 'Maharashtra', shortText: 'MH', types: ['administrative_area_level_1', 'political'] },
    ],
    types: ['engineering_consultant', 'point_of_interest'],
    primaryType: 'engineering_consultant',
    googleMapsUri: `https://maps.google.example/?cid=${i}`,
    websiteUri: `https://acmepumps-${i}.example/`,
    nationalPhoneNumber: `020 0000 00${String(i).padStart(2, '0')}`,
    internationalPhoneNumber: `+9100000000${String(i).padStart(2, '0')}`,
    rating: 4.5,
    userRatingCount: 42 + i,
    businessStatus: 'OPERATIONAL',
    ...overrides,
  };
}

describe('GooglePlacesSource (Unit 8.3 Phase A)', () => {
  it('sends exact POST URL, headers, narrow field mask, and maps candidate + ToS fields', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fixedNow = new Date('2026-11-29T10:00:00.000Z');
    const fetchImpl: typeof fetch = vi.fn(async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({
          places: [
            makeFakePlace(1),
            makeFakePlace(2, {
              internationalPhoneNumber: undefined,
              nationalPhoneNumber: '+910000000099',
              addressComponents: [
                { longText: 'Thane District', shortText: 'Thane', types: ['administrative_area_level_2'] },
                { longText: 'Maharashtra', shortText: 'MH', types: ['administrative_area_level_1'] },
              ],
            }),
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const src = new GooglePlacesSource({
      apiKey: 'fake-places-key-xyz',
      fetchImpl,
      now: () => fixedNow,
      regionCode: 'IN',
    });

    const res = await src.search('architecture consultants', 'Pune', 10);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(PLACES_TEXT_SEARCH_URL);
    expect(calls[0]!.url).not.toContain('fake-places-key-xyz');
    expect(calls[0]!.init.method).toBe('POST');

    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['X-Goog-Api-Key']).toBe('fake-places-key-xyz');
    expect(headers['X-Goog-FieldMask']).toBe(PLACES_TEXT_SEARCH_FIELD_MASK);
    expect(headers['X-Goog-FieldMask']).not.toContain(' ');
    expect(headers['X-Goog-FieldMask']).not.toContain('*');

    const sentBody = JSON.parse(String(calls[0]!.init.body));
    expect(sentBody).toEqual({
      textQuery: 'architecture consultants in Pune',
      pageSize: 10,
      regionCode: 'IN',
    });

    expect(res.source).toBe('google_places');
    expect(res.pagesFetched).toBe(1);
    expect(res.costInr).toBe(DEFAULT_PLACES_TEXT_SEARCH_COST_INR);
    expect(res.nextPageToken).toBeNull();
    expect(res.candidates).toHaveLength(2);

    const expectedExpiry = new Date(
      fixedNow.getTime() + DEFAULT_PLACES_DISPLAY_TTL_HOURS * 3_600_000,
    ).toISOString();

    expect(res.candidates[0]).toEqual({
      name: 'Acme Pumps Studio 1',
      address: '1 Industrial Estate, Pune, Maharashtra',
      city: 'Pune',
      state: 'Maharashtra',
      phone: '+910000000001',
      website: 'https://acmepumps-1.example/',
      sourceId: 'place_1',
      sourceUrl: 'https://maps.google.example/?cid=1',
      categories: ['engineering_consultant', 'point_of_interest'],
      rating: 4.5,
      rawMatchHints: {
        primaryType: 'engineering_consultant',
        types: ['engineering_consultant', 'point_of_interest'],
        userRatingCount: 43,
        businessStatus: 'OPERATIONAL',
        fetchedAt: '2026-11-29T10:00:00.000Z',
        durableIdOnly: true,
        expiresAt: expectedExpiry,
      },
    });

    expect(res.candidates[1]!.city).toBe('Thane District');
    expect(res.candidates[1]!.phone).toBe('+910000000099');
  });

  it('paginates with nextPageToken for limit=25 and clamps limit=150 to the 60-result cap (3 pages)', async () => {
    const sentBodies: Record<string, unknown>[] = [];
    let callIdx = 0;
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      callIdx += 1;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      const size = Number(body.pageSize);
      expect(size).toBeLessThanOrEqual(PLACES_MAX_PAGE_SIZE);
      const places = Array.from({ length: size }, (_, k) => makeFakePlace(callIdx * 100 + k));
      return new Response(
        JSON.stringify({ places, nextPageToken: `tok_page_${callIdx + 1}` }),
        { status: 200 },
      );
    });

    const src = new GooglePlacesSource({ apiKey: 'fake-key', fetchImpl, costPerRequestInr: 2.5 });
    const r25 = await src.search('dentists', 'Jaipur', 25);
    expect(r25.pagesFetched).toBe(2);
    expect(r25.candidates).toHaveLength(25);
    expect(r25.costInr).toBe(5.0);
    expect(r25.nextPageToken).toBe('tok_page_3');
    expect(sentBodies.map((b) => ({ pageSize: b.pageSize, pageToken: b.pageToken ?? null }))).toEqual([
      { pageSize: 20, pageToken: null },
      { pageSize: 5, pageToken: 'tok_page_2' },
    ]);

    sentBodies.length = 0;
    callIdx = 0;
    const r150 = await src.search('architects', 'Delhi', 150);
    expect(r150.pagesFetched).toBe(3);
    expect(PROSPECT_HARD_MAX_RESULTS).toBe(60);
    expect(r150.candidates).toHaveLength(PROSPECT_HARD_MAX_RESULTS);
    expect(r150.costInr).toBe(7.5);
    expect(sentBodies.every((b) => b.pageSize === 20)).toBe(true);
    expect(estimatePlacesSearchCostInr(25)).toBe(6.0);
    expect(estimatePlacesSearchCostInr(150)).toBe(9.0);
  });

  it('handles zero results cleanly with costInr accounted and null nextPageToken', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () =>
      new Response(JSON.stringify({ places: [], nextPageToken: 'ignored' }), { status: 200 }),
    );
    const src = new GooglePlacesSource({ apiKey: 'fake-key', fetchImpl });
    const res = await src.search('underwater basket weaving', 'Thar', 20);
    expect(res).toEqual({
      candidates: [],
      nextPageToken: null,
      costInr: DEFAULT_PLACES_TEXT_SEARCH_COST_INR,
      pagesFetched: 1,
      source: 'google_places',
    });
  });

  it('maps 401/403/429/400/503/network errors to ProspectSourceError and redacts the API key', async () => {
    const SECRET_KEY = 'AIzaFakeSecretKey999';
    const cases: Array<{ status?: number; reject?: boolean; expectedCode: ProspectSourceError['code']; fallback: boolean }> = [
      { status: 401, expectedCode: 'invalid_key', fallback: true },
      { status: 403, expectedCode: 'invalid_key', fallback: true },
      { status: 429, expectedCode: 'quota_exceeded', fallback: true },
      { status: 400, expectedCode: 'invalid_request', fallback: false },
      { status: 503, expectedCode: 'upstream_error', fallback: true },
      { reject: true, expectedCode: 'upstream_error', fallback: true },
    ];

    for (const c of cases) {
      const fetchImpl: typeof fetch = c.reject
        ? vi.fn(async () => { throw new Error(`socket failed using ${SECRET_KEY}`); })
        : vi.fn(async () => new Response(JSON.stringify({ error: { message: `bad call for ${SECRET_KEY}` } }), { status: c.status }));
      const src = new GooglePlacesSource({ apiKey: SECRET_KEY, fetchImpl });

      let caught: unknown;
      try {
        await src.search('architects', 'Delhi', 10);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ProspectSourceError);
      const err = caught as ProspectSourceError;
      expect(err.code).toBe(c.expectedCode);
      expect(err.offerGroundedFallback).toBe(c.fallback);
      expect(err.message).not.toContain(SECRET_KEY);
      expect(err.userMessage).not.toContain(SECRET_KEY);
    }
  });

  it('throws missing_key with offerGroundedFallback=true and 0 fetch calls when key is missing', async () => {
    const fetchImpl = vi.fn();
    const src = new GooglePlacesSource({ apiKey: '   ', fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(src.search('ca firms', 'Mumbai', 10)).rejects.toMatchObject({
      name: 'ProspectSourceError',
      code: 'missing_key',
      offerGroundedFallback: true,
    });
    expect(fetchImpl).not.toHaveBeenCalled();

    const okFetch = vi.fn();
    const validSrc = new GooglePlacesSource({ apiKey: 'fake-key', fetchImpl: okFetch as unknown as typeof fetch });
    await expect(validSrc.search('   ', 'Mumbai', 10)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(validSrc.search('ca firms', 'Mumbai', 0)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(okFetch).not.toHaveBeenCalled();
  });

  it('resolves encrypted workspace key over server key, isolates workspaces A/B, and masks via workspace settings view', async () => {
    const db = await openDb();
    try {
      await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_a', 'Workspace A', 'a'), ('ws_b', 'Workspace B', 'b')`);
      const env = { SETTINGS_ENCRYPTION_KEY: ENC_KEY, GOOGLE_PLACES_API_KEY: 'server-places-key' };

      // Workspace A saves its own encrypted key; Workspace B does not.
      const storeA = new SettingsStore(db, ENC_KEY, () => undefined, 'ws_a');
      await storeA.set('GOOGLE_PLACES_API_KEY', 'ws-a-places-key');

      // Raw DB row must be encrypted (never plaintext)
      const rawRow = (await db.query<{ value: string; is_secret: boolean }>(
        `SELECT value, is_secret FROM settings WHERE workspace_id='ws_a' AND key='GOOGLE_PLACES_API_KEY'`,
      ))[0]!;
      expect(rawRow.is_secret).toBe(true);
      expect(rawRow.value).not.toContain('ws-a-places-key');

      // Resolution prefers workspace key, falls back to server key for ws_b
      expect(await resolvePlacesApiKey(db, 'ws_a', env)).toEqual({ apiKey: 'ws-a-places-key', source: 'workspace' });
      expect(await resolvePlacesApiKey(db, 'ws_b', env)).toEqual({ apiKey: 'server-places-key', source: 'server' });
      expect(await resolvePlacesApiKey(db, 'ws_b', { SETTINGS_ENCRYPTION_KEY: ENC_KEY })).toBeNull();

      // Workspace settings route view/update masks secret and keeps ws_a isolated from ws_b
      const wsSettings = createWorkspaceSettings({
        db,
        env: () => env,
        registry: createChannelRegistry({ db, env, dryRunOnly: true }),
        audit: async () => undefined,
      });

      const upB = await wsSettings.update('ws_b', { type: 'user', id: 'u1' }, {
        values: { GOOGLE_PLACES_API_KEY: 'ws-b-places-key' },
      });
      expect(upB.status).toBe(200);
      expect(JSON.stringify(upB.body)).not.toContain('ws-b-places-key');
      expect(JSON.stringify(upB.body)).not.toContain('server-places-key');

      const viewA = await wsSettings.view('ws_a', 'viewer');
      expect(viewA.status).toBe(200);
      const bodyStr = JSON.stringify(viewA.body);
      expect(bodyStr).not.toContain('ws-a-places-key');
      expect(bodyStr).not.toContain('ws-b-places-key');
      expect(bodyStr).not.toContain('server-places-key');
      const leadsGroup = (viewA.body as { groups: Array<{ id: string; fields: Array<Record<string, unknown>> }> }).groups.find((g) => g.id === 'leads');
      expect(leadsGroup?.fields).toEqual([
        expect.objectContaining({
          key: 'GOOGLE_PLACES_API_KEY',
          secret: true,
          value: null,
          isSet: true,
          writable: true,
        }),
      ]);

      // createPlacesSourceForWorkspace wires resolved key and invokes fake fetch cleanly
      const usedKeys: string[] = [];
      const created = await createPlacesSourceForWorkspace(db, 'ws_a', env, {
        fetchImpl: vi.fn(async (_u, init) => {
          usedKeys.push((init?.headers as Record<string, string>)['X-Goog-Api-Key']!);
          return new Response(JSON.stringify({ places: [makeFakePlace(9)] }), { status: 200 });
        }),
      });
      expect(created.keySource).toBe('workspace');
      await created.source.search('pumps', 'Pune', 1);
      expect(usedKeys).toEqual(['ws-a-places-key']);
    } finally {
      await db.close();
    }
  });
});
