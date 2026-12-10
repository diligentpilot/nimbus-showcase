import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { dedupeProspects, normalizeDomain, type ProspectCandidate } from '../src/prospecting/index.js';

const mk = (o: Partial<ProspectCandidate>): ProspectCandidate => ({
  name: 'X', address: 'Vasant Kunj, Delhi', city: 'New Delhi', state: 'Delhi', phone: null, website: null, sourceId: 'p', sourceUrl: 'https://maps.example/?cid=1',
  categories: ['sports_club'], rating: 4.2,
  rawMatchHints: { primaryType: 'sports_club', types: ['sports_club'], userRatingCount: 5, businessStatus: 'OPERATIONAL', fetchedAt: '2026-11-30T10:00:00.000Z', durableIdOnly: true, expiresAt: '2026-12-01T10:00:00.000Z' },
  ...o,
});

describe('shared hosts do not merge different businesses', () => {
  it('normalizes a shared host to its own page, and an own domain to the bare host', () => {
    expect(normalizeDomain('https://sites.google.com/view/demo-studio-site/contact-us')).toBe('sites.google.com/demo-studio-site');
    expect(normalizeDomain('https://www.instagram.com/claygrounds_turf/')).toBe('instagram.com/claygrounds_turf');
    expect(normalizeDomain('https://hudle.in')).toBeNull(); // a bare platform host identifies nobody
    expect(normalizeDomain('https://www.claygrounds.example/book')).toBe('claygrounds.example');
  });
  it('keeps different turfs that list the same booking platform or social host, and still merges real duplicates', async () => {
    const db = await openDb();
    await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_d', 'D', 'd') ON CONFLICT DO NOTHING`).catch(() => undefined);
    const items = [
      mk({ sourceId: 'a', name: 'Turf One', website: 'https://hudle.in/venues/turf-one', phone: '+919811100001' }),
      mk({ sourceId: 'b', name: 'Turf Two', website: 'https://hudle.in/venues/turf-two', phone: '+919811100002' }),
      mk({ sourceId: 'c', name: 'Turf Three', website: 'https://www.instagram.com/turf3/', phone: '+919811100003' }),
      mk({ sourceId: 'd', name: 'Turf Four', website: 'https://www.instagram.com/turf4/', phone: '+919811100004' }),
      mk({ sourceId: 'e', name: 'Own Site Arena', website: 'https://arena.example/', phone: '+919811100005' }),
      mk({ sourceId: 'f', name: 'Own Site Arena 2nd listing', website: 'https://www.arena.example/about', phone: '+919811100006' }), // same own website: a real duplicate
    ];
    const res = await dedupeProspects(db, 'ws_d', items);
    expect(res.unique.map((u) => u.item.sourceId)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(res.intraBatchCount).toBe(1);
    expect(res.intraBatchDuplicates[0]!.matchedBy).toBe('domain');
  });
});
