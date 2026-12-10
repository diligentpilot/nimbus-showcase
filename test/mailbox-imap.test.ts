import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { syncMailbox, hasOwnerSentSince, type ImapClient, type ImapClientFactory } from '../src/channels/mailbox-imap.js';
import { scoped } from '../src/tenancy/scope.js';
import { saveSetting } from '../src/replies/store.js';
import { runReplies } from '../src/replies/run.js';
import { processInbound } from '../src/messaging/intake.js';
import { isSuppressed } from '../src/policy.js';
import type { LLM } from '../src/llm/types.js';

const eventsFor = (engine: Engine, leadId: string) =>
  engine.sdb.query<{ kind: string; payload: Record<string, unknown> }>(
    `SELECT kind, payload FROM events WHERE workspace_id=$WS AND lead_id=$1 ORDER BY id ASC`,
    [leadId],
  );

interface FakeMsg {
  uid: number;
  flags?: string[];
  internalDate?: Date;
  raw: string;
  bodyStructure?: Record<string, unknown>;
  parts?: Record<string, string>;
  throwParse?: boolean;
}

function makeFakeImap(opts: {
  uidValidity?: number;
  uidNext?: number;
  inbox?: FakeMsg[];
  sent?: FakeMsg[];
  sentFolderName?: string;
  authError?: Error;
  hangConnect?: boolean;
  onWriteAttempt?: (op: string) => void;
}): ImapClientFactory {
  return () => {
    let currentBox = 'INBOX';
    const inbox = opts.inbox ?? [];
    const sent = opts.sent ?? [];
    const client: ImapClient = {
      mailbox: false,
      async connect() {
        if (opts.hangConnect) return new Promise(() => {});
        if (opts.authError) throw opts.authError;
      },
      async logout() {},
      close() {},
      async list() {
        return [
          { path: 'INBOX', specialUse: '\\Inbox' },
          { path: opts.sentFolderName ?? '[Gmail]/Sent Mail', specialUse: '\\Sent' },
        ];
      },
      async getMailboxLock(path: string, lockOpts?: { readOnly?: boolean }) {
        if (!lockOpts?.readOnly) opts.onWriteAttempt?.(`non-readonly-lock:${path}`);
        currentBox = path;
        const list = path === 'INBOX' ? inbox : sent;
        const maxUid = list.reduce((m, x) => Math.max(m, x.uid), 0);
        client.mailbox = {
          uidValidity: BigInt(opts.uidValidity ?? 100),
          uidNext: opts.uidNext ?? maxUid + 1,
          exists: list.length,
        };
        return { release() {} };
      },
      async search() {
        const list = currentBox === 'INBOX' ? inbox : sent;
        return list.map((m) => m.uid);
      },
      async *fetch(range: string | number[]) {
        const list = currentBox === 'INBOX' ? inbox : sent;
        let selected = list;
        if (typeof range === 'string' && range.includes(':')) {
          const [a, b] = range.split(':');
          const min = Number(a);
          const max = b === '*' ? Infinity : Number(b);
          selected = list.filter((m) => m.uid >= min && m.uid <= max);
        } else if (Array.isArray(range)) {
          const set = new Set(range);
          selected = list.filter((m) => set.has(m.uid));
        }
        for (const m of selected) {
          if (m.throwParse) {
            yield {
              uid: m.uid,
              flags: new Set(m.flags ?? []),
              internalDate: m.internalDate ?? new Date('2026-12-05T10:00:00Z'),
              bodyStructure: m.bodyStructure,
              source: Buffer.from('not-valid\x00\x01', 'utf8'),
              headers: Buffer.from('not-valid\x00\x01', 'utf8'),
            };
          } else {
            const partMap = new Map<string, Buffer>();
            if (m.parts) {
              for (const [k, v] of Object.entries(m.parts)) {
                if (k === 'HEADER') continue;
                partMap.set(k.toLowerCase(), Buffer.from(v, 'utf8'));
                const node = ((m.bodyStructure as any)?.childNodes ?? []).find((n: any) => n.part === k);
                partMap.set(`${k}.mime`.toLowerCase(), Buffer.from(`Content-Type: ${node?.type ?? 'text/plain'}; charset=utf-8\r\n\r\n`, 'utf8'));
              }
            }
            yield {
              uid: m.uid,
              flags: new Set(m.flags ?? []),
              internalDate: m.internalDate ?? new Date('2026-12-05T10:00:00Z'),
              bodyStructure: m.bodyStructure,
              source: Buffer.from(m.raw, 'utf8'),
              ...(partMap.size ? { bodyParts: partMap, headers: Buffer.from(m.parts?.HEADER ?? `${m.raw.split(/\r?\n\r?\n/)[0]}\r\n\r\n`, 'utf8') } : {}),
            };
          }
        }
      },
    };
    return client;
  };
}

