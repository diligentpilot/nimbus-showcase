import { fileURLToPath } from 'node:url';
import { openDbFromEnv } from '../db.js';
import { buildReport, formatReport } from '../ops/analytics.js';

async function main() {
  const db = await openDbFromEnv(process.env);
  try {
    const r = await buildReport(db, process.env);
    console.log(process.argv.includes('--json') ? JSON.stringify(r, null, 2) : formatReport(r));
  } finally {
    await db.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
