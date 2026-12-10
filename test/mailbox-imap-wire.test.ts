// The inbox reader against the real mail library, talking to a tiny local IMAP server. The other mailbox tests replace the
// library with a fake, so they cannot catch a wrong guess about what it returns (still encoded parts, renamed keys).
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ImapFlow } from 'imapflow';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { syncMailbox, type ImapClientFactory } from '../src/channels/mailbox-imap.js';
import { isSuppressed } from '../src/policy.js';
import { scoped } from '../src/tenancy/scope.js';
import type { Lead } from '../src/types.js';

const PORT = 18437;

interface Part { type: 'plain' | 'html'; encoding: 'base64' | 'quoted-printable' | '7bit'; body: string }

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const headers = (contentType: string) =>
  `From: Asha <asha@example.test>\r\nTo: me@example.test\r\nSubject: Re: hello\r\nMessage-ID: <m1@example.test>\r\nMIME-Version: 1.0\r\nContent-Type: ${contentType}\r\n\r\n`;
const mime = (p: Part) => `Content-Type: text/${p.type}; charset="UTF-8"\r\nContent-Transfer-Encoding: ${p.encoding}\r\n\r\n`;

/** One message, served as a real server would: parts are still transfer-encoded, each with its own MIME header. */
function message(parts: Part[], withAttachment = false) {
  const leaf = (p: Part) => `("text" "${p.type}" ("charset" "UTF-8") NIL NIL "${p.encoding}" ${Buffer.byteLength(p.body)} 1)`;
  const attachment = '("application" "pdf" ("name" "a.pdf") NIL NIL "base64" 9000000 NIL ("attachment" ("filename" "a.pdf")) NIL)';
  const boundary = 'b1';
  const top = headers(`multipart/${withAttachment ? 'mixed' : 'alternative'}; boundary="${boundary}"`);
  const sections: Record<string, string> = { HEADER: top };
  parts.forEach((p, i) => { sections[`${i + 1}.MIME`] = mime(p); sections[String(i + 1)] = p.body; });
  sections[''] = top + parts.map((p) => `--${boundary}\r\n${mime(p)}${p.body}\r\n`).join('') + `--${boundary}--\r\n`;
  const structure = `(${parts.map(leaf).join('')}${withAttachment ? attachment : ''} "${withAttachment ? 'mixed' : 'alternative'}" ("boundary" "${boundary}") NIL NIL)`;
  return { sections, structure };
}

type Served = ReturnType<typeof message>;

