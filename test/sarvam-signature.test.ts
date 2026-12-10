import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifySarvamSignature } from '../src/channels/sarvam.js';

const secret = 'whsec_testsecret';
const body = '{"attempt_id":"a1"}';
const now = 1_800_000_000_000;
const ts = String(now / 1000);
const mac = createHmac('sha256', secret).update(`${ts}.${body}`);
const hex = mac.digest('hex');
const env = { SARVAM_WEBHOOK_SIGNING_SECRET: secret } as any;

describe('Sarvam webhook signature', () => {
  it('is skipped when no signing secret is set', () => expect(verifySarvamSignature({}, body, {} as any, now)).toBe('unsigned'));
  it('accepts hex, base64 and v1= forms', () => {
    const b64 = Buffer.from(hex, 'hex').toString('base64');
    for (const sig of [hex, b64, `v1=${hex}`, `t=${ts},v1=${hex}`]) expect(verifySarvamSignature({ 'Sarvam-Signature': sig, 'Sarvam-Timestamp': ts }, body, env, now)).toBe('ok');
  });
  it('rejects a changed body, a wrong secret, missing headers and a stale timestamp', () => {
    expect(verifySarvamSignature({ 'sarvam-signature': hex, 'sarvam-timestamp': ts }, body + ' ', env, now)).toBe('mismatch');
    expect(verifySarvamSignature({ 'sarvam-signature': hex, 'sarvam-timestamp': ts }, body, { SARVAM_WEBHOOK_SIGNING_SECRET: 'whsec_other' } as any, now)).toBe('mismatch');
    expect(verifySarvamSignature({}, body, env, now)).toBe('missing_headers');
    expect(verifySarvamSignature({ 'sarvam-signature': hex, 'sarvam-timestamp': ts }, body, env, now + 10 * 60_000)).toBe('stale');
  });
});
