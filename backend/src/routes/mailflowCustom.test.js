import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import express from 'express';

vi.mock('../services/db.js', () => {
  const query = vi.fn();
  return { query, pool: { query } };
});
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => {
    req.session = { userId: 'test-user' };
    next();
  },
}));
vi.mock('../index.js', () => ({
  imapManager: {
    broadcast: vi.fn(), setFlag: vi.fn(), _resolveFlagPush: vi.fn(), _enqueueFlagPush: vi.fn(),
  },
}));

import { imapManager } from '../index.js';
import { query } from '../services/db.js';
import { listMessages } from '../services/messageService.js';
import { canActivateZohoReply, replyAliases, zohoReply } from '../services/zohoReply.js';
import mailRoutes from './mail.js';

const gmail = '00000000-0000-4000-8000-000000000001';
const zoho = '00000000-0000-4000-8000-000000000002';
const messageId = '00000000-0000-4000-8000-000000000003';
const gmailAccount = { id: gmail, imap_host: 'imap.gmail.com' };
const zohoAccount = { id: zoho, imap_host: 'imappro.zoho.in', enabled: true, email_address: 'primary@example.test' };

let server;
let base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/mail', mailRoutes);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/mail`;
});
afterAll(() => new Promise(resolve => server.close(resolve)));
beforeEach(() => {
  vi.clearAllMocks();
  query.mockReset().mockResolvedValue({ rows: [] });
});
afterEach(() => vi.unstubAllEnvs());

it('offers aliases only for the configured mailbox and prefers same-domain delivery recipients', async () => {
  vi.stubEnv('ZOHO_REPLY_PRIMARY', '');
  const message = {
    delivery_addresses: ['primary@example.test', ' Alias@EXAMPLE.TEST ', 'other@example.net', 'alias@example.test'],
    to_addresses: [{ address: 'fallback@example.test' }],
    cc_addresses: ['cc@example.test'],
    from_email: 'sender@example.test',
  };
  expect(canActivateZohoReply(zohoAccount.email_address)).toBe(false);
  expect(replyAliases(message)).toEqual([]);
  vi.stubEnv('ZOHO_REPLY_PRIMARY', ' PRIMARY@Example.Test ');
  expect(canActivateZohoReply(zohoAccount.email_address)).toBe(true);
  expect(canActivateZohoReply('other@example.test')).toBe(false);
  expect(replyAliases(message)).toEqual(['alias@example.test']);
  expect(replyAliases({ ...message, delivery_addresses: ['primary@example.test'] }))
    .toEqual(['fallback@example.test', 'cc@example.test']);

  query.mockResolvedValueOnce({ rows: [zohoAccount] }).mockResolvedValueOnce({ rows: [message] });
  const res = { json: vi.fn(), sendStatus: vi.fn() };
  await zohoReply({ session: { userId: 'test-user' }, params: { id: zoho, messageId }, method: 'GET' }, res);
  expect(query.mock.calls.map(([, params]) => params)).toEqual([[zoho, 'test-user'], [messageId, zoho]]);
  expect(res.json).toHaveBeenCalledWith({ candidates: ['alias@example.test'] });
});

it('lists sender and recipient groups using owned inboxes and the Zoho account domain', async () => {
  query.mockResolvedValueOnce({ rows: [gmailAccount, zohoAccount] })
    .mockResolvedValueOnce({ rows: [{ address: 'sender@example.test', unread: 2 }] })
    .mockResolvedValueOnce({ rows: [{ address: 'alias@example.test', unread: 1 }] });
  const response = await fetch(`${base}/inbox-groups`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([
    { accountId: gmail, kind: 'sender', rows: [{ address: 'sender@example.test', unread: 2 }] },
    { accountId: zoho, kind: 'recipient', rows: [{ address: 'alias@example.test', unread: 1 }] },
  ]);
  expect(query.mock.calls[0][1]).toEqual(['test-user']);
  expect(query.mock.calls[1][0]).toContain('lower(trim(m.from_email))');
  expect(query.mock.calls[2][0]).toContain('m.delivery_addresses');
  expect(query.mock.calls[2][0]).toContain('m.to_addresses');
  expect(query.mock.calls[2][1]).toEqual([zoho, zohoAccount.email_address]);
});

it('combines mapped folder paths across enabled accounts, including accounts outside unified Inbox', async () => {
  const accounts = [
    { ...gmailAccount, folder_mappings: { drafts: 'Gmail Drafts' } },
    { ...zohoAccount, include_in_unified_inbox: false, folder_mappings: { drafts: 'Zoho Drafts' } },
  ];
  query.mockResolvedValueOnce({ rows: accounts });
  query.mockImplementation(async sql => {
    if (sql.includes('FROM folders')) return { rows: [{ found: 1, no_select: false }] };
    if (sql.includes('COUNT(')) return { rows: [{ n: 2 }] };
    return { rows: [{ id: messageId }] };
  });
  const result = await listMessages({ userId: 'test-user', accountId: gmail, folder: '@mailbox/drafts', threaded: true });
  expect(result.mailboxSources).toEqual([
    { accountId: gmail, folder: 'Gmail Drafts' },
    { accountId: zoho, folder: 'Zoho Drafts' },
  ]);
  expect(result.threaded).toBeUndefined();
  expect(query.mock.calls[0][1]).toEqual(['test-user']);
  expect(query.mock.calls.at(-1)[1].slice(0, 4)).toEqual([gmail, 'Gmail Drafts', zoho, 'Zoho Drafts']);
});

it('reports scoped read changes while the exact-UID IMAP push is pending', async () => {
  const message = { id: messageId, account_id: zoho, folder: 'INBOX', uid: 42, is_read: false };
  query.mockImplementation(async sql => {
    if (sql.startsWith('SELECT email_address, imap_host')) return { rows: [zohoAccount] };
    if (sql.includes('SELECT m.id FROM messages') || sql.includes('SELECT m.id, m.uid') || sql.startsWith('UPDATE messages SET is_read')) return { rows: [message] };
    if (sql.startsWith('SELECT * FROM email_accounts')) return { rows: [zohoAccount] };
    return { rows: [] };
  });
  let confirmImap;
  imapManager.setFlag.mockReturnValue(new Promise(resolve => { confirmImap = resolve; }));
  const post = body => fetch(`${base}/mark-inbox-view-read`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    expect((await post({ folder: '@mailbox/trash' })).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
    const response = await post({ accountId: null, folder: `@inbox-group/${zoho}/alias@example.test` });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ updated: 1, updatedIds: [messageId] });
    expect(query.mock.calls.find(([sql]) => sql.includes('SELECT m.id FROM messages'))[1])
      .toEqual(['test-user', zoho, 'alias@example.test', zohoAccount.email_address]);
    expect(imapManager.setFlag).toHaveBeenCalledWith(zohoAccount, '42', 'INBOX', '\\Seen', true);
    expect(imapManager._resolveFlagPush).not.toHaveBeenCalled();
  } finally {
    confirmImap();
  }
  await vi.waitFor(() => expect(imapManager._resolveFlagPush).toHaveBeenCalledWith(zoho, messageId, '\\Seen'));
});
