import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageBodySync.js', () => ({ requestBodySync: vi.fn(async () => {}) }));
vi.mock('./messageParser.js', async (importOriginal) => ({ ...(await importOriginal()), parseMessage: vi.fn(), enrichParsedMetadata: vi.fn((p) => p) }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(() => 'pw') }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
vi.mock('./notifyNewMail.js', () => ({ notifyNewMail: vi.fn() }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn() }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));
vi.mock('./inboxRules.js', async (importOriginal) => ({
  ...(await importOriginal()),
  applyBlockList: vi.fn(async (messages) => messages),
  applyInboxRules: vi.fn(async (messages) => ({ remaining: messages, mutedIds: new Set(), notifyMessages: [] })),
}));

import { ImapManager } from './imapManager.js';
import { query } from './db.js';
import { parseMessage } from './messageParser.js';
import { requestBodySync } from './messageBodySync.js';
import { applyBlockList, applyInboxRules } from './inboxRules.js';

const account = {
  id: 'acct-wake', user_id: 'user-1', name: 'Work', email_address: 'me@example.com',
  imap_host: 'imap.example.com', gtd_enabled: false, categorization_enabled: false,
};

let folderRow;
let cachedUids;

function mockDb() {
  query.mockImplementation(async (sql, params = []) => {
    if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) {
      return { rows: folderRow ? [{ ...folderRow }] : [] };
    }
    if (sql.includes('INSERT INTO folders')) {
      folderRow = { uid_validity: null, highest_modseq: null, notify_from_uid: params[2], notify_uid_validity: params[3], ...folderRow };
      return { rows: [{ notify_from_uid: folderRow.notify_from_uid }] };
    }
    if (sql.includes('SELECT notify_from_uid FROM folders WHERE account_id = $1 AND path = $2 AND notify_uid_validity = $3')) {
      return { rows: folderRow ? [{ notify_from_uid: folderRow.notify_from_uid }] : [] };
    }
    if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return { rows: [{ n: 0 }] };
    if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: cachedUids.length ? Math.max(...cachedUids) : 0 }] };
    if (sql.includes('SELECT uid FROM messages WHERE account_id = $1 AND folder = $2 AND uid = ANY')) {
      return { rows: params[2].filter(u => cachedUids.includes(Number(u))).map(uid => ({ uid })) };
    }
    if (sql.includes('INSERT INTO messages')) {
      const uid = Number(params[1]);
      cachedUids.push(uid);
      return { rows: [{ id: `row-${uid}`, is_new: true }] };
    }
    return { rows: [] };
  });
}

function unread(uid) {
  return {
    uid, messageId: `<m${uid}@example.com>`, subject: `Message ${uid}`, fromName: 'Them', fromEmail: 'them@example.com',
    to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-12-10T10:00:00Z'),
    snippet: 'hi', isRead: false, isStarred: false, hasAttachments: false, flags: [], isBulk: false, parsedHeaders: {},
  };
}

function makeClient({ uids, uidNext, uidValidity = 100 }) {
  return {
    noop: vi.fn(async () => true),
    getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
    mailbox: { exists: uids.length, uidValidity, uidNext, highestModseq: null },
    fetch: vi.fn(async function* (range, fetchQuery, options) {
      if (options?.uid) {
        const from = Number(String(range).split(':')[0]);
        for (const uid of uids) if (uid >= from) yield { uid, flags: new Set() };
      } else {
        for (const uid of uids) yield { uid, flags: new Set() };
      }
    }),
  };
}

function makeMgr() {
  const mgr = Object.create(ImapManager.prototype);
  mgr.broadcast = vi.fn();
  mgr.maybeClassifyNewMessage = vi.fn();
  mgr._notificationsEnabled = vi.fn(async () => true);
  mgr._bgConnSem = { acquire: vi.fn(async () => {}), release: vi.fn() };
  mgr.backfillMessages = vi.fn(async () => {});
  mgr.pluginFacade = {};
  return mgr;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  folderRow = undefined;
  cachedUids = [];
  mockDb();
  parseMessage.mockImplementation(async (msg) => unread(msg.uid));
  applyBlockList.mockImplementation(async (messages) => messages);
  applyInboxRules.mockImplementation(async (messages) => ({ remaining: messages, mutedIds: new Set(), notifyMessages: [] }));
});

describe('body sync wake after syncMessages stores new mail', () => {
  it('wakes the account after the block list and inbox rules have run', async () => {
    const order = [];
    applyBlockList.mockImplementationOnce(async (messages) => { order.push('block'); return messages; });
    applyInboxRules.mockImplementationOnce(async () => { order.push('rules'); return { remaining: [], mutedIds: new Set(), notifyMessages: [] }; });
    requestBodySync.mockImplementation(async () => { order.push('wake'); });

    const mgr = makeMgr();
    const client = makeClient({ uids: [501], uidNext: 502 });
    const result = await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(result.insertedCount).toBe(1);
    expect(order).toEqual(['block', 'rules', 'wake']);
    expect(requestBodySync).toHaveBeenCalledWith(account.id);
  });

  it('wakes for new mail stored in another folder', async () => {
    const mgr = makeMgr();
    const client = makeClient({ uids: [501], uidNext: 502 });
    await mgr.syncMessages(account, client, 'Archive', 50, false, true);

    expect(requestBodySync).toHaveBeenCalledWith(account.id);
  });

  it('does not wake when no new row was stored', async () => {
    cachedUids = [501];
    folderRow = { uid_validity: 100, highest_modseq: null, notify_from_uid: 501, notify_uid_validity: 100 };
    const mgr = makeMgr();
    const client = makeClient({ uids: [501], uidNext: 502 });
    const result = await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(result.insertedCount).toBe(0);
    expect(requestBodySync).not.toHaveBeenCalled();
  });
});
