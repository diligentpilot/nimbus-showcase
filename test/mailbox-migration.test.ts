import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { scoped, TENANT_TABLES, UnscopedQueryError } from '../src/tenancy/scope.js';
import { appliedMigrations } from '../src/migrations/runner.js';

describe('036_mailbox migration & tenant scope', () => {
  it('creates mailbox_connections table and enforces workspace scoping', async () => {
    const db = await openDb();
    try {
      const applied = await appliedMigrations(db);
      expect(applied.some((m) => m.id === 36)).toBe(true);
      const reg = await db.query<{ t: string | null }>(`SELECT to_regclass('public.mailbox_connections') AS t`);
      expect(reg[0]?.t).toBe('mailbox_connections');
      expect(TENANT_TABLES).toContain('mailbox_connections');

      await db.query(`INSERT INTO workspaces (id, name, slug, status) VALUES ('ws_a', 'A', 'a', 'active'), ('ws_b', 'B', 'b', 'active') ON CONFLICT DO NOTHING`);
      const sdbA = scoped(db, 'ws_a');
      const sdbB = scoped(db, 'ws_b');

      await expect(sdbA.query(`SELECT * FROM mailbox_connections`)).rejects.toThrow(UnscopedQueryError);

      await sdbA.query(
        `INSERT INTO mailbox_connections (workspace_id, provider, email, from_name, smtp_host, smtp_port, imap_host, imap_port, uid_validity, last_uid, status)
         VALUES ($WS, 'google', 'a@example.test', 'A', 'smtp.gmail.com', 465, 'imap.gmail.com', 993, 100, 5, 'connected')`,
      );
      const rowsA = await sdbA.query<{ email: string }>(`SELECT email FROM mailbox_connections WHERE workspace_id=$WS`);
      const rowsB = await sdbB.query<{ email: string }>(`SELECT email FROM mailbox_connections WHERE workspace_id=$WS`);
      expect(rowsA).toEqual([{ email: 'a@example.test' }]);
      expect(rowsB).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
