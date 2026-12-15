import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { mailflowWake, wakePath } from './relay.mjs';

test('authenticates wakes and sends only MailFlow sync data', async (t) => {
  const sender = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const env = {
    MAILFLOW_WAKE_PUBLIC_KEY: sender.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    FCM_SERVICE_ACCOUNT: JSON.stringify({
      project_id: 't3-private-android', client_email: 'fixture@example.test',
      private_key: google.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }),
  };
  const token = 'fixture-registration-token-123';
  const call = (input, timestamp = String(Math.floor(Date.now() / 1000)), signedBody) => {
    const body = JSON.stringify(input);
    const signature = sign('sha256', Buffer.from(timestamp + '\n' + (signedBody ?? body)), {
      key: sender.privateKey, dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    return mailflowWake(new Request('https://relay.example' + wakePath, {
      method: 'POST', body, headers: {
        'Content-Length': String(Buffer.byteLength(body)), 'X-MailFlow-Wake-Time': timestamp,
        'X-MailFlow-Wake-Signature': signature,
      },
    }), env);
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url, options]);
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture', expires_in: 3600 });
    return Response.json({});
  });
  assert.equal((await call({ token }, '1000000000')).status, 401);
  assert.equal((await call({ token }, undefined, '{}')).status, 401);
  assert.equal((await call({ token, data: 'unexpected' })).status, 400);
  assert.equal(requests.length, 0);
  assert.equal((await call({ token })).status, 202);
  assert.equal(requests.length, 2);
  const [url, { body }] = requests[1];
  assert.equal(url, 'https://fcm.googleapis.com/v1/projects/t3-private-android/messages:send');
  assert.deepEqual(JSON.parse(body).message, {
    token, data: { type: 'sync_mail' },
    android: { restricted_package_name: 'sh.mailflow.fork', collapse_key: 'mailflow-sync', priority: 'normal', ttl: '3600s' },
  });
  const messageId = 'f1f00d01-2345-6789-abcd-0123456789ab';
  assert.equal((await call({ token, messageId })).status, 202);
  assert.equal(requests.length, 3);
  assert.deepEqual(JSON.parse(requests[2][1].body).message, {
    token, data: { type: 'sync_mail', messageId },
    android: { restricted_package_name: 'sh.mailflow.fork', priority: 'high', ttl: '3600s' },
  });
});
