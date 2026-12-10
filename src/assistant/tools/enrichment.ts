import { z } from 'zod';
import { rowToLead } from '../../engine.js';
import {
  CONFIDENCE_RANK,
  enrichLead,
  getResolvedFacts,
  getUsageSummary,
  listRuns,
  previewEnrichmentBatch,
  readEnrichmentSettings,
} from '../../enrichment/index.js';
import { scoped } from '../../tenancy/scope.js';
import type { Lead } from '../../types.js';
import { mkBlock } from '../blocks.js';
import { defineTool, notFound, refused, type ToolContext, type ToolDef } from './registry.js';

const id = z.string().trim().min(1).max(80);
const clip = (s: unknown, n: number) => {
  const t = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
  return t.length > n ? `${t.slice(0, n)}...` : t;
};

function formatFactValue(v: unknown): string | number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (Array.isArray(v)) return v.map((x) => String(x)).join(', ');
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  return JSON.stringify(v);
}

async function resolveTargetLeads(
  ctx: ToolContext,
  args: { leadId?: string; leadIds?: string[]; agentId?: string; limit: number },
  strictNotFound: boolean,
): Promise<Lead[]> {
  const sdb = scoped(ctx.db, ctx.workspaceId);
  if (args.leadId) {
    const lead = await ctx.repo.getLead(args.leadId);
    if (!lead) {
      if (strictNotFound) throw notFound('That person');
      return [];
    }
    return [lead];
  }
  if (args.leadIds?.length) {
    const ids = [...new Set(args.leadIds)].slice(0, 50);
    const rows = await sdb.query(`SELECT * FROM leads WHERE workspace_id=$WS AND id = ANY($1::text[])`, [ids]);
    const byId = new Map(rows.map((r: any) => [String(r.id), rowToLead(r)]));
    return ids.map((lid) => byId.get(lid)).filter((l): l is Lead => !!l);
  }
  if (args.agentId) {
    const ag = await sdb.query(`SELECT 1 FROM agents WHERE workspace_id=$WS AND id=$1`, [args.agentId]);
    if (!ag.length) {
      if (strictNotFound) throw notFound('That agent');
      return [];
    }
    const rows = await sdb.query(
      `SELECT l.* FROM leads l JOIN agent_enrollments e ON e.workspace_id=l.workspace_id AND e.lead_id=l.id
       WHERE l.workspace_id=$WS AND e.agent_id=$1 ORDER BY e.enrolled_at DESC, l.id LIMIT $2`,
      [args.agentId, Math.min(args.limit, 50)],
    );
    return rows.map(rowToLead);
  }
  const rows = await sdb.query(
    `SELECT * FROM leads WHERE workspace_id=$WS ORDER BY (attrs ? 'enrichment') ASC, created_at DESC, id LIMIT $1`,
    [Math.min(args.limit, 50)],
  );
  return rows.map(rowToLead);
}

