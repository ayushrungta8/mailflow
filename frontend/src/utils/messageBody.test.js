import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fetchMessageBodyWithRetry } from './messageBody.js';

describe('fetchMessageBodyWithRetry', () => {
  it('retries transient failures with exponential delays', async () => {
    let calls = 0;
    const delays = [];
    const result = await fetchMessageBodyWithRetry('message-1', {
      load: async () => {
        calls += 1;
        if (calls < 3) throw new Error('socket hang up');
        return { text: 'loaded' };
      },
      wait: async delay => { delays.push(delay); },
    });

    assert.deepEqual(result, { text: 'loaded' });
    assert.equal(calls, 3);
    assert.deepEqual(delays, [500, 1000]);
  });

  it('does not retry permanent failures', async () => {
    let calls = 0;
    await assert.rejects(
      fetchMessageBodyWithRetry('message-1', {
        load: async () => {
          calls += 1;
          throw new Error('Permission denied');
        },
        wait: async () => {},
      }),
      /Permission denied/,
    );
    assert.equal(calls, 1);
  });

  it('stops retrying when the caller has cancelled', async () => {
    let cancelled = false;
    let calls = 0;
    await assert.rejects(
      fetchMessageBodyWithRetry('message-1', {
        load: async () => {
          calls += 1;
          throw new Error('Command canceled');
        },
        wait: async () => { cancelled = true; },
        isCancelled: () => cancelled,
      }),
      /Command canceled/,
    );
    assert.equal(calls, 1);
  });
});

describe('fetchMessageBodyWithRetry while the body is syncing', () => {
  const pending = () => Object.assign(new Error('This message is still syncing.'), { code: 'BODY_SYNC_PENDING' });

  it('retries every 2s for up to 5 minutes, separate from the other-error budget', async () => {
    const delays = [];
    let calls = 0;
    const result = await fetchMessageBodyWithRetry('message-1', {
      load: async () => {
        calls += 1;
        if (calls <= 2) throw pending();
        if (calls === 3) throw new Error('socket hang up');
        return { text: 'loaded' };
      },
      attempts: 1,
      wait: async delay => { delays.push(delay); },
    });

    assert.deepEqual(result, { text: 'loaded' });
    assert.deepEqual(delays, [2000, 2000, 500]);
  });

  it('gives up after 150 retries over five minutes', async () => {
    const delays = [];
    let calls = 0;
    const pendingMessages = [];
    await assert.rejects(
      fetchMessageBodyWithRetry('message-1', {
        load: async () => { calls += 1; throw pending(); },
        wait: async delay => { delays.push(delay); },
        onSyncPending: message => pendingMessages.push(message),
      }),
      error => error.code === 'BODY_SYNC_PENDING',
    );
    assert.equal(calls, 151);
    assert.equal(delays.length, 150);
    assert.ok(delays.every(delay => delay === 2000));
    assert.equal(pendingMessages.length, 151);
  });

  it('stops waiting for a syncing body when cancelled', async () => {
    let cancelled = false;
    let calls = 0;
    await assert.rejects(
      fetchMessageBodyWithRetry('message-1', {
        load: async () => { calls += 1; throw pending(); },
        wait: async () => { cancelled = true; },
        isCancelled: () => cancelled,
      }),
      error => error.code === 'BODY_SYNC_PENDING',
    );
    assert.equal(calls, 1);
  });
});