function imapServer(msg: Served, o: { dropOnFetch?: boolean } = {}) {
  const requested: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((sock) => {
    sockets.add(sock);
    sock.on('error', () => undefined);
    sock.write('* OK [CAPABILITY IMAP4rev1] ready\r\n');
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let at: number;
      while ((at = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 2);
        const [tag, ...rest] = line.split(' ');
        const cmd = rest.join(' ').toUpperCase();
        const ok = (extra = '') => sock.write(`${tag} OK ${extra}done\r\n`);
        if (cmd.startsWith('CAPABILITY')) { sock.write('* CAPABILITY IMAP4rev1\r\n'); ok(); }
        else if (cmd.startsWith('LIST') || cmd.startsWith('LSUB')) { sock.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n'); ok(); }
        else if (cmd.startsWith('EXAMINE') || cmd.startsWith('SELECT')) {
          sock.write('* FLAGS (\\Seen \\Answered)\r\n* 1 EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 100] ok\r\n* OK [UIDNEXT 2] ok\r\n');
          ok(cmd.startsWith('EXAMINE') ? '[READ-ONLY] ' : '[READ-WRITE] ');
        } else if (cmd.startsWith('UID FETCH')) {
          if (o.dropOnFetch) { sock.destroy(); return; }
          if (cmd.includes('BODYSTRUCTURE')) {
            sock.write(`* 1 FETCH (UID 1 FLAGS () INTERNALDATE "05-Dec-2026 10:00:00 +0000" BODYSTRUCTURE ${msg.structure})\r\n`);
          } else {
            const wanted = [...cmd.matchAll(/BODY(?:\.PEEK)?\[([^\]]*)\]/g)].map((m) => m[1]!);
            requested.push(...wanted);
            sock.write('* 1 FETCH (UID 1');
            for (const s of wanted) {
              const v = Buffer.from(msg.sections[s] ?? '', 'utf8');
              sock.write(` BODY[${s}] {${v.length}}\r\n`);
              sock.write(v);
            }
            sock.write(')\r\n');
          }
          ok();
        } else if (cmd.startsWith('LOGOUT')) { sock.write('* BYE bye\r\n'); ok(); sock.end(); }
        else ok();
      }
    });
  });
  return {
    requested,
    listen: () => new Promise<void>((r) => server.listen(PORT, '127.0.0.1', () => r())),
    close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

const realLibrary: ImapClientFactory = (opts) => new ImapFlow({ ...(opts as any), host: '127.0.0.1', port: PORT, secure: false, doSTARTTLS: false });

let running: ReturnType<typeof imapServer> | undefined;
afterEach(async () => { await running?.close(); running = undefined; });

async function read(msg: Served, o: { dropOnFetch?: boolean } = {}) {
  running = imapServer(msg, o);
  await running.listen();
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_a','A','a') ON CONFLICT (id) DO NOTHING`);
  const engine = new Engine({ db, workspaceId: 'ws_a', adapters: { email: new FakeAdapter('email') } });
  const sdb = scoped(db, 'ws_a');
  const lead = await engine.createLead({ name: 'Asha', email: 'asha@example.test', consent: 'inbound', wakeAt: null });
  await sdb.query(`INSERT INTO mailbox_connections (workspace_id, provider, email, from_name, smtp_host, smtp_port, imap_host, imap_port, uid_validity, last_uid, status)
    VALUES ($WS,'google','me@example.test','Me','smtp.gmail.com',465,'imap.gmail.com',993,100,0,'connected')`);
  const result = await syncMailbox(engine, { password: 'x'.repeat(16), imapFactory: realLibrary, opTimeoutMs: 4000 });
  const texts = (await sdb.query<{ text: string }>(`SELECT payload->>'text' AS text FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' ORDER BY id`, [lead.id])).map((r) => r.text);
  const row = (await sdb.query<{ last_uid: string; last_error: string | null }>(`SELECT last_uid, last_error FROM mailbox_connections WHERE workspace_id=$WS`))[0]!;
  const suppressed = !!(await isSuppressed(sdb, { email: 'asha@example.test', phone: null } as Lead));
  return { result, texts, row, suppressed, requested: running.requested };
}

describe('inbox reader with the real mail library', () => {
  it('stores a quoted-printable reply as readable text, without the quoted footer', async () => {
    const r = await read(message([
      { type: 'plain', encoding: 'quoted-printable', body: 'Yes, I am interested =E2=80=93 please call me tomo=\r\nrrow.\r\n\r\nOn Fri, 4 Dec 2026, Me <me@example.test> wrote:\r\n> Unsubscribe: https://example.test/u' },
      { type: 'html', encoding: 'quoted-printable', body: '<div>Yes, I am interested =E2=80=93 please call me tomorrow.</div><blockquote>Unsubscribe</blockquote>' },
    ]));
    expect(r.texts).toEqual(['Yes, I am interested \u2013 please call me tomorrow.']);
    expect(r.suppressed).toBe(false);
    expect(r.result.imported).toBe(1);
  });

  it('decodes a base64 reply written in Hindi', async () => {
    const words = '\u0939\u093e\u0901, \u0915\u0932 \u092c\u093e\u0924 \u0915\u0930\u0924\u0947 \u0939\u0948\u0902\u0964';
    const r = await read(message([
      { type: 'plain', encoding: 'base64', body: b64(words) },
      { type: 'html', encoding: 'base64', body: b64(`<div>${words}</div>`) },
    ]));
    expect(r.texts).toEqual([words]);
  });

  it('acts on a stop request that arrives base64 encoded', async () => {
    const r = await read(message([{ type: 'plain', encoding: 'base64', body: b64('Please unsubscribe me.') }]));
    expect(r.suppressed).toBe(true);
  });

  it('reads a reply that has only an HTML part', async () => {
    const r = await read(message([{ type: 'html', encoding: 'base64', body: b64('<div>Tuesday works for me.</div>') }]));
    expect(r.texts).toEqual(['Tuesday works for me.']);
  });

  it('never downloads an attachment', async () => {
    const r = await read(message([{ type: 'plain', encoding: '7bit', body: 'See attached.' }], true));
    expect(r.texts).toEqual(['See attached.']);
    expect(r.requested.sort()).toEqual(['1', '1.MIME', 'HEADER']);
  });

  it('survives the connection dropping part way, and keeps its place', async () => {
    const r = await read(message([{ type: 'plain', encoding: '7bit', body: 'hello' }]), { dropOnFetch: true });
    expect(r.texts).toEqual([]);
    expect(Number(r.row.last_uid)).toBe(0);
    expect(r.row.last_error).toBeTruthy();
  });
});