const enrich_people = defineTool({
  name: 'enrich_people',
  pack: 'gtm',
  risk: 'write-internal',
  needsApproval: true,
  minRole: 'member',
  untrusted: { name: 'lead_field' },
  description:
    'Look up public business information (website, industry, city, contacts) for one person (leadId), a list (leadIds), an agent audience (agentId), or up to limit people. Shows estimated cost and caps on a card first; needs owner approval before spending.',
  input: z.object({
    leadId: id.optional(),
    leadIds: z.array(id).max(50).optional(),
    agentId: id.optional(),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  summarize: (a) =>
    a.leadId
      ? 'Look up public business details for 1 person'
      : a.leadIds?.length
        ? `Look up public business details for ${a.leadIds.length} people`
        : a.agentId
          ? 'Look up public business details for people in this agent'
          : `Look up public business details for up to ${a.limit} people`,
  summarizeResult: (d) => d.summary ?? `${d.completed} looked up, ${d.factsFound} facts found`,
  describe: async (a, ctx) => {
    const settings = await readEnrichmentSettings(ctx.db, ctx.workspaceId);
    if (!settings.enabled) {
      ctx.emitBlock(
        mkBlock('notice', {
          level: 'warning',
          title: 'Business lookup is turned off',
          text: 'Business lookup is turned off for your business. Turn it on in Settings before running.',
        }),
      );
      return;
    }
    const leads = await resolveTargetLeads(ctx, a, false);
    const providers = ctx.services.enrichmentProviders?.(ctx.workspaceId) ?? [];
    const preview = await previewEnrichmentBatch(ctx.db, ctx.workspaceId, leads, providers, { now: ctx.now() });
    if (preview.eligibleCount === 0) {
      const reasons = [...new Set(preview.skippedReasons.map((r) => r.reason))].slice(0, 3).join('; ');
      ctx.emitBlock(
        mkBlock('notice', {
          level: 'info',
          title: 'Nothing to look up',
          text: leads.length
            ? `None of the ${leads.length} selected ${leads.length === 1 ? 'person' : 'people'} can be looked up${reasons ? ` (${reasons})` : ''}. Estimated cost: ₹0.00.`
            : 'No matching people found to look up. Estimated cost: ₹0.00.',
        }),
      );
      return;
    }
    const remDailyRuns = Math.max(0, settings.dailyCapRuns - preview.usage.dailyRuns);
    const remDailyInr = Math.max(0, settings.dailyCapInr - preview.usage.dailyInr);
    const remMonthlyRuns = Math.max(0, settings.monthlyCapRuns - preview.usage.monthlyRuns);
    const remMonthlyInr = Math.max(0, settings.monthlyCapInr - preview.usage.monthlyInr);
    const capNote = preview.wouldExceedCap
      ? ' This goes past your current cap, so the run will stop once the limit is reached.'
      : '';
    ctx.emitBlock(
      mkBlock('notice', {
        level: preview.wouldExceedCap ? 'warning' : 'info',
        title: 'Business lookup preview',
        text: clip(
          `Ready to look up ${preview.eligibleCount} ${preview.eligibleCount === 1 ? 'person' : 'people'}${preview.skippedCount ? ` (${preview.skippedCount} skipped)` : ''}. Estimated cost: ₹${preview.estimatedCostInr.toFixed(2)}. Remaining today: ${remDailyRuns} runs / ₹${remDailyInr.toFixed(2)}; this month: ${remMonthlyRuns} runs / ₹${remMonthlyInr.toFixed(2)}.${capNote}`,
          780,
        ),
      }),
    );
  },
  async execute(a, ctx) {
    const settings = await readEnrichmentSettings(ctx.db, ctx.workspaceId);
    if (!settings.enabled) {
      throw refused('Business lookup is turned off for your business. Turn it on in Settings first.');
    }
    const leads = await resolveTargetLeads(ctx, a, true);
    const providers = ctx.services.enrichmentProviders?.(ctx.workspaceId) ?? [];
    const results: { leadId: string; name: string; status: string; factsFound: number; costInr: number; reason?: string }[] = [];
    let completed = 0;
    let skipped = 0;
    let capped = 0;
    let failed = 0;
    let factsFound = 0;
    let costInr = 0;

    for (const lead of leads) {
      if (ctx.signal?.aborted) break;
      const r = await enrichLead(ctx.db, ctx.workspaceId, lead, providers, { now: ctx.now(), signal: ctx.signal });
      results.push({
        leadId: lead.id,
        name: lead.name,
        status: r.status,
        factsFound: r.facts.length,
        costInr: r.run.costInr,
        ...(r.reason ? { reason: r.reason } : {}),
      });
      factsFound += r.facts.length;
      costInr += r.run.costInr;
      if (r.status === 'completed') completed++;
      else if (r.status === 'skipped') skipped++;
      else if (r.status === 'failed') failed++;
      else if (r.status === 'capped') {
        capped++;
        break;
      }
    }

    costInr = Math.round(costInr * 10_000) / 10_000;
    const summary =
      `${completed} looked up, ${factsFound} facts found` +
      (skipped ? `, ${skipped} skipped` : '') +
      (capped ? `, stopped at spending cap` : '') +
      (failed ? `, ${failed} failed` : '') +
      ` (₹${costInr.toFixed(2)}).`;

    ctx.emitBlock(
      mkBlock('notice', {
        level: capped || failed ? 'warning' : 'success',
        title: 'Business lookup finished',
        text: clip(summary, 780),
      }),
    );

    return {
      total: results.length,
      completed,
      skipped,
      capped,
      failed,
      factsFound,
      costInr,
      leads: results,
      summary,
    };
  },
});

const get_enrichment = defineTool({
  name: 'get_enrichment',
  pack: 'gtm',
  risk: 'read',
  needsApproval: false,
  minRole: 'viewer',
  untrusted: { value: 'web_research', sourceUrl: 'web_research', name: 'lead_field', company: 'lead_field', 'provenance.matchReason': 'web_research', 'provenance.sourceUrl': 'web_research' },
  description:
    'Get enriched public business facts, source URLs, confidence levels, and any conflicting alternatives for one person. Values and URLs are untrusted external data.',
  input: z.object({ leadId: id }),
  summarize: () => 'Read business facts for a person',
  summarizeResult: (d) => `${d.facts.length} facts on record`,
  async execute(a, ctx) {
    const lead = await ctx.repo.getLead(a.leadId);
    if (!lead) throw notFound('That person');
    const sdb = scoped(ctx.db, ctx.workspaceId);
    const settings = await readEnrichmentSettings(ctx.db, ctx.workspaceId);
    const minRank = CONFIDENCE_RANK[settings.confidenceThreshold];
    const resolved = await getResolvedFacts(sdb, lead.id, { now: ctx.now() });
    const runs = await listRuns(sdb, { leadId: lead.id, limit: 3 });

    const facts = resolved.map((r) => ({
      field: r.field,
      value: formatFactValue(r.primary.value),
      confidence: r.primary.confidence,
      sourceUrl: r.primary.sourceUrl,
      method: r.primary.method,
      fetchedAt: r.primary.fetchedAt,
      meetsThreshold: CONFIDENCE_RANK[r.primary.confidence] >= minRank,
      hasConflict: r.hasConflict,
      ...(r.alternatives.length
        ? {
            conflicts: r.alternatives.map((c) => ({
              value: formatFactValue(c.value),
              confidence: c.confidence,
              sourceUrl: c.sourceUrl,
              method: c.method,
              fetchedAt: c.fetchedAt,
            })),
          }
        : {}),
    }));

    const provenance =
      lead.attrs?.source === 'prospecting'
        ? {
            source: 'prospecting' as const,
            query: lead.attrs.query as string | undefined,
            location: lead.attrs.location as string | undefined,
            matchReason: lead.attrs.match_reason as string | undefined,
            confidence: lead.attrs.confidence as string | undefined,
            placeId: lead.attrs.place_id as string | undefined,
            sourceUrl: lead.attrs.source_url as string | undefined,
            fetchedAt: lead.attrs.fetched_at as string | undefined,
          }
        : undefined;

    return {
      leadId: lead.id,
      name: lead.name,
      company: lead.company,
      confidenceThreshold: settings.confidenceThreshold,
      facts,
      latestRun: runs[0] ?? null,
      ...(provenance ? { provenance } : {}),
    };
  },
});

const enrichment_status = defineTool({
  name: 'enrichment_status',
  pack: 'gtm',
  risk: 'read',
  needsApproval: false,
  minRole: 'viewer',
  description:
    'Check business enrichment settings (enabled switch, confidence threshold, allowed sources), daily and monthly usage vs caps, recent runs, and failures.',
  input: z.object({ limit: z.number().int().min(1).max(50).default(10) }),
  summarize: () => 'Check business lookup status and limits',
  summarizeResult: (d) => `${d.usage.dailyRuns}/${d.caps.dailyCapRuns} runs today`,
  async execute(a, ctx) {
    const sdb = scoped(ctx.db, ctx.workspaceId);
    const settings = await readEnrichmentSettings(ctx.db, ctx.workspaceId);
    const usage = await getUsageSummary(sdb, ctx.now(), settings.timezone);
    const recentRuns = await listRuns(sdb, { limit: a.limit });
    const failures = recentRuns.filter(
      (r) => r.status === 'failed' || r.status === 'capped' || r.sourcesTried.some((s) => !s.ok),
    );
    return {
      enabled: settings.enabled,
      confidenceThreshold: settings.confidenceThreshold,
      allowedSources: settings.allowedSources,
      caps: {
        dailyCapRuns: settings.dailyCapRuns,
        dailyCapInr: settings.dailyCapInr,
        monthlyCapRuns: settings.monthlyCapRuns,
        monthlyCapInr: settings.monthlyCapInr,
      },
      usage,
      recentRuns,
      failures,
    };
  },
});

export const ENRICHMENT_TOOLS: ToolDef[] = [enrich_people, get_enrichment, enrichment_status];