async function setupWs(db: any, wsId: string, email: string, opts: { uidValidity?: number; lastUid?: number } = {}) {
  await db.query(
    `INSERT INTO workspaces (id, name, slug, status) VALUES ($1, $1, $1, 'active') ON CONFLICT DO NOTHING`,
    [wsId],
  );
  await scoped(db, wsId).query(
    `INSERT INTO mailbox_connections (workspace_id, provider, email, from_name, smtp_host, smtp_port, imap_host, imap_port, uid_validity, last_uid, status)
     VALUES ($WS, 'google', $1, 'Owner', 'smtp.gmail.com', 465, 'imap.gmail.com', 993, $2, $3, 'connected')`,
    [email, opts.uidValidity ?? 100, opts.lastUid ?? 0],
  );
}

function makeEngine(db: any, wsId: string, replyModel?: LLM) {
  const email = new FakeAdapter('email');
  const notifications: string[] = [];
  const engine = new Engine({
    db,
    workspaceId: wsId,
    adapters: {
      email,
      whatsapp: new FakeAdapter('whatsapp'),
      voice: new FakeAdapter('voice'),
      instagram: new FakeAdapter('instagram'),
      facebook: new FakeAdapter('facebook'),
    },
    ...(replyModel ? { replyModel } : {}),
    notify: async (t) => { notifications.push(t); },
  });
  return { engine, email, notifications };
}

