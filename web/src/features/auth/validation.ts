/** Client-side checks for the auth forms. Each returns an error message in plain English, or '' when the value is fine. */
export const MIN_PASSWORD = 8;

export const checkEmail = (v: string): string => {
  const t = v.trim();
  if (!t) return 'Enter your email address';
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(t) ? '' : 'Enter a valid email address';
};
export const checkName = (v: string, what = 'your name'): string => (v.trim().length >= 2 ? '' : `Enter ${what}`);
export const checkPassword = (v: string): string => {
  if (!v) return 'Enter a password';
  if (v.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters`;
  return /[a-zA-Z]/.test(v) && /\d/.test(v) ? '' : 'Use letters and at least one number';
};
export const checkSignInPassword = (v: string): string => (v ? '' : 'Enter your password');
export const checkConfirm = (pw: string, confirm: string): string => (confirm && confirm === pw ? '' : 'The two passwords do not match');

export type Errors<K extends string> = Partial<Record<K, string>>;
/** Drop empty messages so `Object.keys(errors).length === 0` means valid. */
export function compact<K extends string>(e: Errors<K>): Errors<K> {
  return Object.fromEntries(Object.entries(e).filter(([, m]) => m)) as Errors<K>;
}
/** Rough strength label for the password hint: weak, fair or strong. */
export function strength(v: string): 'weak' | 'fair' | 'strong' {
  let n = 0;
  if (v.length >= MIN_PASSWORD) n++;
  if (v.length >= 12) n++;
  if (/[a-z]/.test(v) && /[A-Z]/.test(v)) n++;
  if (/\d/.test(v)) n++;
  if (/[^a-zA-Z0-9]/.test(v)) n++;
  return n >= 4 ? 'strong' : n >= 2 ? 'fair' : 'weak';
}
