import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageBodyStore.js', () => ({ storeFetchedBody: vi.fn() }));
vi.mock('./androidPush.js', () => ({ sendAndroidWake: vi.fn() }));

import { requestBodySync, startMessageBodySync, resetMessageBodySyncForTests } from './messageBodySync.js';
import { query } from './db.js';
import { storeFetchedBody } from './messageBodyStore.js';
import { sendAndroidWake } from './androidPush.js';

const GMAIL = { id: 'acct-gmail', user_id: 'u1', enabled: true, protocol: 'imap', imap_host: 'imap.gmail.com' };
const ZOHO = { id: 'acct-zoho', user_id: 'u1', enabled: true, protocol: 'imap', imap_host: 'imappro.zoho.com' };
const CLAIM = '2027-01-01T00:10:00.000Z';

function message(id = 'msg-1', overrides = {}) {
  return {
    id, folder: 'INBOX', uid: 42, date: new Date().toISOString(), provider_msgid: null,
    body_sync_claim: CLAIM, ...overrides,
  };
}

let accounts;
let claims;
let leaseUpdates;
let claimCalls;
let claimQueries;
let imapManager;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
  vi.clearAllMocks();
  resetMessageBodySyncForTests();
  accounts = [];
  claims = new Map();
  leaseUpdates = [];
  claimCalls = [];
  claimQueries = [];
  imapManager = { fetchMessageBody: vi.fn() };
  storeFetchedBody.mockResolvedValue({ stored: true });
  sendAndroidWake.mockResolvedValue();
  query.mockImplementation(async (sql, params = []) => {
    if (sql.startsWith('SELECT * FROM email_accounts')) {
      if (sql.includes('WHERE id = $1')) return { rows: accounts.filter(a => a.id === params[0]) };
      return { rows: accounts };
    }
    if (sql.includes('WITH next_body')) {
      claimCalls.push(params[0]);
      claimQueries.push(sql);
      const queue = claims.get(params[0]) || [];
      return { rows: queue.length ? [queue.shift()] : [] };
    }
    if (sql.includes('UPDATE messages SET body_sync_after')) {
      leaseUpdates.push({ sql, params });
      return { rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const tickOnce = () => vi.advanceTimersByTimeAsync(10_000);

describe('background message body sync', () => {
  it('runs accounts independently: one slow account does not delay another', async () => {
    accounts = [ZOHO, GMAIL];
    claims.set(ZOHO.id, [message('zoho-1')]);
    claims.set(GMAIL.id, [message('gmail-1')]);
    let releaseZoho;
    imapManager.fetchMessageBody.mockImplementation(account => {
      if (account.id === ZOHO.id) return new Promise(resolve => { releaseZoho = resolve; });
      return Promise.resolve({ html: '<p>hi</p>', text: null, attachments: [], cidsComplete: true });
    });

    startMessageBodySync(imapManager);
    await tickOnce();

    expect(imapManager.fetchMessageBody).toHaveBeenCalledWith(GMAIL, 42, 'INBOX', { background: true, requireComplete: true });
    expect(storeFetchedBody).toHaveBeenCalledWith('gmail-1', expect.any(Object), expect.any(Object));
    releaseZoho({ html: '<p>z</p>', text: null, attachments: [], cidsComplete: true });
  });

  it('never runs two loops for the same account at once', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1')]);
    imapManager.fetchMessageBody.mockImplementation(() => new Promise(() => {}));

    startMessageBodySync(imapManager);
    await tickOnce();
    await tickOnce();
    await tickOnce();

    expect(claimCalls).toEqual([GMAIL.id]);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(1);
  });

  it('releases the lease on a pool-busy error only while the row still carries the claim', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1')]);
    imapManager.fetchMessageBody.mockRejectedValue(Object.assign(new Error('IMAP connections busy'), { poolExhausted: true }));

    startMessageBodySync(imapManager);
    await tickOnce();

    expect(leaseUpdates).toHaveLength(1);
    expect(leaseUpdates[0].sql).toContain('SET body_sync_after = NULL');
    expect(leaseUpdates[0].sql).toContain('body_sync_after = $2::timestamptz');
    expect(leaseUpdates[0].params).toEqual(['gmail-1', CLAIM]);
  });

  it('releases the lease on a provider refusal, and only while the row still carries the claim', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1')]);
    imapManager.fetchMessageBody.mockRejectedValue(Object.assign(new Error('Mail server is limiting connections'), { providerRefusing: true, retryAfterMs: 120_000 }));

    startMessageBodySync(imapManager);
    await tickOnce();

    expect(leaseUpdates).toHaveLength(1);
    expect(leaseUpdates[0].sql).toContain('SET body_sync_after = NULL');
    expect(leaseUpdates[0].sql).toContain('body_sync_after = $2::timestamptz');
    expect(leaseUpdates[0].params).toEqual(['gmail-1', CLAIM]);
  });

  it('shortens the lease to one minute for other errors instead of releasing it', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1')]);
    imapManager.fetchMessageBody.mockRejectedValue(new Error('parse exploded'));

    startMessageBodySync(imapManager);
    await tickOnce();

    expect(leaseUpdates).toHaveLength(1);
    expect(leaseUpdates[0].sql).toContain("NOW() + interval '1 minute'");
    expect(leaseUpdates[0].sql).not.toContain('body_sync_after = NULL');
    expect(leaseUpdates[0].params).toEqual(['gmail-1', CLAIM]);
  });

  it('pauses a pool-busy account for 5 seconds', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1')]);
    imapManager.fetchMessageBody
      .mockRejectedValueOnce(Object.assign(new Error('IMAP connections busy'), { poolExhausted: true }))
      .mockResolvedValue({ html: '<p>ok</p>', text: null, attachments: [], cidsComplete: true });

    startMessageBodySync(imapManager);
    await tickOnce();
    claims.set(GMAIL.id, [message('gmail-2')]);
    await tickOnce();

    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(2);
  });

  it('pauses a provider-refusing account for at least the reported retryAfterMs', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1')]);
    imapManager.fetchMessageBody
      .mockRejectedValueOnce(Object.assign(new Error('limited'), { providerRefusing: true, retryAfterMs: 120_000 }))
      .mockResolvedValue({ html: '<p>ok</p>', text: null, attachments: [], cidsComplete: true });

    startMessageBodySync(imapManager);
    await tickOnce();
    claims.set(GMAIL.id, [message('gmail-2')]);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(2);
  });

  it('pauses a provider-refusing account for at least 60 seconds when retryAfterMs is shorter', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1')]);
    imapManager.fetchMessageBody
      .mockRejectedValueOnce(Object.assign(new Error('limited'), { providerRefusing: true, retryAfterMs: 10_000 }))
      .mockResolvedValue({ html: '<p>ok</p>', text: null, attachments: [], cidsComplete: true });

    startMessageBodySync(imapManager);
    await tickOnce();
    claims.set(GMAIL.id, [message('gmail-2')]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(2);
  });

  it('pauses an account for 60 seconds after other errors', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1')]);
    imapManager.fetchMessageBody
      .mockRejectedValueOnce(new Error('parse exploded'))
      .mockResolvedValue({ html: '<p>ok</p>', text: null, attachments: [], cidsComplete: true });

    startMessageBodySync(imapManager);
    await tickOnce();
    claims.set(GMAIL.id, [message('gmail-2')]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(2);
  });

  it('wakes Android for fresh inbox mail it stored', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1')]);
    imapManager.fetchMessageBody.mockResolvedValue({ html: '<p>ok</p>', text: null, attachments: [], cidsComplete: true });

    startMessageBodySync(imapManager);
    await tickOnce();

    expect(sendAndroidWake).toHaveBeenCalledWith('u1');
  });
});

