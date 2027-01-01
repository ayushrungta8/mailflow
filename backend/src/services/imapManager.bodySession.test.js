import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), parseMailboxList: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn((p) => p), MAX_HEADER_FIELD: 500 }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(() => 'pw') }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn(() => 'a***@example.com') }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn() }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));

import { ImapManager, acquirePooledClient, releasePooledClient, evictPool, providerProfile, POOL_STALL_TIMEOUT_MS } from './imapManager.js';
import { ImapFlow } from 'imapflow';
import { query } from './db.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';

let seq = 0;
let created;
let nextClients;
let managers;
let accounts;

function makeClient({ body = 'hello', connect, failFetch, socket } = {}) {
  const client = new EventEmitter();
  client.usable = true;
  client.connect = vi.fn(connect || (() => Promise.resolve()));
  client.logout = vi.fn(() => Promise.resolve());
  client.close = vi.fn(() => { client.usable = false; });
  client.getMailboxLock = vi.fn(async () => {
    if (failFetch) throw failFetch;
    return { release: vi.fn() };
  });
  client.fetch = vi.fn(async function* (range, q) {
    if (q.bodyStructure) {
      yield { uid: 42, bodyStructure: { part: '1', type: 'text/plain', encoding: '7bit', parameters: { charset: 'utf-8' }, size: body.length } };
      return;
    }
    if (q.bodyParts?.includes('1')) {
      yield { uid: 42, bodyParts: new Map([['1', Buffer.from(body)]]) };
    }
  });
  if (socket) {
    client.socket = socket;
    client.socketTimeout = 300000;
  }
  return client;
}

function makeAccount(host) {
  const id = `acct-body-${++seq}`;
  const account = { id, user_id: 'u1', imap_host: host, imap_port: 993, imap_tls: true, email_address: 'me@example.test', auth_user: 'me', auth_pass: 'enc' };
  accounts.push(account);
  return account;
}

function makeMgr() {
  const mgr = new ImapManager({ clients: new Set() });
  managers.push(mgr);
  return mgr;
}

const microtasks = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
  vi.clearAllMocks();
  created = [];
  nextClients = [];
  managers = [];
  accounts = [];
  getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
  resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
  query.mockResolvedValue({ rows: [] });
  ImapFlow.mockImplementation(function () {
    const client = nextClients.shift() || makeClient();
    created.push(client);
    return client;
  });
});

afterEach(() => {
  for (const mgr of managers) {
    for (const account of accounts) {
      mgr._closeBodySyncSession?.(account.id);
      evictPool(account.id);
    }
  }
  vi.useRealTimers();
});