describe('mailbox IMAP sync & safety', () => {
  it('never imports or answers old mail on first connect or UIDVALIDITY change', async () => {
    const db = await openDb();
    try {
      await setupWs(db, 'ws_1', 'owner@biz.test', { uidValidity: 100, lastUid: 0 });
      const { engine } = makeEngine(db, 'ws_1');
      const oldMail: FakeMsg = {
        uid: 42,
        raw: 'From: old@lead.test\r\nTo: owner@biz.test\r\nSubject: Old\r\nMessage-ID: <old-42@lead.test>\r\n\r\nHello from last year',
      };
      // First connect: uid_validity was set, last_uid = 0 -> wait: if uid_validity is null on first connect, cursor jumps to tip.
      await scoped(db, 'ws_1').query(`UPDATE mailbox_connections SET uid_validity=NULL, last_uid=0 WHERE workspace_id=$WS`);
      await syncMailbox(engine, { password: 'pw', imapFactory: makeFakeImap({ uidValidity: 100, uidNext: 43, inbox: [oldMail] }) });
      expect(await engine.findLead({ email: 'old@lead.test' })).toBeNull();

      // UIDVALIDITY change: jumps to new tip without importing old mail
      await syncMailbox(engine, { password: 'pw', imapFactory: makeFakeImap({ uidValidity: 200, uidNext: 43, inbox: [oldMail] }) });
      expect(await engine.findLead({ email: 'old@lead.test' })).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('strips Gmail and Zoho quoted unsubscribe footers before stop check, classification or storage', async () => {
    const db = await openDb();
    try {
      await setupWs(db, 'ws_1', 'owner@biz.test', { uidValidity: 100, lastUid: 10 });
      const { engine } = makeEngine(db, 'ws_1');
      const lead = await engine.createLead({ name: 'Asha', email: 'asha@cust.test', consent: 'existing_contact', wakeAt: null });

      const gmailReply: FakeMsg = {
        uid: 11,
        raw: [
          'From: asha@cust.test',
          'To: owner@biz.test',
          'Subject: Re: Demo',
          'Message-ID: <g-11@cust.test>',
          '',
          'Yes, Tuesday 3pm works!',
          '',
          'On Mon, Dec 5, 2026 at 10:00 AM Owner <owner@biz.test> wrote:',
          '> Hi Asha',
          "> Don't want these emails? Unsubscribe: https://app.nimbus.test/unsubscribe?e=asha",
        ].join('\r\n'),
      };
      const zohoReply: FakeMsg = {
        uid: 12,
        raw: [
          'From: asha@cust.test',
          'To: owner@biz.test',
          'Subject: Re: Demo',
          'Message-ID: <z-12@cust.test>',
          'Content-Type: text/html; charset=utf-8',
          '',
          '<div>Sounds good, see you then.</div><div>---- On Mon, 05 Dec 2026 10:00:00 +0530 Owner wrote ----</div><blockquote>Unsubscribe: https://app.nimbus.test/unsubscribe</blockquote>',
        ].join('\r\n'),
      };

      await syncMailbox(engine, { password: 'pw', imapFactory: makeFakeImap({ uidValidity: 100, inbox: [gmailReply, zohoReply] }) });
      const updated = await engine.getLead(lead.id);
      expect(updated?.status).not.toBe('DNC');
      const events = await eventsFor(engine, lead.id);
      const msgs = events.filter((e) => e.kind === 'message_received').map((e) => String(e.payload.text));
      expect(msgs).toHaveLength(2);
      expect(msgs[0]).not.toContain('Unsubscribe');
      expect(msgs[1]).not.toContain('Unsubscribe');
    } finally {
      await db.close();
    }
  });

  it('handles permanent 5.x.x bounces (not 4.x.x delays), ignores own address & mailing lists, and does not suppress unknown sender on "I will stop by on Tuesday"', async () => {
    const db = await openDb();
    try {
      await setupWs(db, 'ws_1', 'owner@biz.test', { uidValidity: 100, lastUid: 10 });
      const { engine } = makeEngine(db, 'ws_1');
      const bouncedLead = await engine.createLead({ name: 'Gone', email: 'gone@dead.test', consent: 'existing_contact', wakeAt: null });
      const delayedLead = await engine.createLead({ name: 'Slow', email: 'slow@temp.test', consent: 'existing_contact', wakeAt: null });

      const permBounce: FakeMsg = {
        uid: 11,
        raw: [
          'From: mailer-daemon@googlemail.com',
          'To: owner@biz.test',
          'Subject: Delivery Status Notification (Failure)',
          'Message-ID: <dsn-11@google.test>',
          'Content-Type: multipart/report; report-type=delivery-status; boundary="b1"',
          '',
          '--b1',
          'Content-Type: text/plain',
          '',
          'Address not found: gone@dead.test',
          '--b1',
          'Content-Type: message/delivery-status',
          '',
          'Final-Recipient: rfc822; gone@dead.test',
          'Action: failed',
          'Status: 5.1.1',
          '--b1--',
        ].join('\r\n'),
      };

      const tempDelay: FakeMsg = {
        uid: 12,
        raw: [
          'From: mailer-daemon@googlemail.com',
          'To: owner@biz.test',
          'Subject: Delivery Status Notification (Delay)',
          'Message-ID: <dsn-12@google.test>',
          'Content-Type: multipart/report; report-type=delivery-status; boundary="b2"',
          '',
          '--b2',
          'Content-Type: message/delivery-status',
          '',
          'Final-Recipient: rfc822; slow@temp.test',
          'Action: delayed',
          'Status: 4.4.1',
          '--b2--',
        ].join('\r\n'),
      };

      const ownMail: FakeMsg = {
        uid: 13,
        raw: 'From: owner@biz.test\r\nTo: someone@x.test\r\nSubject: Self\r\nMessage-ID: <own-13@biz.test>\r\n\r\nNote to self',
      };

      const mailingList: FakeMsg = {
        uid: 14,
        raw: [
          'From: news@digest.test',
          'To: owner@biz.test',
          'Subject: Weekly digest',
          'List-Id: <weekly.digest.test>',
          'List-Unsubscribe: <mailto:unsub@digest.test>',
          'Message-ID: <list-14@digest.test>',
          '',
          'Click unsubscribe or reply stop anytime.',
        ].join('\r\n'),
      };

      const casualStop: FakeMsg = {
        uid: 15,
        raw: 'From: visitor@walkin.test\r\nTo: owner@biz.test\r\nSubject: Visit\r\nMessage-ID: <vis-15@walkin.test>\r\n\r\nI will stop by on Tuesday',
      };

      const realStop: FakeMsg = {
        uid: 16,
        raw: 'From: optout@stranger.test\r\nTo: owner@biz.test\r\nSubject: Re: Hello\r\nMessage-ID: <stop-16@stranger.test>\r\n\r\nPlease stop emailing me.',
      };

      await syncMailbox(engine, {
        password: 'pw',
        imapFactory: makeFakeImap({ uidValidity: 100, inbox: [permBounce, tempDelay, ownMail, mailingList, casualStop, realStop] }),
      });

      expect(await isSuppressed(engine.sdb, { email: 'gone@dead.test', phone: null } as any)).toBe(true);
      expect(await isSuppressed(engine.sdb, { email: 'slow@temp.test', phone: null } as any)).toBe(false);
      expect(await engine.findLead({ email: 'news@digest.test' })).toBeNull();
      expect(await isSuppressed(engine.sdb, { email: 'news@digest.test', phone: null } as any)).toBe(false);

      expect(await isSuppressed(engine.sdb, { email: 'visitor@walkin.test', phone: null } as any)).toBe(false);
      const visitor = await engine.findLead({ email: 'visitor@walkin.test' });
      expect(visitor).not.toBeNull();
      expect(visitor?.attrs?.source).toBe('wrote_in');

      expect(await isSuppressed(engine.sdb, { email: 'optout@stranger.test', phone: null } as any)).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('saves real person without responder in Inbox with no Needs you handoff and no notification', async () => {
    const db = await openDb();
    try {
      await setupWs(db, 'ws_1', 'owner@biz.test', { uidValidity: 100, lastUid: 10 });
      const { engine, notifications } = makeEngine(db, 'ws_1');
      const msg: FakeMsg = {
        uid: 11,
        raw: 'From: Priya <priya@buyer.test>\r\nTo: owner@biz.test\r\nSubject: Pricing?\r\nMessage-ID: <p-11@buyer.test>\r\n\r\nCan you share pricing?',
      };
      await syncMailbox(engine, { password: 'pw', imapFactory: makeFakeImap({ uidValidity: 100, inbox: [msg] }) });
      const lead = await engine.findLead({ email: 'priya@buyer.test' });
      expect(lead).not.toBeNull();
      expect(lead?.attrs?.source).toBe('wrote_in');
      expect(await engine.hasOpenHandoff(lead!.id)).toBe(false);
      expect(notifications).toEqual([]);
      const evs = await eventsFor(engine, lead!.id);
      expect(evs.some((e) => e.kind === 'message_received')).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('fetches text parts only (large attachments never dropped) and skips unparseable mail after 3 retries', async () => {
    const db = await openDb();
    try {
      await setupWs(db, 'ws_1', 'owner@biz.test', { uidValidity: 100, lastUid: 10 });
      const { engine } = makeEngine(db, 'ws_1');
      const bigAttachmentMsg: FakeMsg = {
        uid: 11,
        bodyStructure: {
          type: 'multipart/mixed',
          childNodes: [
            { part: '1', type: 'text/plain', size: 40 },
            { part: '2', type: 'application/pdf', size: 25_000_000, disposition: 'attachment' },
          ],
        },
        parts: {
          HEADER: 'From: big@cust.test\r\nTo: owner@biz.test\r\nSubject: Invoice\r\nMessage-ID: <big-11@cust.test>\r\n\r\n',
          '1': 'Attached is our PO.',
        },
        raw: '',
      };
      const badMsg: FakeMsg = { uid: 12, raw: '', throwParse: true };
      const afterBad: FakeMsg = {
        uid: 13,
        raw: 'From: after@cust.test\r\nTo: owner@biz.test\r\nSubject: Next\r\nMessage-ID: <after-13@cust.test>\r\n\r\nDid you get this?',
      };

      const factory = makeFakeImap({ uidValidity: 100, inbox: [bigAttachmentMsg, badMsg, afterBad] });
      await syncMailbox(engine, { password: 'pw', imapFactory: factory });
      expect(await engine.findLead({ email: 'big@cust.test' })).not.toBeNull();
      // uid 12 failed attempt 1 -> uid 13 not yet reached until uid 12 retried 3 times and skipped
      await syncMailbox(engine, { password: 'pw', imapFactory: factory });
      await syncMailbox(engine, { password: 'pw', imapFactory: factory });
      // 3rd attempt skips uid 12 and advances to uid 13
      expect(await engine.findLead({ email: 'after@cust.test' })).not.toBeNull();
    } finally {
      await db.close();
    }
  });

  it('re-checks owner already answered in Sent (by special-use flag) immediately before sending a queued reply', async () => {
    const db = await openDb();
    try {
      await setupWs(db, 'ws_1', 'owner@biz.test', { uidValidity: 100, lastUid: 10 });
      const llm: LLM = {
        async generate() {
          return { text: JSON.stringify({ action: 'reply', body: 'AI reply', subject: 'Re: Hi' }), toolCalls: [] };
        },
      };
      const { engine, email } = makeEngine(db, 'ws_1', llm);
      await saveSetting(engine.sdb, {
        agentId: null,
        enabled: true,
        audience: 'everyone',
        newPeoplePerDay: 50,
        autonomy: 'acts_alone',
        instructions: 'Be helpful',
        channels: ['email'],
        bookingLink: null,
      }, engine.now());

      const inboundMsg: FakeMsg = {
        uid: 11,
        internalDate: new Date('2026-12-05T10:00:00Z'),
        raw: 'From: ria@buyer.test\r\nTo: owner@biz.test\r\nSubject: Hi\r\nMessage-ID: <ria-11@buyer.test>\r\n\r\nAre you open today?',
      };
      await syncMailbox(engine, { password: 'pw', imapFactory: makeFakeImap({ uidValidity: 100, inbox: [inboundMsg] }) });

      // Meanwhile, owner replies directly from Gmail!
      const ownerSent: FakeMsg = {
        uid: 50,
        internalDate: new Date('2026-12-05T10:01:00Z'),
        raw: 'From: owner@biz.test\r\nTo: ria@buyer.test\r\nSubject: Re: Hi\r\nMessage-ID: <sent-50@biz.test>\r\nDate: Sat, 05 Dec 2026 10:01:00 +0000\r\n\r\nYes we are open!',
      };
      const sentFactory = makeFakeImap({ uidValidity: 100, sentFolderName: '[Gmail]/Sent Mail', sent: [ownerSent] });

      await runReplies(engine, {
        ownerAnsweredEmail: async (addr, since) => hasOwnerSentSince(engine, { password: 'pw', imapFactory: sentFactory }, addr, since),
      });
      expect(email.sent).toHaveLength(0);
    } finally {
      await db.close();
    }
  });

  it('dedupes on Message-ID across restarts, pauses after 3 auth failures, never writes IMAP, and isolates workspaces', async () => {
    const db = await openDb();
    try {
      await setupWs(db, 'ws_1', 'owner1@biz.test', { uidValidity: 100, lastUid: 10 });
      await setupWs(db, 'ws_2', 'owner2@other.test', { uidValidity: 100, lastUid: 10 });
      const writes: string[] = [];
      const { engine: e1 } = makeEngine(db, 'ws_1');
      const { engine: e2 } = makeEngine(db, 'ws_2');

      const m1: FakeMsg = {
        uid: 11,
        raw: 'From: dup@lead.test\r\nTo: owner1@biz.test\r\nSubject: Hi\r\nMessage-ID: <dup-11@lead.test>\r\n\r\nHello',
      };
      const f1 = makeFakeImap({ uidValidity: 100, inbox: [m1], onWriteAttempt: (op) => writes.push(op) });
      await syncMailbox(e1, { password: 'pw1', imapFactory: f1 });
      // Reset last_uid to simulate restart before cursor flush; Message-ID dedupe still prevents duplicate
      await scoped(db, 'ws_1').query(`UPDATE mailbox_connections SET last_uid=10 WHERE workspace_id=$WS`);
      await syncMailbox(e1, { password: 'pw1', imapFactory: f1 });
      await processInbound(e1);
      const lead1 = await e1.findLead({ email: 'dup@lead.test' });
      expect((await eventsFor(e1, lead1!.id)).filter((e) => e.kind === 'message_received')).toHaveLength(1);
      expect(writes).toEqual([]);
      // Workspace 2 never saw workspace 1's lead
      expect(await e2.findLead({ email: 'dup@lead.test' })).toBeNull();

      // 3 auth failures pause ws_1 without affecting ws_2
      const authFail = makeFakeImap({ authError: Object.assign(new Error('535 Authentication failed pw1'), { code: 'EAUTH' }) });
      await syncMailbox(e1, { password: 'pw1', imapFactory: authFail });
      await syncMailbox(e1, { password: 'pw1', imapFactory: authFail });
      await syncMailbox(e1, { password: 'pw1', imapFactory: authFail });
      const row1 = (await scoped(db, 'ws_1').query<any>(`SELECT status, consecutive_auth_failures, last_error FROM mailbox_connections WHERE workspace_id=$WS`))[0];
      expect(row1.status).toBe('paused');
      expect(row1.consecutive_auth_failures).toBe(3);
      expect(String(row1.last_error)).not.toContain('pw1');

      const row2 = (await scoped(db, 'ws_2').query<any>(`SELECT status FROM mailbox_connections WHERE workspace_id=$WS`))[0];
      expect(row2.status).toBe('connected');

      // Slow/hanging ws_1 mailbox times out cleanly and does not block ws_2
      await scoped(db, 'ws_1').query(`UPDATE mailbox_connections SET status='connected' WHERE workspace_id=$WS`);
      await syncMailbox(e1, { password: 'pw1', imapFactory: makeFakeImap({ hangConnect: true }), opTimeoutMs: 40 });
      const m2: FakeMsg = {
        uid: 11,
        raw: 'From: fresh@ws2.test\r\nTo: owner2@other.test\r\nSubject: Hi\r\nMessage-ID: <w2-11@ws2.test>\r\n\r\nHello ws2',
      };
      await syncMailbox(e2, { password: 'pw2', imapFactory: makeFakeImap({ uidValidity: 100, inbox: [m2] }) });
      expect(await e2.findLead({ email: 'fresh@ws2.test' })).not.toBeNull();
    } finally {
      await db.close();
    }
  });
});