describe('Gmail backlog pacing and budget', () => {
  it('starts the next full batch after 1s only for dedicated-session profiles', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [1, 2, 3, 4, 5].map(i => message(`gmail-${i}`)));
    imapManager.fetchMessageBody.mockResolvedValue({ html: null, text: null, attachments: [], cidsComplete: true });
    startMessageBodySync(imapManager);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(5);
  });

  it('keeps Zoho on the 10s timer after a full batch', async () => {
    accounts = [ZOHO];
    claims.set(ZOHO.id, [1, 2, 3, 4, 5].map(i => message(`zoho-${i}`)));
    imapManager.fetchMessageBody.mockResolvedValue({ html: null, text: null, attachments: [], cidsComplete: true });
    startMessageBodySync(imapManager);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(5);
  });

  it('meters html+text bytes over a rolling 24h and keeps priority mail claimable over budget', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    resetMessageBodySyncForTests({ budgetBytes: 75 });
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1'), message('gmail-2')]);
    imapManager.fetchMessageBody.mockResolvedValue({ html: 'x'.repeat(60), text: 'y'.repeat(20), attachments: [], cidsComplete: true });
    startMessageBodySync(imapManager);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(2);
    expect(claimQueries[0]).not.toContain('body_sync_requested_at IS NOT NULL');
    expect(claimQueries[1]).toContain("next_body.body_sync_requested_at IS NOT NULL OR next_body.date >= NOW() - interval '2 days'");
    expect(log.mock.calls.filter(([line]) => /budget reached/i.test(line))).toHaveLength(1);

    const before = claimQueries.length;
    vi.setSystemTime(new Date(Date.now() + 25 * 3600 * 1000));
    claims.set(GMAIL.id, [message('gmail-3')]);
    imapManager.fetchMessageBody.mockResolvedValue({ html: 'small', text: null, attachments: [], cidsComplete: true });
    await requestBodySync(GMAIL.id);
    expect(claimQueries[before]).not.toContain('body_sync_requested_at IS NOT NULL');
    log.mockRestore();
  });

  const full = prefix => Array.from({ length: 4 }, (_, i) => message(`${prefix}-${i}`));
  const fetched = { html: '<p>x</p>', text: null, attachments: [], cidsComplete: true };

  it('wakes Android after the batch that stored the mail, not once the backlog is done', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [...full('new'), message('old')]);
    imapManager.fetchMessageBody.mockResolvedValueOnce(fetched).mockResolvedValueOnce(fetched)
      .mockResolvedValueOnce(fetched).mockResolvedValueOnce(fetched).mockReturnValue(new Promise(() => {}));
    startMessageBodySync(imapManager);
    await tickOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(5);
    expect(sendAndroidWake).toHaveBeenCalledTimes(1);
  });

  it('follows the current account between batches and stops once it is gone', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [...full('a'), ...full('b'), ...full('c')]);
    imapManager.fetchMessageBody.mockResolvedValue(fetched);
    startMessageBodySync(imapManager);
    await tickOnce();
    const renewed = { ...GMAIL, oauth_access_token: 'renewed' };
    accounts = [renewed];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(8);
    expect(imapManager.fetchMessageBody.mock.calls[4][0]).toBe(renewed);
    accounts = [];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(8);
  });

});

