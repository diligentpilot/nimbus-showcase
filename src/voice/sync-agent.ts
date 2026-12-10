// Usage: npx tsx src/voice/sync-agent.ts [--dry-run]
// Creates the Bolna agent (prints the new BOLNA_AGENT_ID) or updates it if BOLNA_AGENT_ID is set.
import { voiceAgentDefinition } from './agent.js';

const BASE = process.env.BOLNA_API_BASE || 'https://api.bolna.ai';

// Isolated API calls. Create (POST /agent) is documented (but marked deprecated in favour of a v2 API
// whose docs we could not load). Update uses PUT /agent/{id}: ASSUMED, verify against current docs.
export async function syncAgent(env: NodeJS.ProcessEnv, dryRun: boolean): Promise<void> {
  const def = voiceAgentDefinition(env);
  const id = env.BOLNA_AGENT_ID;
  const method = id ? 'PUT' : 'POST';
  const url = id ? `${BASE}/agent/${id}` : `${BASE}/agent`;
  if (dryRun || !env.BOLNA_API_KEY) {
    console.log(`${dryRun ? '[dry-run]' : '[no BOLNA_API_KEY]'} would ${method} ${url}`);
    console.log(JSON.stringify(def, null, 2));
    return;
  }
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${env.BOLNA_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(def),
  });
  const text = await res.text();
  if (!res.ok) { console.error(`Bolna ${res.status}: ${text}`); process.exitCode = 1; return; }
  console.log(text);
  try {
    const j = JSON.parse(text);
    if (!id && j.agent_id) console.log(`\nSet BOLNA_AGENT_ID=${j.agent_id}`);
  } catch { /* ignore */ }
}

if (process.argv[1]?.endsWith('sync-agent.ts')) {
  syncAgent(process.env, process.argv.includes('--dry-run')).catch((e) => { console.error(e); process.exit(1); });
}