describe('Gmail background body session', () => {
  it('is enabled only for the Gmail profile', () => {
    expect(providerProfile({ imap_host: 'imap.gmail.com' }).dedicatedBodySyncSession).toBe(true);
    expect(providerProfile({ imap_host: 'imappro.zoho.com' }).dedicatedBodySyncSession).toBeUndefined();
  });

  it('reuses one dedicated session between background fetches and closes it after 60s idle', async () => {
    vi.useFakeTimers();
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');

    expect((await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true })).text).toBe('hello');
    expect((await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true })).text).toBe('hello');
    expect(ImapFlow).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(created[0].close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(created[0].close).toHaveBeenCalledTimes(1);
    expect(mgr._bodySyncSessions.has(account.id)).toBe(false);

    expect((await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true })).text).toBe('hello');
    expect(ImapFlow).toHaveBeenCalledTimes(2);
  });

  it('leaves Zoho on its pool and non-background Gmail fetches on the pool', async () => {
    const mgr = makeMgr();
    const zoho = makeAccount('imappro.zoho.com');
    await mgr.fetchMessageBody(zoho, 42, 'INBOX', { background: true });
    expect(mgr._bodySyncSessions.size).toBe(0);
    const zohoPooled = await acquirePooledClient(zoho);
    expect(zohoPooled).toBe(created[0]);
    expect(ImapFlow).toHaveBeenCalledTimes(1);
    releasePooledClient(zoho, zohoPooled);

    const gmail = makeAccount('imap.gmail.com');
    await mgr.fetchMessageBody(gmail, 42, 'INBOX');
    expect(mgr._bodySyncSessions.size).toBe(0);
    const gmailPooled = await acquirePooledClient(gmail);
    expect(gmailPooled).toBe(created[1]);
    expect(ImapFlow).toHaveBeenCalledTimes(2);
    releasePooledClient(gmail, gmailPooled);
  });

  it('refuses to open while secondary connections are blocked', async () => {
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30_000, failures: 1 });

    const err = await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true }).catch(e => e);

    expect(err.providerRefusing).toBe(true);
    expect(err.retryAfterMs).toBeGreaterThan(0);
    expect(ImapFlow).not.toHaveBeenCalled();
    expect(mgr._secondaryCooldown.get(account.id)).toMatchObject({ failures: 1 });
  });

  it('arms the secondary backoff when opening is refused', async () => {
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');
    nextClients.push(makeClient({ connect: () => Promise.reject(new Error('[UNAVAILABLE] AUTHENTICATE Server error - Please try again later')) }));

    await expect(mgr.fetchMessageBody(account, 42, 'INBOX', { background: true })).rejects.toThrow(/UNAVAILABLE/);

    expect(mgr._secondaryCooldown.has(account.id)).toBe(true);
    expect(mgr._bodySyncSessions.has(account.id)).toBe(false);
    expect(created[0].close).toHaveBeenCalled();
  });

  it('clears the secondary cooldown once the dedicated login is accepted', async () => {
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');
    mgr._secondaryCooldown.set(account.id, { until: Date.now() - 1_000, failures: 2 });

    expect((await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true })).text).toBe('hello');
    expect(mgr._secondaryCooldown.has(account.id)).toBe(false);
  });

  it('opens at most one session under concurrent fetches', async () => {
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');
    let resolveConnect;
    const client = makeClient({ connect: () => new Promise(resolve => { resolveConnect = resolve; }) });
    nextClients.push(client);

    const first = mgr.fetchMessageBody(account, 42, 'INBOX', { background: true });
    const second = mgr.fetchMessageBody(account, 42, 'INBOX', { background: true });
    await microtasks();
    expect(ImapFlow).toHaveBeenCalledTimes(1);
    resolveConnect();
    const [a, b] = await Promise.all([first, second]);

    expect(a.text).toBe('hello');
    expect(b.text).toBe('hello');
    expect(ImapFlow).toHaveBeenCalledTimes(1);
  });

  it('refreshes a reused session that has a mailbox selected before fetching', async () => {
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');
    const client = makeClient();
    client.noop = vi.fn(async () => true);
    nextClients.push(client);
    await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true });
    expect(client.noop).not.toHaveBeenCalled();

    client.mailbox = { path: 'INBOX' };
    client.fetch.mockClear();
    await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true });
    expect(client.noop).toHaveBeenCalledTimes(1);
    expect(client.noop.mock.invocationCallOrder[0]).toBeLessThan(client.fetch.mock.invocationCallOrder[0]);
  });

  it('drops a session whose refresh fails and still returns the body', async () => {
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');
    const client = makeClient();
    client.noop = vi.fn(async () => false);
    nextClients.push(client);
    await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true });
    client.mailbox = { path: 'INBOX' };
    client.fetch.mockClear();
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true });
    expect(body.text).toBe('hello');
    expect(client.fetch).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalled();
    expect(ImapFlow).toHaveBeenCalledTimes(2);
  });

  it('closes the session on error so the next fetch logs in again', async () => {
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');
    nextClients.push(makeClient({ failFetch: new Error('Mailbox does not exist') }));

    await expect(mgr.fetchMessageBody(account, 42, 'INBOX', { background: true })).rejects.toThrow(/Mailbox does not exist/);
    expect(created[0].close).toHaveBeenCalled();
    expect(mgr._bodySyncSessions.has(account.id)).toBe(false);

    expect((await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true })).text).toBe('hello');
    expect(ImapFlow).toHaveBeenCalledTimes(2);
  });

  it('keeps the transient retry over a fresh login after a dedicated-session error', async () => {
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');
    nextClients.push(makeClient({ failFetch: new Error('read ECONNRESET') }));
    nextClients.push(makeClient());

    expect((await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true })).text).toBe('hello');

    expect(ImapFlow).toHaveBeenCalledTimes(2);
    expect(created[0].close).toHaveBeenCalled();
    expect(mgr._bodySyncSessions.has(account.id)).toBe(false);
  });

  it('closes the session when the account is disconnected', async () => {
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');
    await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true });
    expect(mgr._bodySyncSessions.has(account.id)).toBe(true);

    await mgr.disconnectAccount(account.id);

    expect(created[0].close).toHaveBeenCalled();
    expect(mgr._bodySyncSessions.has(account.id)).toBe(false);
    expect((await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true })).text).toBe('hello');
    expect(ImapFlow).toHaveBeenCalledTimes(2);
  });

  it('closes a session whose opening finishes after the account is disconnected', async () => {
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');
    let resolveConnect;
    nextClients.push(makeClient({ connect: () => new Promise(resolve => { resolveConnect = resolve; }) }));
    const pending = mgr.fetchMessageBody(account, 42, 'INBOX', { background: true }).catch(e => e);
    await microtasks();

    await mgr.disconnectAccount(account.id);
    resolveConnect();
    const err = await pending;

    expect(err.message).toMatch(/closed/i);
    expect(created[0].close).toHaveBeenCalled();
    expect(mgr._bodySyncSessions.has(account.id)).toBe(false);
  });

  it('holds the pooled stall timeout on the dedicated session for each fetch', async () => {
    const mgr = makeMgr();
    const account = makeAccount('imap.gmail.com');
    const socket = { setTimeout: vi.fn(), destroyed: false };
    nextClients.push(makeClient({ socket }));

    await mgr.fetchMessageBody(account, 42, 'INBOX', { background: true });

    expect(socket.setTimeout).toHaveBeenNthCalledWith(1, POOL_STALL_TIMEOUT_MS);
    expect(socket.setTimeout).toHaveBeenLastCalledWith(300000);
  });
});

