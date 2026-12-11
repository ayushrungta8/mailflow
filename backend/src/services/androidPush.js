import { GoogleAuth } from 'google-auth-library';
import { sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { query } from './db.js';

const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/firebase.messaging'] });

export function androidPushEnabled() {
  return Boolean(relayConfigured() || process.env.MAILFLOW_FCM_PROJECT_ID);
}

export function androidPushAlertsEnabled() {
  return !relayConfigured() && Boolean(process.env.MAILFLOW_FCM_PROJECT_ID);
}

function relayConfigured() {
  return Boolean(process.env.MAILFLOW_ANDROID_RELAY_URL && process.env.MAILFLOW_ANDROID_RELAY_KEY_FILE);
}

async function relayWake(token, signingKey) {
  const url = new URL(process.env.MAILFLOW_ANDROID_RELAY_URL);
  if (url.protocol !== 'https:') throw new Error('Android relay requires HTTPS');
  const body = JSON.stringify({ token });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = sign('sha256', Buffer.from(timestamp + '\n' + body), {
    key: signingKey, dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return fetch(url, {
    method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { 'Content-Type': 'application/json', 'X-MailFlow-Wake-Time': timestamp, 'X-MailFlow-Wake-Signature': signature },
  });
}

export async function sendAndroidWake(userId, messageId) {
  if (!androidPushEnabled()) return;
  const { rows } = await query(`
    SELECT d.token FROM android_push_devices d
    JOIN sessions s ON s.sid = d.session_id
    WHERE s.user_id = $1 AND s.expires_at > NOW() AND s.sess->>'locked' IS DISTINCT FROM 'true'
  `, [userId]);
  if (!rows.length) return;
  const signingKey = relayConfigured() ? await readFile(process.env.MAILFLOW_ANDROID_RELAY_KEY_FILE) : null;
  const accessToken = signingKey ? null : await auth.getAccessToken();
  const project = encodeURIComponent(process.env.MAILFLOW_FCM_PROJECT_ID || '');
  // An alert identifies a stored row. Sender and subject are fetched over the
  // authenticated MailFlow connection. Collapsing sync-only wakes is safe.
  const data = { type: 'sync_mail' };
  if (messageId) data.messageId = messageId;
  const android = messageId
    ? { priority: 'high', ttl: '3600s' }
    : { collapse_key: 'mailflow-sync', priority: 'normal', ttl: '3600s' };
  for (const { token } of rows) {
    try {
      const response = signingKey ? await relayWake(token, signingKey) : await fetch(`https://fcm.googleapis.com/v1/projects/${project}/messages:send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ message: { token, data, android } }),
      });
      if (signingKey && response.status === 410) {
        await query('DELETE FROM android_push_devices WHERE token = $1', [token]);
      } else if (!signingKey && response.status === 404) {
        const details = await response.json().catch(() => null);
        if (details?.error?.details?.some(detail => detail.errorCode === 'UNREGISTERED')) {
          await query('DELETE FROM android_push_devices WHERE token = $1', [token]);
        }
      }
      if (!response.ok && response.status !== (signingKey ? 410 : 404)) {
        console.warn('Android mail push returned HTTP', response.status);
      }
    } catch (error) {
      console.warn('Android mail push failed:', error.name);
    }
  }
}
