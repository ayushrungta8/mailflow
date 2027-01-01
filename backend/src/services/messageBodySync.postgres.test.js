import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.mock('./db.js', () => ({ query: vi.fn(), pool: {}, withTransaction: vi.fn() }));
vi.mock('./messageBodyStore.js', async (original) => ({ ...await original(), storeFetchedBody: vi.fn() }));
vi.mock('./androidPush.js', () => ({ sendAndroidWake: vi.fn() }));

import { startMessageBodySync } from './messageBodySync.js';
import { query } from './db.js';

// All fixtures are connection-local temporary tables in an explicitly supplied database.
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('promotional backlog PostgreSQL', () => {
  let database;

  beforeAll(async () => {
    database = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await database.connect();
    await database.query(`
      CREATE TEMP TABLE email_accounts (id text, user_id text, enabled boolean, protocol text, imap_host text);
      CREATE TEMP TABLE folders (account_id text, path text, uid_validity bigint);
      CREATE TEMP TABLE messages (id text, account_id text DEFAULT 'gmail', folder text DEFAULT 'All', uid bigint,
        provider_msgid text, date timestamptz DEFAULT NOW() - interval '1 year', flags jsonb DEFAULT '[]',
        body_html text, body_text text, attachments jsonb, snippet text, body_synced_at timestamptz,
        body_sync_after timestamptz, body_sync_requested_at timestamptz);
      INSERT INTO email_accounts VALUES ('gmail', 'owner', true, 'imap', 'imap.gmail.com');
      INSERT INTO folders VALUES ('gmail', 'All', 7), ('gmail', 'INBOX', 3);
      INSERT INTO messages (id, folder, uid, provider_msgid) VALUES
        ('promo', 'All', 5, 'p1'), ('promo-copy', 'INBOX', 80, 'p1'),
        ('kept', 'All', 6, 'k1'), ('kept-same-uid', 'INBOX', 5, 'k2');
      INSERT INTO messages (id, uid, provider_msgid, date) VALUES ('recent', 8, 'p2', NOW());
      INSERT INTO messages (id, uid, provider_msgid, body_sync_requested_at) VALUES ('opened', 9, 'p3', NOW());
      INSERT INTO messages (id, uid, provider_msgid, body_sync_after) VALUES ('leased', 10, 'p4', NOW() + interval '5 minutes');
      INSERT INTO messages (id, uid, provider_msgid, body_text, body_synced_at) VALUES ('stored', 11, 'p5', 'x', NOW());
      INSERT INTO messages (id, account_id, uid, provider_msgid) VALUES ('other-account', 'other', 5, 'p1');
    `);
    query.mockImplementation((sql, values) => database.query(sql, values));
  });
  afterAll(async () => { await database?.end(); });

  const skipped = async () => (await database.query(
    "SELECT id FROM messages WHERE body_sync_after = 'infinity' ORDER BY id")).rows.map(row => row.id);

  // Runs the statement the sync issues, with the listing Gmail would give.
  async function skip(uidValidity) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      let batch = 4;
      query.mockImplementation((sql, values) => {
        if (sql.includes('WITH next_body')) {
          const more = batch-- > 0;
          return { rows: more ? [{ id: 'none', uid: 1, folder: 'All', date: new Date(0), body_sync_claim: null }] : [] };
        }
        return database.query(sql, values);
      });
      const listBulkMail = vi.fn(async () => ({ path: 'All', uidValidity, uids: [5, 8, 9, 10, 11] }));
      startMessageBodySync({ listBulkMail, fetchMessageBody: async () => ({ cidsComplete: undefined }) });
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(batch).toBeLessThan(0), 5000);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  }

  it('ignores a listing read under another UIDVALIDITY', async () => {
    await skip('8');
    expect(await skipped()).toEqual([]);
  });

  it('skips every copy of old unopened promotional mail and nothing else', async () => {
    await skip('7');
    expect(await skipped()).toEqual(['promo', 'promo-copy']);
  });
});