describe('listing the mail Gmail files as promotions or social', () => {
  function gmailClient(search) {
    const client = makeClient();
    client.capabilities = new Map([['X-GM-EXT-1', true]]);
    client.list = vi.fn(async () => [{ path: 'INBOX' }, { path: '[Gmail]/All Mail', specialUse: '\\All' }]);
    client.search = vi.fn(search);
    client.release = vi.fn();
    client.getMailboxLock = vi.fn(async () => {
      client.mailbox = { uidValidity: 7n };
      return { release: client.release };
    });
    return client;
  }

  it('searches All Mail read-only on the dedicated session', async () => {
    const client = gmailClient(async () => [5, 9]);
    nextClients = [client];
    expect(await makeMgr().listBulkMail(makeAccount('imap.gmail.com')))
      .toEqual({ path: '[Gmail]/All Mail', uidValidity: '7', uids: [5, 9] });
    expect(client.getMailboxLock).toHaveBeenCalledWith('[Gmail]/All Mail', { readOnly: true });
    expect(client.search).toHaveBeenCalledWith({ gmraw: 'category:promotions OR category:social' }, { uid: true });
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('fails on a refused search instead of reporting no promotional mail', async () => {
    const client = gmailClient(async () => false);
    nextClients = [client];
    await expect(makeMgr().listBulkMail(makeAccount('imap.gmail.com'))).rejects.toThrow('Gmail category search failed');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
