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
const row = { id: MSG_ID, account_id: 'acct-1', uid: 42, folder: 'INBOX', body_html: null, body_text: null, protocol: 'imap', imap_host: 'imap.gmail.com', flags: [] };

describe('GET /messages/:id/body waits for the background body sync', () => {
  let server, base;
  beforeAll(async () => {
    await new Promise(resolve => { server = express().use('/api/mail', mailRoutes).listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise(resolve => server.close(resolve)); });
  beforeEach(() => {
    query.mockReset();
    imapManager.fetchMessageBody.mockReset();
    requestBodySync.mockClear();
  });

  it('records the request, wakes the sync, then serves the newly stored body with its attachments', async () => {
    const events = [];
    let selects = 0;
    query.mockImplementation(async (sql) => {
      if (sql.includes('UPDATE messages SET body_sync_requested_at')) {
        events.push('record');
        // Lifts the endless lease of mail left out of the backlog.
        expect(sql).toContain("body_sync_after = NULLIF(body_sync_after, 'infinity')");
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT m.*')) {
        selects += 1;
        events.push(selects === 1 ? 'initial' : 'poll');
        if (selects === 1) return { rows: [row] };
        return {
          rows: [{
            ...row, body_html: '<p>arrived</p>', body_text: 'arrived', snippet: 'arrived',
            attachments: [{ part: '2', filename: 'invoice.pdf', type: 'application/pdf', size: 42 }],
          }],
        };
      }
      return { rows: [], rowCount: 0 };
    });
    requestBodySync.mockImplementation(async () => { events.push('wake'); });

    const res = await fetch(`${base}/api/mail/messages/${MSG_ID}/body`);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      text: 'arrived',
      attachments: [{ part: '2', filename: 'invoice.pdf', type: 'application/pdf', size: 42 }],
    });
    expect(events.slice(0, 4)).toEqual(['initial', 'record', 'wake', 'poll']);
    expect(requestBodySync).toHaveBeenCalledWith('acct-1');
    expect(imapManager.fetchMessageBody).not.toHaveBeenCalled();
  });

  it('answers 409 after waiting up to 8 seconds when the body never arrives', async () => {
    query.mockImplementation(async (sql) => {
      if (sql.includes('SELECT m.*')) return { rows: [row] };
      if (sql.includes('UPDATE messages SET body_sync_requested_at')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });

    const startedAt = Date.now();
    const res = await fetch(`${base}/api/mail/messages/${MSG_ID}/body`);
    const elapsed = Date.now() - startedAt;

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'BODY_SYNC_PENDING' });
    expect(elapsed).toBeGreaterThanOrEqual(7_800);
    expect(imapManager.fetchMessageBody).not.toHaveBeenCalled();
  }, 15_000);

  it('stops polling once the client disconnects', async () => {
    let selects = 0;
    let polls = 0;
    let firstPoll;
    const sawFirstPoll = new Promise(resolve => { firstPoll = resolve; });
    query.mockImplementation(async (sql) => {
      if (sql.includes('UPDATE messages SET body_sync_requested_at')) return { rows: [], rowCount: 1 };
      if (sql.includes('SELECT m.*')) {
        selects += 1;
        if (selects === 1) return { rows: [row] };
        polls += 1;
        firstPoll();
        return { rows: [row] };
      }
      return { rows: [], rowCount: 0 };
    });

    const controller = new AbortController();
    const pending = fetch(`${base}/api/mail/messages/${MSG_ID}/body`, { signal: controller.signal });
    await sawFirstPoll;
    controller.abort();
    await pending.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 50));
    const pollsAfterAbort = polls;
    await new Promise(resolve => setTimeout(resolve, 700));

    expect(polls).toBe(pollsAfterAbort);
  });
});
