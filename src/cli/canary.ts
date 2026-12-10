import { fileURLToPath } from 'node:url';
import { openDbFromEnv } from '../db.js';
import { lastCanary, runCanary, setupCanary } from '../ops/canary.js';

// `npm run canary:setup` creates the canary workspace (a fake channel, a canary lead; it can never reach a real person). `npm run canary -- run` runs
// one check now and prints it; `npm run canary -- status` prints the last result. Reads DATABASE_URL / DATABASE_PATH from the process environment only.

async function main(): Promise<number> {
  const cmd = process.argv[2] ?? 'status';
  const db = await openDbFromEnv();
  try {
    if (cmd === 'setup') { const r = await setupCanary(db); console.log(r.created ? 'Canary workspace created. The runner loop now checks it every hour; GET /health/canary shows the result.' : 'Canary workspace already exists (nothing changed).'); return 0; }
    if (cmd === 'run') { const r = await runCanary(db); console.log(JSON.stringify(r, null, 2)); return r.ok ? 0 : 1; }
    if (cmd === 'status') { console.log(JSON.stringify(await lastCanary(db), null, 2)); return 0; }
    console.error('usage: canary setup | run | status'); return 2;
  } finally { await db.close(); }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main().then((c) => { process.exitCode = c; });
