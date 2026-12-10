import { ImapFlow, type FetchMessageObject, type ListResponse } from 'imapflow';
import { simpleParser } from 'mailparser';
import type { Db } from '../db.js';
import type { Engine } from '../engine.js';
import { acceptInbound, processInbound, type InboundMessage } from '../messaging/intake.js';
import { isMachineSender } from '../replies/strangers.js';
import { scoped } from '../tenancy/scope.js';
import { addressOf, htmlToText, stripQuotedReply } from './email.js';
import { classifyMailboxError, redactMailboxSecret, type MailboxProvider } from './mailbox-providers.js';

export interface ImapClient {
  mailbox?: { uidValidity?: bigint | number; uidNext?: number; exists?: number } | false;
  connect(): Promise<void>;
  logout(): Promise<void>;
  close(): void;
  list(): Promise<ListResponse[]>;
  getMailboxLock(path: string, options?: { readOnly?: boolean }): Promise<{ release(): void }>;
  search(query: Record<string, unknown>, options?: { uid?: boolean }): Promise<number[]>;
  fetch(range: string | number[], query: Record<string, unknown>, options?: { uid?: boolean }): AsyncIterable<FetchMessageObject>;
}

export type ImapClientFactory = (opts: Record<string, unknown>) => ImapClient;

export interface SyncMailboxOpts {
  password: string;
  imapFactory?: ImapClientFactory;
  opTimeoutMs?: number;
  maxPerPass?: number;
}

interface MailboxRow {
  workspace_id: string;
  provider: MailboxProvider;
  email: string;
  from_name: string;
  imap_host: string;
  imap_port: number;
  uid_validity: string | number | null;
  last_uid: string | number;
  status: 'connected' | 'paused' | 'error';
  consecutive_auth_failures: number;
  failed_uid_attempts: Record<string, number> | null;
}

const DEFAULT_OP_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_PER_PASS = 25;
const MAX_PARSE_ATTEMPTS = 3;

