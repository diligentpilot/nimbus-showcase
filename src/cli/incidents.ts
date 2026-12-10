import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Db } from '../db.js';
import { INCIDENT_STATUSES, IncidentStore, incidentToScenario, type IncidentStatus } from '../assistant/incidents.js';

// Developer access to Nimbus incidents (unit 6.7): npm run incidents -- list|show|replay|export|status --workspace <id>
// Reads the database named by DATABASE_URL (or DATABASE_PATH) from the process environment only; never opens a dotenv file. Incidents are
// already redacted when stored (no phone numbers, email addresses or secrets). Not reachable by members or viewers: this is a server-side tool.

export const REPLAY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assistant/evals/bar/replays');

const USAGE = `usage: npm run incidents -- <command> --workspace <id>
  list [--status open|investigating|fixed|wontfix] [--limit N]   the incidents, most repeated first
  show <incident>                                               one incident: timeline, job, snapshot, conversation excerpt
  replay <incident> [--out <dir>]                               write a scenario file for the eval harness (a permanent regression test)
  export                                                        every incident of the workspace as JSON
  status <incident> <open|investigating|fixed|wontfix>          set the status (mark fixed only after the owner confirms the deploy)`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function runIncidentsCli(argv: string[], db: Db, out: (s: string) => void = (s) => console.log(s)): Promise<number> {
  const [cmd, ...rest] = argv;
  const wsId = flag(argv, 'workspace');
  if (!cmd || !wsId) { out(USAGE); return 2; }
  const positional = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1]!.startsWith('--')));
  const store = new IncidentStore(db, wsId);
  if (cmd === 'list') {
    const status = flag(argv, 'status') as IncidentStatus | undefined;
    if (status && !INCIDENT_STATUSES.includes(status)) { out(`unknown status "${status}"`); return 2; }
    const list = await store.list({ ...(status ? { status } : {}), limit: Number(flag(argv, 'limit')) || 20 });
    if (!list.length) { out('no incidents'); return 0; }
    for (const i of list) out(`${i.id}  ${i.status.padEnd(13)} ${i.kind.padEnd(15)} x${String(i.count).padEnd(4)} last ${i.lastSeen}  fp ${i.fingerprint}`);
    return 0;
  }
  if (cmd === 'export') { out(JSON.stringify(await Promise.all((await store.list({ limit: 100 })).map((i) => store.get(i.id))), null, 2)); return 0; }
  const id = positional[0];
  if (!id) { out(USAGE); return 2; }
  const inc = await store.get(id);
  if (!inc) { out(`incident ${id} not found in ${wsId}`); return 1; }
  if (cmd === 'show') { out(JSON.stringify(inc, null, 2)); return 0; }
  if (cmd === 'replay') {
    const dir = flag(argv, 'out') ?? REPLAY_DIR;
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${inc.id}.json`);
    writeFileSync(file, `${JSON.stringify(incidentToScenario(inc), null, 2)}\n`);
    out(`wrote ${file}`);
    return 0;
  }
  if (cmd === 'status') {
    const st = positional[1] as IncidentStatus | undefined;
    if (!st || !INCIDENT_STATUSES.includes(st)) { out(USAGE); return 2; }
    await store.setStatus(id, st);
    out(`${id} is now ${st}`);
    return 0;
  }
  out(USAGE);
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { openDbFromEnv } = await import('../db.js');
  const db = await openDbFromEnv();
  try { process.exitCode = await runIncidentsCli(process.argv.slice(2), db); } finally { await db.close(); }
}
