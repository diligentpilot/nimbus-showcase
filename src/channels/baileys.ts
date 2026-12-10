import type { ChannelAdapter, Lead, SendResult } from '../types.js';
import { normalizePhone } from './whatsapp.js';

// UNOFFICIAL WhatsApp adapter (Baileys / WhatsApp Web protocol) for a proof-of-concept on a
// DEDICATED SECONDARY NUMBER. It violates WhatsApp's Terms of Service; the number can be banned.
// Use the official Cloud API (src/channels/whatsapp.ts) for anything real.
//
// Env: BAILEYS_AUTH_DIR (default ./data/baileys-auth), BAILEYS_LOG_LEVEL (default silent).
// Verified against @whiskeysockets/baileys 7.0.0-rc14 type definitions + README (see docs/BAILEYS-SETUP.md).

export type BaileysStatus = 'connecting' | 'open' | 'closed' | 'logged_out';
export const SESSION_UNAVAILABLE = 'whatsapp session unavailable';

// ---------------------------------------------------------------------------------------------
// Baileys driver: EVERY call into the library lives in this section. If Baileys' API drifts,
// fix it here only.
// ---------------------------------------------------------------------------------------------
export interface DriverEvents {
  onQr(qr: string): void;
  onOpen(): void;
  onClose(info: { statusCode?: number; message?: string }): void;
  onMessage(m: RawInbound): void;
}
export interface RawInbound {
  id?: string;
  jid: string; // remoteJid
  jidAlt?: string; // phone-number JID when remoteJid is a LID
  fromMe: boolean;
  text: string | null;
  name?: string; // the sender's WhatsApp display name
}
export interface Driver {
  lookup(jid: string): Promise<{ exists: boolean; jid: string } | null>;
  sendText(jid: string, text: string): Promise<{ id?: string }>;
  resolveLid(lid: string): Promise<string | null>; // LID -> phone-number JID
  end(): void;
}
export const CLOSE_CODES = { loggedOut: 401, forbidden: 403, connectionReplaced: 440, badSession: 500, restartRequired: 515 };

export async function connectDriver(authDir: string, ev: DriverEvents, logLevel = 'silent'): Promise<Driver> {
  const baileys: any = await import('@whiskeysockets/baileys');
  const makeWASocket = baileys.default?.default ?? baileys.default ?? baileys.makeWASocket;
  const { useMultiFileAuthState, Browsers } = baileys;
  const { default: pino } = await import('pino');
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  // printQRInTerminal was removed in v7: the QR arrives via connection.update and we render it ourselves.
  const sock = makeWASocket({
    auth: state,
    browser: Browsers.ubuntu('GTM Agents'),
    logger: pino({ level: logLevel }),
  });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', (u: any) => {
    if (u.qr) ev.onQr(u.qr);
    if (u.connection === 'open') ev.onOpen();
    if (u.connection === 'close') {
      const err = u.lastDisconnect?.error;
      ev.onClose({ statusCode: err?.output?.statusCode, message: err?.message });
    }
  });
  sock.ev.on('messages.upsert', (e: any) => {
    if (e.type !== 'notify') return; // history/append are not new inbound messages
    for (const m of e.messages ?? []) {
      const c = m.message;
      ev.onMessage({
        ...(typeof m.key?.id === 'string' && m.key.id ? { id: m.key.id } : {}),
        jid: m.key?.remoteJid ?? '',
        jidAlt: m.key?.remoteJidAlt,
        fromMe: !!m.key?.fromMe,
        text: c?.conversation ?? c?.extendedTextMessage?.text ?? null,
        ...(typeof m.pushName === 'string' && m.pushName ? { name: m.pushName } : {}),
      });
    }
  });
  return {
    async lookup(jid) {
      const r = await sock.onWhatsApp(jid);
      const first = r?.[0];
      return first ? { exists: !!first.exists, jid: first.jid } : null;
    },
    async sendText(jid, text) {
      const sent = await sock.sendMessage(jid, { text });
      return { id: sent?.key?.id };
    },
    async resolveLid(lid) {
      try { return (await sock.signalRepository?.lidMapping?.getPNForLID(lid)) ?? null; } catch { return null; }
    },
    end() { try { sock.end(undefined); } catch { /* already closed */ } },
  };
}

