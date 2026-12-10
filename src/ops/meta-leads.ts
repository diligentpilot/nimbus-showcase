import { createHmac, timingSafeEqual } from 'node:crypto';

// Meta (Facebook/Instagram) Lead Ads webhook. Every assumption about Meta's shapes lives in this file.
// Sources (checked against developers.facebook.com on the day this was written):
//  - Webhook verification: GET with hub.mode=subscribe, hub.verify_token, hub.challenge; reply with the challenge.
//  - Delivery: POST, JSON {object:'page', entry:[{id, time, changes:[{field:'leadgen', value:{leadgen_id, page_id, form_id, adgroup_id, ad_id, created_time}}]}]}
//  - Signature: X-Hub-Signature-256 = 'sha256=' + hex HMAC-SHA256(raw body, app secret). (The page does not spell out
//    "HMAC/hex/raw body"; this is the long-standing Graph API behaviour and what the WhatsApp route here already uses.)
//  - Lead fetch: GET https://graph.facebook.com/{version}/{leadgen_id}?access_token=... returns
//    {created_time, id, ad_id, form_id, field_data:[{name, values:[...]}]}. Needs leads_retrieval + pages_manage_ads etc.
type Env = Record<string, string | undefined>;

export const DEFAULT_GRAPH_VERSION = 'v25.0'; // ASSUMED current; override with META_GRAPH_VERSION

/** The route exists only when all three are set; otherwise it answers 404. */
export function metaLeadsEnabled(env: Env): boolean {
  return !!(env.META_LEADS_VERIFY_TOKEN && env.META_APP_SECRET && env.META_LEADS_TOKEN);
}

const eq = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function verifyMetaChallenge(q: URLSearchParams, env: Env): string | null {
  const token = env.META_LEADS_VERIFY_TOKEN;
  const given = q.get('hub.verify_token');
  const challenge = q.get('hub.challenge');
  if (!token || q.get('hub.mode') !== 'subscribe' || !given || !challenge || !eq(given, token)) return null;
  return challenge;
}

export function verifyMetaSignature(rawBody: string, header: string | undefined, appSecret: string | undefined): boolean {
  if (!appSecret || !header) return false;
  const m = /^sha256=([0-9a-f]+)$/i.exec(header.trim());
  if (!m) return false;
  return eq(m[1]!.toLowerCase(), createHmac('sha256', appSecret).update(rawBody).digest('hex'));
}

export interface LeadgenChange { leadgenId: string; pageId?: string; formId?: string; adId?: string; adgroupId?: string; createdTime?: number }

export function parseLeadgenChanges(rawBody: string): LeadgenChange[] {
  let j: any;
  try { j = JSON.parse(rawBody); } catch { return []; }
  const out: LeadgenChange[] = [];
  for (const e of Array.isArray(j?.entry) ? j.entry : []) {
    for (const c of Array.isArray(e?.changes) ? e.changes : []) {
      if (c?.field !== 'leadgen' || c?.value?.leadgen_id == null) continue;
      const v = c.value;
      out.push({
        leadgenId: String(v.leadgen_id),
        ...(v.page_id != null ? { pageId: String(v.page_id) } : {}), ...(v.form_id != null ? { formId: String(v.form_id) } : {}),
        ...(v.ad_id != null ? { adId: String(v.ad_id) } : {}), ...(v.adgroup_id != null ? { adgroupId: String(v.adgroup_id) } : {}),
        ...(typeof v.created_time === 'number' ? { createdTime: v.created_time } : {}),
      });
    }
  }
  return out;
}

export function graphLeadUrl(env: Env, leadgenId: string): string {
  const ver = (env.META_GRAPH_VERSION || DEFAULT_GRAPH_VERSION).replace(/^(?!v)/, 'v');
  return `https://graph.facebook.com/${ver}/${encodeURIComponent(leadgenId)}?access_token=${encodeURIComponent(env.META_LEADS_TOKEN ?? '')}`;
}

/** field_data [{name, values[]}] -> flat object (multiple values joined with ", "). */
export function fieldDataToObject(resp: any): Record<string, string> {
  const o: Record<string, string> = {};
  for (const f of Array.isArray(resp?.field_data) ? resp.field_data : []) {
    if (typeof f?.name !== 'string') continue;
    const vals = (Array.isArray(f.values) ? f.values : []).map(String).filter(Boolean);
    if (vals.length) o[f.name] = vals.join(', ');
  }
  return o;
}

export async function fetchMetaLead(env: Env, change: LeadgenChange, fetchImpl: typeof fetch = fetch): Promise<Record<string, unknown>> {
  let res: Response;
  try { res = await fetchImpl(graphLeadUrl(env, change.leadgenId)); } catch (e) {
    throw new Error(`meta graph request failed: ${e instanceof Error ? e.message : String(e)}`); // never include the URL: it carries the token
  }
  const text = await res.text();
  let j: any = {};
  try { j = JSON.parse(text); } catch { /* non-JSON */ }
  if (!res.ok) throw new Error(`meta graph ${res.status}: ${String(j?.error?.message ?? text).slice(0, 200)}`);
  return {
    ...fieldDataToObject(j),
    external_id: String(j.id ?? change.leadgenId),
    source: 'meta_ad',
    form_id: String(j.form_id ?? change.formId ?? ''),
    meta_ad_id: String(j.ad_id ?? change.adId ?? ''),
    meta_adgroup_id: change.adgroupId ?? '',
    meta_page_id: change.pageId ?? '',
    meta_created_time: String(j.created_time ?? ''),
  };
}
