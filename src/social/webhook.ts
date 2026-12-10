// The platform's one inbound webhook, POST /webhooks/zernio (unit 18). The signature proves it came from the service; the profile in the
// delivery, checked against our own record, says which business it is for.
import { parseZernioWebhook, verifyZernioSignature, zernioWebhookSecret } from '../channels/zernio.js';
import type { Db } from '../db.js';
import type { Engine } from '../engine.js';
import { processInbound } from '../messaging/intake.js';
import { DEFAULT_WORKSPACE, scoped } from '../tenancy/scope.js';
import { noteSent, saveSocial } from './inbound.js';
import { getConnection } from './store.js';

export interface SocialHook {
  db: Db; apiKey: string | undefined; payload: string; headers: Record<string, string | undefined>;
  engineFor: (workspaceId: string) => Promise<Engine>;
  track: (p: Promise<unknown>) => void;
  /** How long to wait for the id of our own send before deciding someone else typed a message (tests shorten it). */
  echoWait?: () => Promise<void>;
}

/** The businesses a delivery is for: active ones whose recorded profile is exactly the one named. */
async function recipients(db: Db, payload: string): Promise<{ ws: string; profileId: string }[]> {
  let b: any;
  try { b = JSON.parse(payload); } catch { return []; }
  const out: { ws: string; profileId: string }[] = [];
  for (const p of Array.isArray(b?.profiles) ? b.profiles.slice(0, 20) : []) {
    const ws = p?.externalId, profileId = p?.id;
    if (typeof ws !== 'string' || typeof profileId !== 'string' || !ws || ws.length > 100 || ws === DEFAULT_WORKSPACE) continue;
    const live = await db.query(`SELECT 1 FROM workspaces WHERE id=$1 AND status='active'`, [ws]);
    if (live.length && (await getConnection(scoped(db, ws))) === profileId) out.push({ ws, profileId });
  }
  return out;
}

export async function handleSocialWebhook(h: SocialHook): Promise<{ status: number; body: unknown }> {
  const key = h.apiKey?.trim();
  if (!key) return { status: 503, body: { error: 'social webhook disabled: not set up' } };
  if (!verifyZernioSignature(h.payload, h.headers, zernioWebhookSecret(key))) return { status: 401, body: { error: 'bad signature' } };
  const work: { engine: Engine; events: ReturnType<typeof parseZernioWebhook> }[] = [];
  try {
    for (const r of await recipients(h.db, h.payload)) {
      const engine = await h.engineFor(r.ws);
      const events = parseZernioWebhook(h.payload, r.profileId);
      for (const e of events) if (e.kind === 'received') await saveSocial(engine, e);
      work.push({ engine, events });
    }
  } catch (e) {
    console.error('[social webhook] save failed:', String(e));
    return { status: 500, body: { error: 'save failed' } }; // it is sent again
  }
  h.track((async () => {
    for (const { engine, events } of work) for (const e of events) {
      try {
        if (e.kind === 'received') await processInbound(engine);
        else await noteSent(engine, e, h.echoWait);
      } catch (err) { console.error('[social webhook] event failed:', e.kind, String(err)); }
    }
  })());
  return { status: 200, body: { ok: true } };
}