export async function renderQr(qr: string): Promise<void> {
  try {
    const mod: any = await import('qrcode-terminal' as string);
    (mod.default ?? mod).generate(qr, { small: true });
  } catch {
    console.log('[baileys] QR (render with any QR tool):', qr);
  }
}

// ---------------------------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------------------------
export interface BaileysOpts {
  onInbound: (m: { phone: string; text: string; messageId?: string; name?: string }) => void | Promise<void>;
  /** A text the owner (or our own sending) put into a chat with a person. */
  onOwnerMessage?: (m: { phone: string; text: string; messageId?: string }) => void | Promise<void>;
  hasOpenWindow?: (lead: Lead) => Promise<boolean>; // accepted for interface parity; plain text has no template window
  onQr?: (qr: string) => void;
  // test seams
  connect?: (authDir: string, ev: DriverEvents) => Promise<Driver>;
  sleep?: (ms: number) => Promise<void>;
  gapMs?: () => number; // default: random 20-60 s
  reconnectDelayMs?: (attempt: number) => number;
}

export type BaileysAdapter = ChannelAdapter & {
  start(): Promise<void>;
  stop(): Promise<void>;
  status(): BaileysStatus;
  /** Latest pairing QR string while WhatsApp is waiting for a scan, else null (read-only getter for the operator UI). */
  qr(): string | null;
};

const defaultGap = () => 20_000 + Math.floor(Math.random() * 40_000);
const defaultBackoff = (attempt: number) => Math.min(2000 * 2 ** attempt, 5 * 60_000);

// Phone-number JID -> E.164. Strips device suffix; returns null for non-user JIDs.
export function jidToPhone(jid: string): string | null {
  const m = /^(\d{6,15})(?::\d+)?@s\.whatsapp\.net$/.exec(jid);
  return m ? '+' + m[1] : null;
}

export function phoneToJid(phone: string): string | null {
  const p = normalizePhone(phone);
  return p ? `${p.slice(1)}@s.whatsapp.net` : null;
}