describe('requestBodySync wake', () => {
  it.each(['generic', 'busy'])('runs at once despite a %s pause', async kind => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1')]);
    const failure = kind === 'busy'
      ? Object.assign(new Error('IMAP connections busy'), { poolExhausted: true })
      : new Error('parse exploded');
    imapManager.fetchMessageBody
      .mockRejectedValueOnce(failure)
      .mockResolvedValue({ html: '<p>ok</p>', text: null, attachments: [], cidsComplete: true });

    startMessageBodySync(imapManager);
    await tickOnce();
    claims.set(GMAIL.id, [message('gmail-2')]);
    await requestBodySync(GMAIL.id);

    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(2);
  });

  it('never skips a provider-refusal pause', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1')]);
    imapManager.fetchMessageBody
      .mockRejectedValueOnce(Object.assign(new Error('limited'), { providerRefusing: true, retryAfterMs: 120_000 }))
      .mockResolvedValue({ html: '<p>ok</p>', text: null, attachments: [], cidsComplete: true });

    startMessageBodySync(imapManager);
    await tickOnce();
    claims.set(GMAIL.id, [message('gmail-2')]);
    await requestBodySync(GMAIL.id);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(2);
  });

  it('runs once more right after the current run when woken while busy', async () => {
    accounts = [GMAIL];
    claims.set(GMAIL.id, [message('gmail-1'), message('gmail-2')]);
    let release;
    imapManager.fetchMessageBody
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValue({ html: '<p>ok</p>', text: null, attachments: [], cidsComplete: true });

    startMessageBodySync(imapManager);
    await tickOnce();
    await requestBodySync(GMAIL.id);
    await requestBodySync(GMAIL.id);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(1);

    release({ html: '<p>one</p>', text: null, attachments: [], cidsComplete: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(2);
  });
});

describe('promotional mail in the backlog', () => {
  const body = { html: null, text: null, attachments: [], cidsComplete: true };
  const skips = () => query.mock.calls.filter(([sql]) => sql.includes("'infinity'"));
  const backlog = count => Array.from({ length: count }, (_, i) => message(`gmail-${i}`));

  beforeEach(() => {
    accounts = [GMAIL];
    imapManager.fetchMessageBody.mockResolvedValue(body);
    imapManager.listBulkMail = vi.fn(async () => ({ path: '[Gmail]/All Mail', uidValidity: '7', uids: [5, 9] }));
  });

  it('leaves it out once a full batch shows a backlog, and asks Gmail once a day', async () => {
    claims.set(GMAIL.id, backlog(12));
    startMessageBodySync(imapManager);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(12);
    expect(imapManager.listBulkMail).toHaveBeenCalledTimes(1);
    expect(skips().map(([, params]) => params)).toEqual([[GMAIL.id, '[Gmail]/All Mail', '7', [5, 9]]]);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    claims.set(GMAIL.id, backlog(4));
    await vi.advanceTimersByTimeAsync(11_000);
    expect(imapManager.listBulkMail).toHaveBeenCalledTimes(2);
  });

  it('does not ask without a backlog, or for an account without a dedicated session', async () => {
    accounts = [GMAIL, ZOHO];
    claims.set(GMAIL.id, backlog(3));
    claims.set(ZOHO.id, backlog(8));
    startMessageBodySync(imapManager);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(imapManager.listBulkMail).not.toHaveBeenCalled();
  });

  it('keeps downloading when Gmail cannot answer, and asks again an hour later', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    imapManager.listBulkMail.mockRejectedValue(new Error('Gmail category search failed'));
    claims.set(GMAIL.id, backlog(8));
    startMessageBodySync(imapManager);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(imapManager.fetchMessageBody).toHaveBeenCalledTimes(8);
    expect(skips()).toEqual([]);
    expect(imapManager.listBulkMail).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('promotional'), 'Gmail category search failed');

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    claims.set(GMAIL.id, backlog(4));
    await vi.advanceTimersByTimeAsync(11_000);
    expect(imapManager.listBulkMail).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
