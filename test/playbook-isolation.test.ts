import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Config } from '../src/settings/config.js';
import { SettingsStore } from '../src/settings/store.js';
import { loadPlaybook } from '../src/agents/index.js';

// The server's playbook.md belongs to the operator (workspace `default`). The repository root carries one, which is what a
// careless fallback would pick up from the working directory.
async function setup() {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_x', 'X', 'x')`);
  expect(loadPlaybook({} as NodeJS.ProcessEnv).length).toBeGreaterThan(0); // precondition: there is a server file to leak
  return db;
}

describe('playbook isolation', () => {
  it('a customer workspace with no saved playbook gets none, never the server file', async () => {
    const db = await setup();
    const cfg = await Config.create(db, {}, undefined, 'ws_x');
    expect(cfg.playbook()).toBe('');
    expect(cfg.playbookSource()).toBe('none');
    // the same through the two environment objects that agents and campaigns read
    expect(loadPlaybook(cfg.env as NodeJS.ProcessEnv)).toBe('');
    expect(loadPlaybook(cfg.effectiveEnv() as NodeJS.ProcessEnv)).toBe('');
  });

  it('a customer workspace gets its own saved playbook', async () => {
    const db = await setup();
    await new SettingsStore(db, undefined, undefined, 'ws_x').savePlaybook('Offer of X');
    const cfg = await Config.create(db, {}, undefined, 'ws_x');
    expect(cfg.playbook()).toBe('Offer of X');
    expect(cfg.playbookSource()).toBe('saved');
  });

  it('the default workspace still reads the server file', async () => {
    const db = await setup();
    const cfg = await Config.create(db, {}, undefined, 'default');
    expect(cfg.playbook()).toBe(loadPlaybook({} as NodeJS.ProcessEnv));
    expect(cfg.playbookSource()).toBe('file');
  });
});
