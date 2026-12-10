import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Prints fresh random secrets in .env format. Never writes a file, never reads any env or existing secret.
// Run: npm run secrets:gen   then paste the lines into .env.production (and keep SETTINGS_ENCRYPTION_KEY backed up).

export const SECRETS: { name: string; bytes: number; note: string }[] = [
  { name: 'ADMIN_TOKEN', bytes: 32, note: 'bearer token for /admin/* routes' },
  { name: 'SETTINGS_ENCRYPTION_KEY', bytes: 32, note: 'AES-256-GCM key for secrets saved from the browser: exactly 64 hex chars. BACK IT UP; if lost, saved keys must be re-entered' },
  { name: 'UNSUBSCRIBE_SECRET', bytes: 32, note: 'signs unsubscribe links' },
  { name: 'LEADS_WEBHOOK_SECRET', bytes: 32, note: 'POST /webhooks/leads (x-webhook-secret or ?secret=)' },
  { name: 'WHATSAPP_VERIFY_TOKEN', bytes: 24, note: 'Meta WhatsApp webhook verify token (you type the same value into Meta)' },
  { name: 'BOLNA_WEBHOOK_SECRET', bytes: 32, note: 'appended to the Bolna webhook / tool URLs' },
  { name: 'SARVAM_WEBHOOK_SECRET', bytes: 32, note: 'Sarvam webhook URL + tool bearer token' },
  { name: 'META_LEADS_VERIFY_TOKEN', bytes: 24, note: 'Meta Lead Ads webhook verify token' },
  { name: 'CALCOM_WEBHOOK_SECRET', bytes: 32, note: 'Cal.com webhook secret (you type the same value into Cal.com)' },
];
// Not generated because the provider issues them: RESEND_WEBHOOK_SECRET, EA_WEBHOOK_SECRET (whsec_...), WHATSAPP_APP_SECRET, META_APP_SECRET, all API keys/tokens.
// Session and CSRF secrets: the app creates and stores session/CSRF tokens itself (random per session); there is no env secret for them.

export function generateSecrets(): string {
  const lines = ['# Fresh secrets (generated now, shown only here). Paste into .env.production. Not written to any file.'];
  for (const s of SECRETS) lines.push('', `# ${s.note}`, `${s.name}=${randomBytes(s.bytes).toString('hex')}`);
  return lines.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) console.log(generateSecrets());
