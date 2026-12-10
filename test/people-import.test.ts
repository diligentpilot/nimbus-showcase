/** Fix 1: POST /api/v1/workspaces/:id/people/import (CSV body, consent, DND, scoping, roles, caps, audit). Real app, PGlite, no network. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { usableChannels } from '../src/policy.js';
import { scoped } from '../src/tenancy/scope.js';
import { buildWorld, realFetch, type Tenant, type World, type U } from './helpers-isolation.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let w: World; let A: Tenant; let B: Tenant;
beforeAll(async () => { w = await buildWorld(); A = w.A; B = w.B; });
afterAll(async () => { await w?.close(); });

const IMPORT = (ws: string, q = '') => `/api/v1/workspaces/${ws}/people/import${q}`;
/** CSV as text/csv (consent in the query) */
async function csv(ws: string, who: U, body: string, q = '?consent=cold', ct = 'text/csv') {
  const r = await realFetch(w.base + IMPORT(ws, q), { method: 'POST', headers: { 'content-type': ct, ...who.h }, body });
  return { status: r.status, body: (await r.json()) as any };
}
const people = async (ws: string, who: U) => (await (await w.call('GET', `/api/v1/workspaces/${ws}/people?limit=200`, who)).json()) as any;

describe('POST people/import', () => {
  it('creates people, dedupes inside the file and the workspace, lists invalid rows in plain words, and audits counts only', async () => {
    const before = (await people(A.wsId, A.users.member)).total;
    const text = ['name,company,email,phone', 'Imp One,Acme,imp1@import.test,9876543210', 'Imp Two,Beta,imp2@import.test,', 'Imp One Again,Acme,IMP1@import.test,', 'Bad Row,Gamma,nope,12345', ',,,', `Existing,X,${A.leads[0]!.email},`].join('\n');
    const r = await csv(A.wsId, A.users.member, text);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ created: 2, duplicates: 2, skipped: 0, consent: 'cold', invalidCount: 1 });
    expect(r.body.invalid).toEqual([{ row: 5, reason: 'No valid email or phone number' }]);
    const after = await people(A.wsId, A.users.member);
    expect(after.total).toBe(before + 2);
    expect(after.contacts.find((c: any) => c.email === 'imp1@import.test')).toMatchObject({ phone: '+919876543210' });
    // reimport = all duplicates
    expect((await csv(A.wsId, A.users.member, text)).body).toMatchObject({ created: 0, duplicates: 4 });
    const audit = (await (await w.call('GET', `/api/v1/workspaces/${A.wsId}/audit-log?limit=20`, A.users.owner)).json() as any).entries.filter((e: any) => e.action === 'people.import').at(-1);
    expect(audit.meta).toMatchObject({ created: 2, duplicates: 2, invalid: 1, consent: 'cold' });
    expect(JSON.stringify(audit)).not.toContain('import.test');
  });

  it('reads common header spellings (E-mail, Mobile, Organisation)', async () => {
    const r = await csv(A.wsId, A.users.member, 'Full Name,E-mail,Mobile,Organisation\nHyphen Mail,hyphen@import.test,9833300001,Acme');
    expect(r.body.created).toBe(1);
    const e = (await w.app.runtime.get(A.wsId)).engine;
    expect(await e.findLead({ email: 'hyphen@import.test' })).toMatchObject({ phone: '+919833300001', company: 'Acme' });
  });

  it('applies the chosen consent, and a consent column wins per row', async () => {
    const r = await csv(A.wsId, A.users.admin, 'name,email,consent\nIn Row,inrow@import.test,\nCol Row,colrow@import.test,inbound', '?consent=existing_contact');
    expect(r.body).toMatchObject({ created: 2, consent: 'existing_contact' });
    const e = (await w.app.runtime.get(A.wsId)).engine;
    expect((await e.findLead({ email: 'inrow@import.test' }))!.consent).toBe('existing_contact');
    expect((await e.findLead({ email: 'colrow@import.test' }))!.consent).toBe('inbound');
  });

  it('accepts JSON { csv, dnd, consent }; DND numbers are loaded for this workspace only and listed people are flagged', async () => {
    const body = JSON.stringify({ csv: 'name,phone\nDnd Person,9811100001\nOther,9811100002', dnd: 'phone\n9811100001\nbogus', consent: 'cold' });
    const r = await csv(A.wsId, A.users.member, body, '', 'application/json');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ created: 2, dnd: { loaded: 1, invalid: 1 } });
    expect(r.body.warnings.some((x: string) => x.includes('DND'))).toBe(true);
    const n = async (ws: string) => Number((await w.app.db.query<any>(`SELECT count(*)::int AS n FROM dnd_numbers WHERE workspace_id=$1 AND phone='+919811100001'`, [ws]))[0].n);
    expect(await n(A.wsId)).toBe(1);
    expect(await n(B.wsId)).toBe(0);
  });

  it('cold WhatsApp stays off: the engine still decides usable channels', async () => {
    const r = await csv(A.wsId, A.users.member, 'name,phone\nWa Only,9822200001', '?consent=cold');
    expect(r.body.created).toBe(1);
    const e = (await w.app.runtime.get(A.wsId)).engine;
    const lead = (await e.findLead({ phone: '+919822200001' }))!;
    expect(lead.consent).toBe('cold');
    const usable = await usableChannels(scoped(w.app.db, A.wsId), lead, (e as any).cfg);
    expect(usable).not.toContain('whatsapp'); // cold WhatsApp is off unless the workspace allows it
  });

  it('requires consent, rejects unknown consent, empty files, wrong media types and too many rows', async () => {
    expect((await csv(A.wsId, A.users.member, 'name,email\nX,x@import.test', '')).body.error).toBe('consent_required');
    expect((await csv(A.wsId, A.users.member, 'name,email\nX,x@import.test', '?consent=friends')).body.error).toBe('invalid_consent');
    expect((await csv(A.wsId, A.users.member, '', '?consent=cold')).body.error).toBe('empty_file');
    expect((await csv(A.wsId, A.users.member, 'x', '?consent=cold', 'application/xml')).status).toBe(415);
    const many = 'name,email\n' + Array.from({ length: 5001 }, (_, i) => `n${i},m${i}@many.test`).join('\n');
    const r = await csv(A.wsId, A.users.member, many);
    expect([r.status, r.body.error, r.body.maxRows]).toEqual([413, 'too_many_rows', 5000]);
    expect((await people(A.wsId, A.users.member)).contacts.some((c: any) => c.email === 'm0@many.test')).toBe(false);
  });

  it('viewers get 403, non-members 404, no session 401, and B sees nothing of A\'s import', async () => {
    expect((await csv(A.wsId, A.users.viewer, 'name,email\nV,v@import.test')).status).toBe(403);
    expect((await csv(B.wsId, A.users.owner, 'name,email\nV,v@import.test')).status).toBe(404);
    const noAuth = await realFetch(w.base + IMPORT(A.wsId, '?consent=cold'), { method: 'POST', headers: { 'content-type': 'text/csv' }, body: 'name,email\nV,v@import.test' });
    expect(noAuth.status).toBe(401);
    const noCsrf = await realFetch(w.base + IMPORT(A.wsId, '?consent=cold'), { method: 'POST', headers: { 'content-type': 'text/csv', cookie: A.users.member.h.cookie! }, body: 'name,email\nV,v@import.test' });
    expect(noCsrf.status).toBe(403);
    expect((await w.call('GET', `/api/v1/workspaces/${A.wsId}/people/import`, A.users.member)).status).toBe(405);
    const bPeople = JSON.stringify(await people(B.wsId, B.users.owner));
    expect(bPeople).not.toContain('import.test');
  });

  it('is rate limited per user', async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await csv(A.wsId, A.users.viewer.id === A.users.owner.id ? A.users.member : A.users.owner, `name,email\nR${i},r${i}@rate.test`)).status;
    expect(last).toBe(429);
  });
});