const syncQueues = new WeakMap<Db, Map<string, Promise<unknown>>>();

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${ms}ms`), { code: 'ETIMEDOUT' })), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function buildImapClientOptions(o: { host: string; port: number; email: string; password: string }): Record<string, unknown> {
  return {
    host: o.host,
    port: o.port,
    secure: true,
    auth: { user: o.email, pass: o.password },
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    logger: false,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 12_000,
  };
}

interface TextPart { part: string; type: string }

/** Collect only text/plain, text/html, and delivery-status parts from IMAP BODYSTRUCTURE so attachments are never downloaded. */
function collectTextParts(node: any, out: TextPart[] = []): TextPart[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node.childNodes) && node.childNodes.length) {
    for (const c of node.childNodes) collectTextParts(c, out);
    return out;
  }
  const type = String(node.type ?? '').toLowerCase();
  const disp = String(node.disposition ?? '').toLowerCase();
  if (disp === 'attachment') return out;
  if (type === 'text/plain' || type === 'text/html' || type === 'message/delivery-status' || type === 'text/rfc822-headers') {
    if (typeof node.part === 'string' && node.part) out.push({ part: node.part, type });
  }
  return out;
}

/**
 * Fetch the message header and just the text parts, and decode them. A server sends each part still encoded (base64,
 * quoted-printable, any charset), described by the part's own MIME header, so each is parsed together with that header.
 * The mail library returns the header as `headers` and names parts in lower case.
 */
async function fetchTextParts(client: ImapClient, uid: number, parts: TextPart[]): Promise<{ header: Buffer; plain: string; html: string; report: string }> {
  let header: Buffer | undefined;
  let bodies: Map<string, Buffer> | undefined;
  for await (const full of client.fetch([uid], { headers: true, bodyParts: parts.flatMap((p) => [`${p.part}.MIME`, p.part]) }, { uid: true })) {
    header = full.headers;
    bodies = full.bodyParts;
  }
  if (!header?.length) throw new Error('unparseable_message');
  const plain: string[] = [], html: string[] = [], report: string[] = [];
  for (const p of parts) {
    const mime = bodies?.get(`${p.part}.mime`);
    const body = bodies?.get(p.part);
    if (!body) continue;
    if (p.type !== 'text/plain' && p.type !== 'text/html') { report.push(body.toString('utf8')); continue; }
    if (!mime) throw new Error('unparseable_message');
    const decoded = await simpleParser(Buffer.concat([mime, body]));
    if (p.type === 'text/plain') plain.push(decoded.text ?? '');
    else if (typeof decoded.html === 'string') html.push(decoded.html);
  }
  return { header, plain: plain.join('\n'), html: html.join('\n'), report: report.join('\n') };
}

function headersMapToRecord(headers: Map<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of headers.entries()) {
    const key = k.toLowerCase();
    if (key === 'list' && v && typeof v === 'object') {
      // mailparser groups List-* headers under `list`: { id: ..., unsubscribe: ... }
      for (const [sub, val] of Object.entries(v as Record<string, unknown>)) {
        if (val != null) out[`list-${sub.toLowerCase()}`] = typeof val === 'string' ? val : JSON.stringify(val);
      }
      continue;
    }
    if (typeof v === 'string') out[key] = v;
    else if (Array.isArray(v)) out[key] = v.map(String).join(', ');
    else if (v && typeof v === 'object' && 'text' in v && typeof (v as any).text === 'string') out[key] = (v as any).text;
    else if (v != null) out[key] = String(v);
  }
  return out;
}

/** Extract permanent 5.x.x bounce recipients from DSN / mailer-daemon messages. Returns [] for 4.x.x delays. */
function extractPermanentBounceRecipients(rawText: string, headers: Record<string, string>, fromEmail: string): string[] {
  const ct = (headers['content-type'] ?? '').toLowerCase();
  const local = fromEmail.split('@')[0] ?? '';
  const looksBounceSender = local === 'mailer-daemon' || local === 'postmaster' || ct.includes('delivery-status') || ct.includes('multipart/report');
  if (!looksBounceSender) return [];

  // Temporary delays (4.x.x or Action: delayed) must never suppress.
  const has4xx = /\bStatus:\s*4\.\d+\.\d+/i.test(rawText) || /\bAction:\s*delayed\b/i.test(rawText);
  const has5xx = /\bStatus:\s*5\.\d+\.\d+/i.test(rawText) || /\b55\d\s+5\.\d+\.\d+/.test(rawText) || /\bAction:\s*failed\b/i.test(rawText);
  if (!has5xx && has4xx) return [];
  if (!has5xx) return [];

  const recipients = new Set<string>();
  const finalRe = /^Final-Recipient:\s*(?:rfc822\s*;\s*)?([^\s<>]+@[^\s<>]+)/gim;
  let m: RegExpExecArray | null;
  while ((m = finalRe.exec(rawText)) !== null) {
    const addr = addressOf(m[1]);
    if (addr) recipients.add(addr);
  }
  if (!recipients.size) {
    const origRe = /^Original-Recipient:\s*(?:rfc822\s*;\s*)?([^\s<>]+@[^\s<>]+)/gim;
    while ((m = origRe.exec(rawText)) !== null) {
      const addr = addressOf(m[1]);
      if (addr) recipients.add(addr);
    }
  }
  return [...recipients];
}

/** Find the Sent folder by IMAP special-use flag `\Sent` (read-only). */
async function findSentFolder(client: ImapClient, opTimeoutMs: number): Promise<string | null> {
  const boxes = await withTimeout(client.list(), opTimeoutMs, 'IMAP list');
  const byFlag = boxes.find((b) => b.specialUse === '\\Sent' || b.flags?.has('\\Sent'));
  if (byFlag) return byFlag.path;
  const byName = boxes.find((b) => /^(sent|sent mail|sent items|\[gmail\]\/sent mail)$/i.test(b.path));
  return byName?.path ?? null;
}

/** Check (read-only) whether the owner already sent a message to `recipientEmail` after `since`. */
export async function hasOwnerSentSince(
  engine: Engine,
  opts: { password: string; imapFactory?: ImapClientFactory; opTimeoutMs?: number },
  recipientEmail: string,
  since: Date,
): Promise<boolean> {
  const row = (await engine.sdb.query<MailboxRow>(`SELECT * FROM mailbox_connections WHERE workspace_id=$WS`))[0];
  if (!row || row.status === 'paused' || !opts.password) return false;
  const opTimeoutMs = opts.opTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
  const factory: ImapClientFactory = opts.imapFactory ?? ((o) => new ImapFlow(o));
  const client = factory(buildImapClientOptions({ host: row.imap_host, port: row.imap_port, email: row.email, password: opts.password }));
  const target = recipientEmail.trim().toLowerCase();

  try {
    await withTimeout(client.connect(), opTimeoutMs, 'IMAP connect');
    const sentPath = await findSentFolder(client, opTimeoutMs);
    if (!sentPath) return false;
    const lock = await withTimeout(client.getMailboxLock(sentPath, { readOnly: true }), opTimeoutMs, 'IMAP lock Sent');
    try {
      const uids = await withTimeout(client.search({ to: target, since }, { uid: true }), opTimeoutMs, 'IMAP search Sent');
      if (!uids.length) return false;
      const recentUids = uids.slice(-20);
      for await (const msg of client.fetch(recentUids, { envelope: true, internalDate: true, source: true }, { uid: true })) {
        const msgDate = msg.internalDate ? new Date(msg.internalDate) : null;
        if (msgDate && msgDate.getTime() >= since.getTime()) {
          if (msg.source?.length) {
            const parsed = await simpleParser(msg.source).catch(() => null);
            const toList = parsed?.to ? (Array.isArray(parsed.to) ? parsed.to : [parsed.to]) : [];
            const addrs = toList.flatMap((t) => t.value.map((v) => v.address?.toLowerCase()).filter(Boolean));
            if (!addrs.length || addrs.includes(target)) return true;
          } else {
            return true;
          }
        }
      }
      return false;
    } finally {
      lock.release();
    }
  } catch {
    return false;
  } finally {
    try { await withTimeout(client.logout(), 3000, 'IMAP logout'); } catch { try { client.close(); } catch { /* ignore */ } }
  }
}

export function syncMailbox(engine: Engine, opts: SyncMailboxOpts): Promise<{ imported: number; skipped: number; paused?: boolean }> {
  const q = syncQueues.get(engine.db) ?? new Map<string, Promise<unknown>>();
  syncQueues.set(engine.db, q);
  const run = () => runSyncPass(engine, opts);
  const next = (q.get(engine.workspaceId) ?? Promise.resolve()).then(run, run);
  q.set(engine.workspaceId, next.catch(() => undefined));
  return next;
}

async function runSyncPass(engine: Engine, opts: SyncMailboxOpts): Promise<{ imported: number; skipped: number; paused?: boolean }> {
  const sdb = scoped(engine.db, engine.workspaceId);
  const row = (await sdb.query<MailboxRow>(`SELECT * FROM mailbox_connections WHERE workspace_id=$WS`))[0];
  if (!row || row.status === 'paused') return { imported: 0, skipped: 0 };

  const opTimeoutMs = opts.opTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
  const maxPerPass = opts.maxPerPass ?? DEFAULT_MAX_PER_PASS;
  const factory: ImapClientFactory = opts.imapFactory ?? ((o) => new ImapFlow(o));
  const client = factory(buildImapClientOptions({ host: row.imap_host, port: row.imap_port, email: row.email, password: opts.password }));

  let imported = 0;
  let skipped = 0;

  try {
    await withTimeout(client.connect(), opTimeoutMs, 'IMAP connect');
    let sentPath: string | null = null;
    try {
      sentPath = await findSentFolder(client, opTimeoutMs);
    } catch {
      sentPath = null;
    }

    const lock = await withTimeout(client.getMailboxLock('INBOX', { readOnly: true }), opTimeoutMs, 'IMAP lock INBOX');
    let newLastUid = Number(row.last_uid || 0);
    let failedAttempts: Record<string, number> = { ...(row.failed_uid_attempts ?? {}) };
    const pendingIntake: { candidate: InboundMessage; msgDate: Date; flaggedAnswered: boolean; references: string }[] = [];

    try {
      const mb = client.mailbox && typeof client.mailbox === 'object' ? client.mailbox : {};
      const uidValidity = mb.uidValidity != null ? Number(mb.uidValidity) : null;
      const uidNext = mb.uidNext != null ? Number(mb.uidNext) : 1;

      // First connect or UIDVALIDITY changed: jump to current tip and never import old mail.
      if (uidValidity !== null && (row.uid_validity === null || Number(row.uid_validity) !== uidValidity)) {
        const tip = Math.max(0, uidNext - 1);
        await sdb.query(
          `UPDATE mailbox_connections SET uid_validity=$1, last_uid=$2, consecutive_auth_failures=0, failed_uid_attempts='{}'::jsonb, last_checked_at=now(), last_error=NULL, updated_at=now() WHERE workspace_id=$WS`,
          [uidValidity, tip],
        );
        return { imported: 0, skipped: 0 };
      }

      const startUid = Number(row.last_uid || 0) + 1;
      if (uidNext > 0 && startUid >= uidNext) {
        await sdb.query(
          `UPDATE mailbox_connections SET consecutive_auth_failures=0, last_checked_at=now(), last_error=NULL, updated_at=now() WHERE workspace_id=$WS`,
        );
        return { imported: 0, skipped: 0 };
      }

      // First fetch structure/flags/envelope only so attachments are never downloaded.
      const candidates: FetchMessageObject[] = [];
      for await (const meta of client.fetch(`${startUid}:*`, { uid: true, flags: true, internalDate: true, bodyStructure: true }, { uid: true })) {
        if (meta.uid < startUid) continue;
        candidates.push(meta);
        if (candidates.length >= maxPerPass) break;
      }
      candidates.sort((a, b) => a.uid - b.uid);

      for (const meta of candidates) {
        const uid = meta.uid;
        try {
          const textParts = collectTextParts(meta.bodyStructure);
          let rawBuf: Buffer | null = null;
          let fetched: Awaited<ReturnType<typeof fetchTextParts>> | null = null;

          if (textParts.length) {
            fetched = await fetchTextParts(client, uid, textParts);
            rawBuf = fetched.header;
          } else {
            for await (const full of client.fetch([uid], { source: true }, { uid: true })) {
              if (full.source) rawBuf = full.source;
            }
          }

          if (!rawBuf || rawBuf.includes('\u0000')) throw new Error('unparseable_message');
          const parsed = await simpleParser(rawBuf);
          // With fetched parts `parsed` holds only the header; the words come from the decoded parts.
          const plainText = fetched ? fetched.plain : parsed.text ?? '';
          const htmlBody = fetched ? fetched.html : typeof parsed.html === 'string' ? parsed.html : '';
          const headers = headersMapToRecord(parsed.headers);
          const fromVal = parsed.from?.value?.[0];
          const fromAddr = addressOf(fromVal?.address ?? headers.from ?? '');
          if (!fromAddr) throw new Error('missing_sender');

          const rawTextForBounce = [plainText, htmlToText(htmlBody), fetched?.report ?? '', rawBuf.toString('utf8')].join('\n');

          // 1. Check permanent 5.x.x bounces BEFORE isMachineSender.
          const bounceRecipients = extractPermanentBounceRecipients(rawTextForBounce, headers, fromAddr)
            .filter((a) => a !== row.email.trim().toLowerCase());
          if (bounceRecipients.length) {
            for (const addr of bounceRecipients) {
              const lead = await engine.findLead({ email: addr });
              if (lead) {
                await engine.suppress(addr, 'email', 'email bounced');
                await engine.log(lead.id, 'note', 'email', 'system', {
                  text: 'Email bounced; address suppressed.',
                  provider: row.provider,
                  ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
                });
              }
            }
            delete failedAttempts[String(uid)];
            newLastUid = uid;
            skipped++;
            continue;
          }

          // 2. Ignore mail from the mailbox's own address.
          if (fromAddr === row.email.trim().toLowerCase()) {
            delete failedAttempts[String(uid)];
            newLastUid = uid;
            skipped++;
            continue;
          }

          // Strip quoted reply (including HTML-only mail) BEFORE any stop check, classification or storage.
          const bodySource = plainText.trim() ? plainText : htmlToText(htmlBody);
          const cleanText = stripQuotedReply(bodySource).trim();
          const subject = typeof parsed.subject === 'string' && parsed.subject.trim() ? parsed.subject.trim() : undefined;

          // 3. Automated mail & mailing lists never create a contact, never answer, and never trigger a stop.
          const candidate: InboundMessage = {
            channel: 'email',
            email: fromAddr,
            ...(fromVal?.name ? { name: fromVal.name } : {}),
            text: cleanText,
            ...(parsed.messageId ? { providerMessageId: parsed.messageId } : {}),
            ...(subject ? { subject } : {}),
            headers,
          };
          if (isMachineSender(candidate)) {
            delete failedAttempts[String(uid)];
            newLastUid = uid;
            skipped++;
            continue;
          }

          if (!cleanText) {
            delete failedAttempts[String(uid)];
            newLastUid = uid;
            skipped++;
            continue;
          }

          const msgDate = parsed.date ?? (meta.internalDate ? new Date(meta.internalDate) : engine.now());
          const flaggedAnswered = !!meta.flags?.has('\\Answered');
          const refsList = Array.isArray(parsed.references)
            ? parsed.references.join(' ')
            : typeof parsed.references === 'string'
              ? parsed.references
              : '';
          const references = [refsList, parsed.messageId ?? ''].filter(Boolean).join(' ').trim();

          pendingIntake.push({ candidate, msgDate, flaggedAnswered, references });
          delete failedAttempts[String(uid)];
          newLastUid = uid;
        } catch {
          const k = String(uid);
          const tries = Number(failedAttempts[k] ?? 0) + 1;
          if (tries >= MAX_PARSE_ATTEMPTS) {
            delete failedAttempts[k];
            newLastUid = uid;
            skipped++;
          } else {
            failedAttempts[k] = tries;
            // Stop advancing past this UID so it is retried next pass (up to 3 attempts), then skipped.
            break;
          }
        }
      }
    } finally {
      lock.release();
    }

    // Check Sent folder outside the INBOX lock so we never switch active mailboxes mid-fetch.
    const sentCache = new Map<string, boolean>();
    const checkSent = async (addr: string, msgDate: Date): Promise<boolean> => {
      if (!sentPath) return false;
      const key = `${addr}:${msgDate.getTime()}`;
      if (sentCache.has(key)) return sentCache.get(key)!;
      const sentLock = await withTimeout(client.getMailboxLock(sentPath, { readOnly: true }), opTimeoutMs, 'IMAP lock Sent').catch(() => null);
      if (!sentLock) return false;
      let answered = false;
      try {
        const uids = await withTimeout(client.search({ to: addr, since: msgDate }, { uid: true }), opTimeoutMs, 'IMAP search Sent');
        for await (const sm of client.fetch(uids.slice(-10), { internalDate: true, source: true }, { uid: true })) {
          const d = sm.internalDate ? new Date(sm.internalDate) : null;
          if (d && d.getTime() >= msgDate.getTime()) {
            if (sm.source?.length) {
              const parsed = await simpleParser(sm.source).catch(() => null);
              const toList = parsed?.to ? (Array.isArray(parsed.to) ? parsed.to : [parsed.to]) : [];
              const addrs = toList.flatMap((t) => t.value.map((v) => v.address?.toLowerCase()).filter(Boolean));
              if (!addrs.length || addrs.includes(addr)) { answered = true; break; }
            } else {
              answered = true;
              break;
            }
          }
        }
      } catch {
        answered = false;
      } finally {
        sentLock.release();
      }
      sentCache.set(key, answered);
      return answered;
    };

    for (const item of pendingIntake) {
      const ownerAnswered = item.flaggedAnswered || (await checkSent(item.candidate.email!, item.msgDate));
      const acc = await acceptInbound(engine, {
        ...item.candidate,
        meta: {
          fromMailbox: true,
          ...(item.references ? { references: item.references } : {}),
          ...(ownerAnswered ? { ownerAnswered: true } : {}),
        },
      });
      if (acc.status === 'accepted') imported++;
      else skipped++;
    }

    await sdb.query(
      `UPDATE mailbox_connections
       SET last_uid=$1, consecutive_auth_failures=0, failed_uid_attempts=$2::jsonb, last_checked_at=now(), last_error=NULL, updated_at=now()
       WHERE workspace_id=$WS`,
      [newLastUid, JSON.stringify(failedAttempts)],
    );

    if (imported > 0) await processInbound(engine);
    return { imported, skipped };
  } catch (err) {
    const classified = classifyMailboxError(row.provider, 'imap', err, opts.password);
    const isAuth = classified.code === 'bad_credentials' || classified.code === 'app_password_required' || classified.code === 'admin_blocked';
    const failures = isAuth ? Number(row.consecutive_auth_failures || 0) + 1 : Number(row.consecutive_auth_failures || 0);
    const paused = isAuth && failures >= 3;
    const errMsg = paused
      ? 'Sign-in failed 3 times in a row. Reconnect your mailbox with a fresh app password.'
      : redactMailboxSecret(classified.message, opts.password);

    await sdb.query(
      `UPDATE mailbox_connections
       SET status=$1, consecutive_auth_failures=$2, last_checked_at=now(), last_error=$3, updated_at=now()
       WHERE workspace_id=$WS`,
      [paused ? 'paused' : row.status, failures, errMsg],
    );
    return { imported, skipped, ...(paused ? { paused: true } : {}) };
  } finally {
    try { await withTimeout(client.logout(), 3000, 'IMAP logout'); } catch { try { client.close(); } catch { /* ignore */ } }
  }
}
