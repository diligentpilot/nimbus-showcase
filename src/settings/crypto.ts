import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// AES-256-GCM with a random 12-byte IV per value. Format: v1:<iv b64>:<tag b64>:<ciphertext b64>.
// `aad` is bound in as additional authenticated data (the store uses `workspaceId:name`), so a ciphertext copied to another row
// or another workspace fails to decrypt. Legacy values were written with the bare setting name as AAD.
export const KEY_RE = /^[0-9a-fA-F]{64}$/;

export function parseKey(hex: string | undefined): Buffer | null {
  return hex && KEY_RE.test(hex.trim()) ? Buffer.from(hex.trim(), 'hex') : null;
}

export function encryptValue(plain: string, key: Buffer, aad: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}

/** Throws on a wrong key, tampering, or an unknown format. The error never contains the value. */
export function decryptValue(stored: string, key: Buffer, aad: string): string {
  const p = stored.split(':');
  if (p.length !== 4 || p[0] !== 'v1') throw new Error('unknown secret format');
  const iv = Buffer.from(p[1]!, 'base64'), tag = Buffer.from(p[2]!, 'base64'), ct = Buffer.from(p[3]!, 'base64');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('malformed secret');
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}
