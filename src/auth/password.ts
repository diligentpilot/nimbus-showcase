import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';

// Stored as two columns of password_credentials: algo = "scrypt$N$r$p" (parameters travel with the hash), hash = "<salt>$<key>" (base64url).
export interface ScryptParams { N: number; r: number; p: number }
export const DEFAULT_SCRYPT: ScryptParams = { N: 2 ** 15, r: 8, p: 1 };
const KEYLEN = 64;

const derive = (password: string, salt: Buffer, { N, r, p }: ScryptParams): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    scryptCb(password.normalize('NFKC'), salt, KEYLEN, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))));

export async function hashPassword(password: string, params: ScryptParams = DEFAULT_SCRYPT): Promise<{ algo: string; hash: string }> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, params);
  return { algo: `scrypt$${params.N}$${params.r}$${params.p}`, hash: `${salt.toString('base64url')}$${key.toString('base64url')}` };
}

export async function verifyPassword(password: string, stored: { algo: string; hash: string }): Promise<boolean> {
  const m = /^scrypt\$(\d+)\$(\d+)\$(\d+)$/.exec(stored.algo);
  const [saltB, keyB] = stored.hash.split('$');
  if (!m || !saltB || !keyB) return false;
  const params = { N: Number(m[1]), r: Number(m[2]), p: Number(m[3]) };
  if (params.N > 2 ** 20 || params.N < 2 || (params.N & (params.N - 1)) !== 0) return false;
  try {
    const expected = Buffer.from(keyB, 'base64url');
    const actual = await derive(password, Buffer.from(saltB, 'base64url'), params);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch { return false; }
}

export const MIN_PASSWORD = 10;
export const MAX_PASSWORD = 128;
const COMMON = new Set(['password', 'password1', '1234567890', '12345678910', 'qwertyuiop', 'iloveyou12', 'letmein123', 'welcome123', 'administrator']);

/** Returns a human message when the password is not acceptable, otherwise null. */
export function passwordProblem(password: unknown, email?: string): string | null {
  if (typeof password !== 'string') return 'Password is required.';
  if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (password.length > MAX_PASSWORD) return `Use at most ${MAX_PASSWORD} characters.`;
  const lower = password.toLowerCase();
  if (COMMON.has(lower) || /^(.)\1+$/.test(password)) return 'That password is too easy to guess.';
  if (email && lower === email.trim().toLowerCase()) return 'Password cannot be your email address.';
  return null;
}
