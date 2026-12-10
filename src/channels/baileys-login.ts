import { createBaileysAdapter } from './baileys.js';

// One-time pairing: npx tsx src/channels/baileys-login.ts
// Scan the QR with the SECONDARY number's WhatsApp (Settings > Linked devices > Link a device).
const adapter = createBaileysAdapter(process.env, { onInbound: () => {} });
await adapter.start();
const deadline = Date.now() + 3 * 60_000;
while (Date.now() < deadline) {
  const s = adapter.status();
  if (s === 'open') {
    console.log('Paired. Credentials saved to', process.env.BAILEYS_AUTH_DIR || './data/baileys-auth');
    await new Promise((r) => setTimeout(r, 3000)); // let creds flush
    await adapter.stop();
    process.exit(0);
  }
  if (s === 'logged_out') { console.error('Logged out. Delete the auth dir and retry.'); await adapter.stop(); process.exit(1); }
  await new Promise((r) => setTimeout(r, 500));
}
console.error('Timed out waiting for QR scan.');
await adapter.stop();
process.exit(1);