export function createBaileysAdapter(env: NodeJS.ProcessEnv, opts: BaileysOpts): BaileysAdapter {
  const authDir = env.BAILEYS_AUTH_DIR || './data/baileys-auth';
  const logLevel = env.BAILEYS_LOG_LEVEL || 'silent';
  const connect = opts.connect ?? ((dir, ev) => connectDriver(dir, ev, logLevel));
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const gapMs = opts.gapMs ?? defaultGap;
  const backoff = opts.reconnectDelayMs ?? defaultBackoff;

  let status: BaileysStatus = 'closed';
  let driver: Driver | null = null;
  let stopped = false;
  let fatal = false; // logged out / forbidden / replaced: never auto-retry
  let attempts = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let lastSendAt = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let currentQr: string | null = null; // only while waiting to be scanned

  const events: DriverEvents = {
    onQr: (qr) => { currentQr = qr; (opts.onQr ?? ((q) => void renderQr(q)))(qr); },
    onOpen() {
      status = 'open';
      currentQr = null;
      attempts = 0;
      console.warn('[baileys] connection open');
    },
    onClose({ statusCode, message }) {
      driver = null;
      currentQr = null;
      if (stopped) { status = 'closed'; return; }
      if (statusCode === CLOSE_CODES.loggedOut) {
        fatal = true; status = 'logged_out';
        console.error('!!! [baileys] LOGGED OUT by WhatsApp (session revoked or number banned). NOT retrying. Re-pair with: npx tsx src/channels/baileys-login.ts !!!');
        return;
      }
      if (statusCode === CLOSE_CODES.forbidden) {
        fatal = true; status = 'closed';
        console.error('!!! [baileys] WhatsApp returned 403 (account restricted or banned). NOT retrying. Sends are disabled. See docs/BAILEYS-SETUP.md !!!');
        return;
      }
      if (statusCode === CLOSE_CODES.connectionReplaced || statusCode === CLOSE_CODES.badSession) {
        fatal = true; status = 'closed';
        console.error(`!!! [baileys] session closed with code ${statusCode} (${message ?? ''}); another client may be using this login. NOT retrying. !!!`);
        return;
      }
      status = 'connecting';
      if (statusCode === CLOSE_CODES.restartRequired) { void open(); return; } // normal right after pairing
      const delay = backoff(attempts++);
      console.warn(`[baileys] disconnected (code ${statusCode ?? 'unknown'}); reconnecting in ${Math.round(delay / 1000)}s`);
      retryTimer = setTimeout(() => void open(), delay);
      retryTimer.unref?.();
    },
    onMessage(raw) {
      void handleInbound(raw).catch((e) => console.error('[baileys] inbound handler failed:', String(e)));
    },
  };

  async function handleInbound(raw: RawInbound): Promise<void> {
    if ((raw.fromMe && !opts.onOwnerMessage) || !raw.text || !raw.text.trim()) return;
    let phone: string | null = null;
    if (raw.jid.endsWith('@s.whatsapp.net')) phone = jidToPhone(raw.jid);
    else if (raw.jid.endsWith('@lid')) {
      const pn = raw.jidAlt ?? (await driver?.resolveLid(raw.jid)) ?? null;
      phone = pn ? jidToPhone(pn) : null;
      if (!phone) { console.warn('[baileys] inbound from a LID with no known phone number; ignored'); return; }
    }
    if (!phone) return; // groups (@g.us), status@broadcast, newsletters, broadcast lists
    const m = { phone, text: raw.text.trim(), ...(raw.id ? { messageId: raw.id } : {}) };
    if (raw.fromMe) await opts.onOwnerMessage!(m); // pushName on these is the owner's own
    else await opts.onInbound({ ...m, ...(raw.name ? { name: raw.name } : {}) });
  }

  async function open(): Promise<void> {
    if (stopped || fatal) return;
    status = 'connecting';
    try {
      driver = await connect(authDir, events);
    } catch (e) {
      console.error('[baileys] connect failed:', String(e));
      if (stopped) return;
      const delay = backoff(attempts++);
      retryTimer = setTimeout(() => void open(), delay);
      retryTimer.unref?.();
    }
  }

  async function doSend(lead: Lead, body: string): Promise<SendResult> {
    if (status !== 'open' || !driver) return { ok: false, error: SESSION_UNAVAILABLE };
    const jid = lead.phone ? phoneToJid(lead.phone) : null;
    if (!jid) return { ok: false, error: 'lead has no valid phone' };
    let found: { exists: boolean; jid: string } | null;
    try {
      found = await driver.lookup(jid);
    } catch (e) {
      return { ok: false, error: `baileys lookup failed: ${(e as Error).message}` };
    }
    if (!found?.exists) return { ok: false, error: 'number is not on WhatsApp' };
    // Honest pacing: one send at a time, random 20-60 s apart.
    if (lastSendAt) {
      const wait = lastSendAt + gapMs() - Date.now();
      if (wait > 0) await sleep(wait);
    }
    if (stopped || status !== 'open' || !driver) return { ok: false, error: SESSION_UNAVAILABLE };
    lastSendAt = Date.now();
    try {
      const sent = await driver.sendText(found.jid, body);
      return sent.id ? { ok: true, externalId: sent.id } : { ok: false, error: 'baileys: no message id returned' };
    } catch (e) {
      return { ok: false, error: `baileys send failed: ${(e as Error).message}`, uncertain: true };
    }
  }

  return {
    channel: 'whatsapp',
    meterSku: 'whatsapp.linked',
    status: () => status,
    qr: () => (status === 'open' ? null : currentQr),
    async start() {
      stopped = false; fatal = false; attempts = 0;
      console.warn('!!! [baileys] UNOFFICIAL WhatsApp API in use. This violates WhatsApp\'s Terms of Service and the number can be banned. Proof-of-concept on a dedicated secondary number only. !!!');
      await open();
    },
    async stop() {
      stopped = true;
      currentQr = null;
      if (retryTimer) clearTimeout(retryTimer);
      driver?.end();
      driver = null;
      status = 'closed';
    },
    send(lead, msg) {
      // Fail fast (outside the queue) when the session is known to be dead, so the engine's error pause is not delayed.
      if (status === 'logged_out' || fatal) return Promise.resolve({ ok: false, error: SESSION_UNAVAILABLE });
      const run = queue.then(() => doSend(lead, msg.body));
      queue = run.catch(() => undefined);
      return run;
    },
  };
}
