import { describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { scoped } from '../src/tenancy/scope.js';
import {
  EnrichmentValidationError,
  FakeEnrichmentProvider,
  checkCap,
  claimRunIfUnderCap,
  deleteEnrichmentForLead,
  deleteFactsForLead,
  enrichLead,
  finishRun,
  getFacts,
  getRun,
  getUsageSummary,
  listRuns,
  projectLeadSummary,
  readEnrichmentSettings,
  upsertFacts,
  writeEnrichmentSettings,
} from '../src/enrichment/index.js';
import type { Lead } from '../src/types.js';

async function seedWorkspaceAndLead(
  db: Db,
  wsId: string,
  leadOver: Partial<Lead> & { id: string },
): Promise<Lead> {
  await db.query(
    `INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
    [wsId, `Workspace ${wsId}`, wsId],
  );
  const lead: Lead = {
    id: leadOver.id,
    name: leadOver.name ?? 'Asha Rao',
    company: leadOver.company === undefined ? 'Acme Pumps Pvt Ltd' : leadOver.company,
    email: leadOver.email === undefined ? 'asha@acmepumps.example' : leadOver.email,
    phone: leadOver.phone === undefined ? '+910000000001' : leadOver.phone,
    status: leadOver.status ?? 'NEW',
    attrs: leadOver.attrs ?? {},
    consent: leadOver.consent ?? 'owner_provided',
    createdAt: new Date('2026-11-20T06:00:00Z').toISOString(),
  };
  await db.query(
    `INSERT INTO leads (workspace_id, id, name, company, email, phone, status, consent, attrs)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [wsId, lead.id, lead.name, lead.company, lead.email, lead.phone, lead.status, lead.consent, JSON.stringify(lead.attrs)],
  );
  return lead;
}

describe('enrichment Phase 1', () => {
  it('enforces workspace isolation across runs, facts, usage, settings, and lead attrs', async () => {
    const db = await openDb();
    const leadA = await seedWorkspaceAndLead(db, 'ws_iso_a', { id: 'lead_a', company: 'Alpha Co', email: 'a@alpha.example' });
    const leadB = await seedWorkspaceAndLead(db, 'ws_iso_b', { id: 'lead_b', company: 'Beta Co', email: 'b@beta.example' });

    await writeEnrichmentSettings(db, 'ws_iso_a', { dailyCapRuns: 10, confidenceThreshold: 'high' });
    await writeEnrichmentSettings(db, 'ws_iso_b', { dailyCapRuns: 3, confidenceThreshold: 'low' });

    const now = new Date('2026-11-29T10:00:00Z');
    const exp = new Date('2026-12-29T10:00:00Z').toISOString();

    const pA = new FakeEnrichmentProvider({
      method: 'website',
      estimatedCostInr: 1,
      handler: () => ({
        costInr: 1,
        facts: [{
          field: 'business_summary',
          value: 'Industrial pump manufacturer in Pune.',
          sourceUrl: 'https://alpha.example/about',
          method: 'website',
          confidence: 'high',
          fetchedAt: now.toISOString(),
          expiresAt: exp,
        }],
      }),
    });
    const pB = new FakeEnrichmentProvider({
      method: 'website',
      estimatedCostInr: 2,
      handler: () => ({
        costInr: 2,
        facts: [{
          field: 'business_summary',
          value: 'Secret workspace B business summary.',
          sourceUrl: 'https://beta.example/about',
          method: 'website',
          confidence: 'high',
          fetchedAt: now.toISOString(),
          expiresAt: exp,
        }],
      }),
    });

    const resA = await enrichLead(db, 'ws_iso_a', leadA, [pA], { now });
    const resB = await enrichLead(db, 'ws_iso_b', leadB, [pB], { now });
    expect(resA.status).toBe('completed');
    expect(resB.status).toBe('completed');

    const sA = scoped(db, 'ws_iso_a');
    const sB = scoped(db, 'ws_iso_b');

    // A cannot read B's facts, runs, settings, or usage
    expect(await getFacts(sA, leadB.id, { now })).toEqual([]);
    expect(await listRuns(sA, { leadId: leadB.id })).toEqual([]);
    expect(await getRun(sA, resB.run.id)).toBeNull();
    expect((await getUsageSummary(sA, now, 'Asia/Kolkata')).dailyInr).toBe(1);
    expect((await getUsageSummary(sB, now, 'Asia/Kolkata')).dailyInr).toBe(2);
    expect((await readEnrichmentSettings(db, 'ws_iso_a')).dailyCapRuns).toBe(10);
    expect((await readEnrichmentSettings(db, 'ws_iso_b')).dailyCapRuns).toBe(3);

    // ScopedDb rejects unscoped queries on enrichment tables
    await expect(sA.query('SELECT * FROM enrichment_facts')).rejects.toThrow(/unscoped/);
    await expect(sA.query('SELECT * FROM enrichment_runs')).rejects.toThrow(/unscoped/);

    // Composite FK prevents inserting a fact or run in workspace A pointing to workspace B's lead
    await expect(
      sA.query(
        `INSERT INTO enrichment_runs (workspace_id, id, lead_id, status) VALUES ($WS, 'bad_run', $1, 'running')`,
        [leadB.id],
      ),
    ).rejects.toThrow();
    await expect(
      sA.query(
        `INSERT INTO enrichment_facts (workspace_id, lead_id, field, value, source_url, method, confidence, expires_at)
         VALUES ($WS, $1, 'city', '"Pune"'::jsonb, 'https://alpha.example', 'website', 'high', $2::timestamptz)`,
        [leadB.id, exp],
      ),
    ).rejects.toThrow();

    await db.close();
  });

  it('cascades deletion when a lead is deleted and supports deleteFactsForLead / deleteEnrichmentForLead', async () => {
    const db = await openDb();
    const lead1 = await seedWorkspaceAndLead(db, 'ws_del', { id: 'lead_1' });
    const lead2 = await seedWorkspaceAndLead(db, 'ws_del', { id: 'lead_2' });
    const lead3 = await seedWorkspaceAndLead(db, 'ws_del', { id: 'lead_3' });
    const now = new Date('2026-11-29T10:00:00Z');
    const exp = new Date('2026-12-29T10:00:00Z').toISOString();

    const makeProvider = (url: string) => new FakeEnrichmentProvider({
      method: 'website',
      handler: () => ({
        costInr: 0,
        facts: [{
          field: 'city',
          value: 'Bengaluru',
          sourceUrl: url,
          method: 'website',
          confidence: 'high',
          fetchedAt: now.toISOString(),
          expiresAt: exp,
        }],
      }),
    });

    await enrichLead(db, 'ws_del', lead1, [makeProvider('https://one.example')], { now });
    await enrichLead(db, 'ws_del', lead2, [makeProvider('https://two.example')], { now });
    await enrichLead(db, 'ws_del', lead3, [makeProvider('https://three.example')], { now });

    const sdb = scoped(db, 'ws_del');

    // 1. deleteFactsForLead removes facts + attrs.enrichment but keeps runs
    await deleteFactsForLead(sdb, lead1.id);
    expect(await getFacts(sdb, lead1.id, { includeExpired: true })).toEqual([]);
    expect((await listRuns(sdb, { leadId: lead1.id })).length).toBe(1);
    const l1Row = (await sdb.query<any>(`SELECT attrs FROM leads WHERE workspace_id = $WS AND id = $1`, [lead1.id]))[0];
    expect(l1Row.attrs.enrichment).toBeUndefined();

    // 2. deleteEnrichmentForLead removes facts, runs, and attrs.enrichment
    await deleteEnrichmentForLead(sdb, lead2.id);
    expect(await getFacts(sdb, lead2.id, { includeExpired: true })).toEqual([]);
    expect(await listRuns(sdb, { leadId: lead2.id })).toEqual([]);
    const l2Row = (await sdb.query<any>(`SELECT attrs FROM leads WHERE workspace_id = $WS AND id = $1`, [lead2.id]))[0];
    expect(l2Row.attrs.enrichment).toBeUndefined();

    // 3. Deleting the lead row itself cascades to both enrichment_facts and enrichment_runs
    await sdb.query(`DELETE FROM leads WHERE workspace_id = $WS AND id = $1`, [lead3.id]);
    const rawFacts3 = await db.query(`SELECT * FROM enrichment_facts WHERE workspace_id = 'ws_del' AND lead_id = $1`, [lead3.id]);
    const rawRuns3 = await db.query(`SELECT * FROM enrichment_runs WHERE workspace_id = 'ws_del' AND lead_id = $1`, [lead3.id]);
    expect(rawFacts3).toEqual([]);
    expect(rawRuns3).toEqual([]);

    await db.close();
  });

  it('enforces atomic caps under concurrency (5 concurrent runs with cap of 2 allows only 2)', async () => {
    const db = await openDb();
    const leads = await Promise.all(
      [1, 2, 3, 4, 5].map((i) => seedWorkspaceAndLead(db, 'ws_conc', { id: `lead_${i}`, company: `Co ${i}`, email: `u@co${i}.example` })),
    );
    await writeEnrichmentSettings(db, 'ws_conc', { dailyCapRuns: 2, monthlyCapRuns: 10, dailyCapInr: 100, monthlyCapInr: 500 });

    let providerStarts = 0;
    const provider = new FakeEnrichmentProvider({
      method: 'website',
      estimatedCostInr: 1,
      handler: async (input) => {
        providerStarts++;
        await new Promise((r) => setTimeout(r, 15));
        return {
          costInr: 1,
          facts: [{
            field: 'city',
            value: 'Mumbai',
            sourceUrl: `https://co${input.lead.id}.example`,
            method: 'website',
            confidence: 'high',
            fetchedAt: input.now.toISOString(),
            expiresAt: new Date(input.now.getTime() + 86_400_000).toISOString(),
          }],
        };
      },
    });

    const now = new Date('2026-11-29T10:00:00Z');
    const results = await Promise.all(leads.map((l) => enrichLead(db, 'ws_conc', l, [provider], { now })));

    expect(providerStarts).toBe(2);
    expect(results.filter((r) => r.status === 'completed')).toHaveLength(2);
    expect(results.filter((r) => r.status === 'capped')).toHaveLength(3);

    const runs = await listRuns(scoped(db, 'ws_conc'), { limit: 20 });
    expect(runs.filter((r) => r.status === 'completed')).toHaveLength(2);
    expect(runs.filter((r) => r.status === 'capped')).toHaveLength(3);
    expect(runs.filter((r) => r.status === 'capped').every((r) => r.costInr === 0)).toBe(true);

    await db.close();
  });

  it('counts running and failed runs toward caps, refuses when estimatedCostInr exceeds INR cap, and ignores skipped/capped runs', async () => {
    const db = await openDb();
    const sdb = scoped(db, 'ws_cap');
    const lead = await seedWorkspaceAndLead(db, 'ws_cap', { id: 'lead_1' });
    const now = new Date('2026-11-29T10:00:00Z');

    const settings = await writeEnrichmentSettings(db, 'ws_cap', {
      dailyCapRuns: 3,
      monthlyCapRuns: 10,
      dailyCapInr: 10,
      monthlyCapInr: 50,
    });

    // Unit check: estimate alone exceeding INR cap must be refused
    expect(checkCap(settings, { dailyRuns: 0, dailyInr: 0, monthlyRuns: 0, monthlyInr: 0 }, 10.01).allowed).toBe(false);

    // 1. Estimated cost alone exceeds INR cap -> provider is never called, run marked 'capped'
    const expensive = new FakeEnrichmentProvider({ method: 'website', estimatedCostInr: 12 });
    const estRefused = await enrichLead(db, 'ws_cap', lead, [expensive], { now });
    expect(estRefused.status).toBe('capped');
    expect(expensive.calls).toHaveLength(0);

    // 2. Claim a 'running' run reserving 6 INR (1 of 3 runs, 6 of 10 INR)
    const claim1 = await claimRunIfUnderCap(sdb, { leadId: lead.id, now, settings, estimatedCostInr: 6 });
    expect(claim1.ok).toBe(true);

    // 3. Another run with estimatedCostInr=5 would reach 11 > 10 -> refused because running run is counted!
    const medium = new FakeEnrichmentProvider({ method: 'website', estimatedCostInr: 5 });
    const blockedByRunning = await enrichLead(db, 'ws_cap', lead, [medium], { now });
    expect(blockedByRunning.status).toBe('capped');
    expect(medium.calls).toHaveLength(0);

    // 4. Mark claim1 as 'failed' with cost 4 INR; failed run still counts toward run count and INR!
    if (claim1.ok) {
      await finishRun(sdb, claim1.run.id, { status: 'failed', finishedAt: now, sourcesTried: [], costInr: 4, error: 'timeout' });
    }
    const usage = await getUsageSummary(sdb, now, settings.timezone);
    expect(usage.dailyRuns).toBe(1);
    expect(usage.dailyInr).toBe(4);

    // 5. A cheap run (estimatedCostInr=6) now fits (4 + 6 <= 10)
    const cheap = new FakeEnrichmentProvider({
      method: 'website',
      estimatedCostInr: 6,
      handler: () => ({ costInr: 6, facts: [] }),
    });
    const ok2 = await enrichLead(db, 'ws_cap', lead, [cheap], { now });
    expect(ok2.status).toBe('completed');
    expect(cheap.calls).toHaveLength(1);

    await db.close();
  });

  it('uses workspace timezone (default Asia/Kolkata) and resets daily/monthly caps at 00:00 IST, not UTC', async () => {
    const db = await openDb();
    const sdb = scoped(db, 'ws_tz');
    const lead = await seedWorkspaceAndLead(db, 'ws_tz', { id: 'lead_tz' });

    const settings = await writeEnrichmentSettings(db, 'ws_tz', {
      dailyCapRuns: 1,
      monthlyCapRuns: 2,
      dailyCapInr: 100,
      monthlyCapInr: 200,
    });
    expect(settings.timezone).toBe('Asia/Kolkata');

    const provider = new FakeEnrichmentProvider({
      method: 'website',
      estimatedCostInr: 1,
      handler: () => ({ costInr: 1, facts: [] }),
    });

    // 2026-11-29 23:30:00 IST = 2026-11-29T18:00:00Z
    const tNov29LateIst = new Date('2026-11-29T18:00:00.000Z');
    expect((await enrichLead(db, 'ws_tz', lead, [provider], { now: tNov29LateIst })).status).toBe('completed');

    // 2026-11-29 23:59:59 IST = 2026-11-29T18:29:59Z -> still Nov 29 IST, daily cap=1 blocks
    const tBeforeMidnightIst = new Date('2026-11-29T18:29:59.000Z');
    expect((await enrichLead(db, 'ws_tz', lead, [provider], { now: tBeforeMidnightIst })).status).toBe('capped');

    // 2026-11-30 00:00:00 IST = 2026-11-29T18:30:00Z -> new IST day (even though UTC is still Nov 29!), daily cap resets
    const tMidnightIst = new Date('2026-11-29T18:30:00.000Z');
    expect((await enrichLead(db, 'ws_tz', lead, [provider], { now: tMidnightIst })).status).toBe('completed');

    // Monthly cap=2 is now hit for Nov IST; at 2026-11-30 23:59:59 IST (18:29:59Z) -> still blocked
    expect((await enrichLead(db, 'ws_tz', lead, [provider], { now: new Date('2026-11-30T18:29:59.000Z') })).status).toBe('capped');

    // 2026-12-01 00:00:00 IST = 2026-11-30T18:30:00Z -> new IST month, both daily & monthly reset!
    expect((await enrichLead(db, 'ws_tz', lead, [provider], { now: new Date('2026-11-30T18:30:00.000Z') })).status).toBe('completed');

    // Stored workspace timezone override is respected
    await writeEnrichmentSettings(db, 'ws_tz', { timezone: 'America/New_York' });
    expect((await readEnrichmentSettings(db, 'ws_tz')).timezone).toBe('America/New_York');
    expect((await getUsageSummary(sdb, new Date('2026-11-30T18:30:00.000Z'), 'America/New_York')).timezone).toBe('America/New_York');

    await db.close();
  });

  it('rejects HTML/script tags, oversized strings (>500), oversized JSON (>2KB), and invalid source_url in repo layer', async () => {
    const db = await openDb();
    const sdb = scoped(db, 'ws_hyg');
    const lead = await seedWorkspaceAndLead(db, 'ws_hyg', { id: 'lead_hyg' });
    const now = new Date('2026-11-29T10:00:00Z').toISOString();
    const exp = new Date('2026-12-29T10:00:00Z').toISOString();

    const baseFact = {
      field: 'business_summary',
      value: 'Plain text business summary',
      sourceUrl: 'https://acme.example/about',
      method: 'website' as const,
      confidence: 'high' as const,
      fetchedAt: now,
      expiresAt: exp,
    };

    // Script tag in string value
    await expect(
      upsertFacts(sdb, lead.id, null, [{ ...baseFact, value: 'Acme <script>alert(1)</script> Co' }]),
    ).rejects.toThrow(EnrichmentValidationError);

    // Script/HTML tag inside nested object/array
    await expect(
      upsertFacts(sdb, lead.id, null, [{ ...baseFact, field: 'tech_signals', value: { note: '<img src=x onerror=alert(1)>' } }]),
    ).rejects.toThrow(EnrichmentValidationError);

    // String > 500 chars
    await expect(
      upsertFacts(sdb, lead.id, null, [{ ...baseFact, value: 'a'.repeat(501) }]),
    ).rejects.toThrow(EnrichmentValidationError);

    // JSON > 2048 bytes (array of 5 strings of 450 chars each = > 2250 bytes)
    await expect(
      upsertFacts(sdb, lead.id, null, [{
        ...baseFact,
        field: 'recent_news',
        value: Array.from({ length: 5 }, (_, i) => `${i}${'x'.repeat(450)}`),
      }]),
    ).rejects.toThrow(EnrichmentValidationError);

    // Non-http/https source_url
    await expect(
      upsertFacts(sdb, lead.id, null, [{ ...baseFact, sourceUrl: 'javascript:alert(1)' }]),
    ).rejects.toThrow(EnrichmentValidationError);

    // source_url > 2048 chars
    await expect(
      upsertFacts(sdb, lead.id, null, [{ ...baseFact, sourceUrl: `https://acme.example/${'a'.repeat(2040)}` }]),
    ).rejects.toThrow(EnrichmentValidationError);

    // Valid plain text with comparison operator (not an HTML tag) succeeds
    const ok = await upsertFacts(sdb, lead.id, null, [{ ...baseFact, value: 'B2B supplier (< 50 employees) in Pune' }]);
    expect(ok).toHaveLength(1);

    await db.close();
  });

  it('filters expired facts and confidence levels, deduplicates upserts, and projects summary to leads.attrs.enrichment', async () => {
    const db = await openDb();
    const sdb = scoped(db, 'ws_exp');
    const lead = await seedWorkspaceAndLead(db, 'ws_exp', { id: 'lead_exp' });

    const t0 = new Date('2026-11-01T10:00:00Z');
    const tExpired = new Date('2026-11-15T10:00:00Z');
    const tFuture = new Date('2026-12-15T10:00:00Z');
    const checkNow = new Date('2026-11-29T10:00:00Z');

    await upsertFacts(sdb, lead.id, null, [
      {
        field: 'city',
        value: 'Pune',
        sourceUrl: 'https://acme.example/contact',
        method: 'website',
        confidence: 'medium',
        fetchedAt: t0.toISOString(),
        expiresAt: tExpired.toISOString(),
      },
      {
        field: 'industry',
        value: 'Industrial Manufacturing',
        sourceUrl: 'https://acme.example/about',
        method: 'website',
        confidence: 'high',
        fetchedAt: t0.toISOString(),
        expiresAt: tFuture.toISOString(),
      },
      {
        field: 'size_band',
        value: '11-50',
        sourceUrl: 'https://acme.example/about',
        method: 'website',
        confidence: 'low',
        fetchedAt: t0.toISOString(),
        expiresAt: tFuture.toISOString(),
      },
    ]);

    // Upsert same (workspace_id, lead_id, field, source_url) updates cleanly
    await upsertFacts(sdb, lead.id, null, [
      {
        field: 'industry',
        value: 'Precision Manufacturing',
        sourceUrl: 'https://acme.example/about',
        method: 'website',
        confidence: 'high',
        fetchedAt: checkNow.toISOString(),
        expiresAt: tFuture.toISOString(),
      },
    ]);

    const active = await getFacts(sdb, lead.id, { now: checkNow });
    expect(active.map((f) => f.field).sort()).toEqual(['industry', 'size_band']);
    expect(active.find((f) => f.field === 'industry')?.value).toBe('Precision Manufacturing');

    const withExpired = await getFacts(sdb, lead.id, { now: checkNow, includeExpired: true });
    expect(withExpired).toHaveLength(3);

    const highOnly = await getFacts(sdb, lead.id, { now: checkNow, minConfidence: 'high' });
    expect(highOnly.map((f) => f.field)).toEqual(['industry']);

    const summary = await projectLeadSummary(sdb, lead.id, { now: checkNow, minConfidence: 'medium' });
    expect(Object.keys(summary!.facts)).toEqual(['industry']);
    const leadRow = (await sdb.query<any>(`SELECT attrs FROM leads WHERE workspace_id = $WS AND id = $1`, [lead.id]))[0];
    expect(leadRow.attrs.enrichment.facts.industry.value).toBe('Precision Manufacturing');

    await db.close();
  });

  it('skips name+phone-only and consumer leads in plain English without invoking providers or counting against caps', async () => {
    const db = await openDb();
    const sdb = scoped(db, 'ws_skip');
    const namePhoneOnly = await seedWorkspaceAndLead(db, 'ws_skip', {
      id: 'lead_np',
      name: 'Ravi Kumar',
      company: null,
      email: null,
      phone: '+910000000002',
    });
    const freeMailOnly = await seedWorkspaceAndLead(db, 'ws_skip', {
      id: 'lead_fm',
      name: 'Priya Nair',
      company: null,
      email: 'fake.priya.contact@gmail.com',
      phone: '+910000000003',
    });
    const consumerLead = await seedWorkspaceAndLead(db, 'ws_skip', {
      id: 'lead_con',
      name: 'Kiran Shah',
      company: 'Acme Co',
      email: 'kiran@acme.example',
      attrs: { lead_type: 'consumer' },
    });

    const provider = new FakeEnrichmentProvider({ method: 'website', estimatedCostInr: 1 });
    const now = new Date('2026-11-29T10:00:00Z');

    const r1 = await enrichLead(db, 'ws_skip', namePhoneOnly, [provider], { now });
    expect(r1.status).toBe('skipped');
    expect(r1.reason).toBe('no company name or business website to look up');
    expect(r1.run.status).toBe('skipped');
    expect(r1.run.error).toBe('no company name or business website to look up');

    const r2 = await enrichLead(db, 'ws_skip', freeMailOnly, [provider], { now });
    expect(r2.status).toBe('skipped');
    expect(r2.reason).toBe('no company name or business website to look up');

    const r3 = await enrichLead(db, 'ws_skip', consumerLead, [provider], { now });
    expect(r3.status).toBe('skipped');
    expect(r3.reason).toContain('only look up business information');

    expect(provider.calls).toHaveLength(0);
    const usage = await getUsageSummary(sdb, now, 'Asia/Kolkata');
    expect(usage.dailyRuns).toBe(0);
    expect(usage.dailyInr).toBe(0);

    await db.close();
  });

  it('respects workspace master switch (enabled=false) and allowedSources filter', async () => {
    const db = await openDb();
    const lead = await seedWorkspaceAndLead(db, 'ws_cfg', { id: 'lead_cfg' });
    const now = new Date('2026-11-29T10:00:00Z');

    const pWeb = new FakeEnrichmentProvider({ method: 'website', estimatedCostInr: 0 });
    const pPlaces = new FakeEnrichmentProvider({ method: 'google_places', estimatedCostInr: 2 });

    await writeEnrichmentSettings(db, 'ws_cfg', { enabled: false });
    const off = await enrichLead(db, 'ws_cfg', lead, [pWeb, pPlaces], { now });
    expect(off.status).toBe('skipped');
    expect(pWeb.calls).toHaveLength(0);
    expect(pPlaces.calls).toHaveLength(0);

    await writeEnrichmentSettings(db, 'ws_cfg', { enabled: true, allowedSources: ['website'] });
    const partial = await enrichLead(db, 'ws_cfg', lead, [pWeb, pPlaces], { now });
    expect(partial.status).toBe('completed');
    expect(pWeb.calls).toHaveLength(1);
    expect(pPlaces.calls).toHaveLength(0);

    await db.close();
  });
});
