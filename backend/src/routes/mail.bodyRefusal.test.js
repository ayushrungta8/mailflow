// #474: while a provider refuses secondary logins, a body click used to surface the raw
// server string as a 500. The route now maps both the typed gate error and a raw refusal
// to a 503 that says what is happening and that retrying will work.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../index.js', () => ({ imapManager: { fetchMessageBody: vi.fn(), prefetchFolderBodies: vi.fn(), noteUserActivity: vi.fn() } }));
vi.mock('../services/messageBodySync.js', () => ({ requestBodySync: vi.fn(async () => {}) }));

import express from 'express';
import mailRoutes from './mail.js';
import { query } from '../services/db.js';
import { imapManager } from '../index.js';
import { requestBodySync } from '../services/messageBodySync.js';

const MSG_ID = '4d479e4f-9b21-4013-9c07-3fbc35f275b1';
const row = { id: MSG_ID, account_id: 'acct-1', uid: 42, folder: 'INBOX', body_html: null, body_text: null };

describe('GET /messages/:id/body while the provider refuses connections (#474)', () => {
  let server, base;
  beforeAll(async () => {
    await new Promise(resolve => { server = express().use('/api/mail', mailRoutes).listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise(resolve => server.close(resolve)); });
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [row] });
    imapManager.fetchMessageBody.mockReset();
    requestBodySync.mockClear();
  });

  it('maps the typed gate error to a friendly 503, not a raw 500', async () => {
    imapManager.fetchMessageBody.mockRejectedValue(Object.assign(new Error('Mail server is limiting connections for this account'), { providerRefusing: true }));
    const res = await fetch(`${base}/api/mail/messages/${MSG_ID}/body`);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.providerLimited).toBe(true);
    expect(body.error).toMatch(/backing off/i);
  });

  it('maps a raw provider refusal that escaped the gate to the same 503', async () => {
    // e.g. the pool login itself was refused after the gate let the request through.
    imapManager.fetchMessageBody.mockRejectedValue(new Error('[UNAVAILABLE] AUTHENTICATE Server error - Please try again later'));
    const res = await fetch(`${base}/api/mail/messages/${MSG_ID}/body`);
    expect(res.status).toBe(503);
    expect((await res.json()).providerLimited).toBe(true);
  });

  it('leaves an ordinary failure as a 500 so real bugs stay visible', async () => {
    imapManager.fetchMessageBody.mockRejectedValue(new Error('parse exploded'));
    const res = await fetch(`${base}/api/mail/messages/${MSG_ID}/body`);
    expect(res.status).toBe(500);
  });

  it.each(['imap.gmail.com', 'imappro.zoho.com'])('reads stored mail for %s during an IMAP outage', async imap_host => {
    query.mockResolvedValue({ rows: [{ ...row, protocol: 'imap', imap_host, body_text: 'Saved body', snippet: 'Saved' }] });
    const res = await fetch(`${base}/api/mail/messages/${MSG_ID}/body`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ text: 'Saved body' });
    expect(imapManager.fetchMessageBody).not.toHaveBeenCalled();
  });

  it('queues an uncached Gmail message in the background without live IMAP on open', async () => {
    let selects = 0;
    query.mockImplementation(async (sql) => {
      if (sql.includes('UPDATE messages SET body_sync_requested_at')) return { rows: [], rowCount: 1 };
      if (sql.includes('SELECT m.*')) {
        selects += 1;
        if (selects === 1) return { rows: [{ ...row, protocol: 'imap', imap_host: 'imap.gmail.com' }] };
        return { rows: [{ ...row, protocol: 'imap', imap_host: 'imap.gmail.com', body_html: '<p>arrived</p>', body_text: 'arrived', snippet: 'arrived' }] };
      }
      return { rows: [row] };
    });
    const res = await fetch(`${base}/api/mail/messages/${MSG_ID}/body`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ text: 'arrived' });
    expect(query.mock.calls[1][0]).toContain('body_sync_requested_at');
    expect(requestBodySync).toHaveBeenCalledWith('acct-1');
    expect(imapManager.fetchMessageBody).not.toHaveBeenCalled();
  });

  it('serves verified attachment-only mail from the server cache', async () => {
    const attachments = [{ part: '2', filename: 'document.pdf' }];
    query.mockResolvedValue({ rows: [{ ...row, protocol: 'imap', imap_host: 'imap.gmail.com', body_synced_at: new Date(), attachments }] });
    const res = await fetch(`${base}/api/mail/messages/${MSG_ID}/body`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ attachments });
    expect(imapManager.fetchMessageBody).not.toHaveBeenCalled();
  });

  it('sends a stored inbox snapshot, then omits unchanged mail on the next refresh', async () => {
    query.mockResolvedValue({ rows: [{ ...row, body_text: 'Saved body', revision: '42' }] });
    const response = await fetch(`${base}/api/mail/offline-inbox`);
    const snapshot = await response.json();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(snapshot.records).toMatchObject([{ id: MSG_ID, body: { text: 'Saved body' } }]);
    expect(query.mock.calls[0][1]).toEqual(['user-1']);

    const unchanged = await fetch(`${base}/api/mail/offline-inbox?since=${snapshot.revision}`);
    expect(await unchanged.json()).toEqual({
      owner: 'user-1', revision: snapshot.revision, pushConfigured: snapshot.pushConfigured,
      pushAlerts: snapshot.pushAlerts, localPreviewAllowed: false,
    });
    expect(imapManager.fetchMessageBody).not.toHaveBeenCalled();
  });
});
