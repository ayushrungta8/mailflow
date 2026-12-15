// An additive fetch handler for the existing T3 Cloudflare relay.
// Only the owner of the MailFlow signing key can request a wake, and the
// sender can only send the fixed data message to the MailFlow Android app.
export const wakePath = '/v1/mailflow/push/wake';
const encoder = new TextEncoder();
const oauthUrl = 'https://oauth2.googleapis.com/token';
let access;

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decode(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}

async function fcmAccess(account) {
  if (access?.issuer === account.client_email && Date.now() < access.expires) return access.token;
  const pem = account.private_key.replace(/-----[^-]+-----|\s/g, '');
  const key = await crypto.subtle.importKey(
    'pkcs8', decode(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
  );
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = base64url(encoder.encode(JSON.stringify({
    iss: account.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: oauthUrl, iat: now, exp: now + 3600,
  })));
  const assertion = header + '.' + claims;
  const signature = base64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(assertion)));
  const response = await fetch(oauthUrl, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: assertion + '.' + signature }),
    redirect: 'manual', signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('FCM authorization failed');
  const { access_token: token, expires_in: seconds } = await response.json();
  if (typeof token !== 'string' || !token) throw new Error('Missing FCM access token');
  access = { issuer: account.client_email, token, expires: Date.now() + Math.max(0, (Number(seconds) - 300) * 1000) };
  return token;
}

export async function mailflowWake(request, env) {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  if (!env.MAILFLOW_WAKE_PUBLIC_KEY || !env.FCM_SERVICE_ACCOUNT) return new Response(null, { status: 503 });
  const timestamp = request.headers.get('X-MailFlow-Wake-Time') ?? '';
  const signature = request.headers.get('X-MailFlow-Wake-Signature') ?? '';
  const length = Number(request.headers.get('Content-Length'));
  if (!/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 60
    || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return new Response(null, { status: 401 });
  if (length < 1 || length > 4096) return new Response(null, { status: 400 });
  let body;
  try {
    body = await request.text();
    if (encoder.encode(body).length !== length) return new Response(null, { status: 400 });
    const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
    const key = await crypto.subtle.importKey('spki', decode(env.MAILFLOW_WAKE_PUBLIC_KEY), algorithm, false, ['verify']);
    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' }, key, decode(signature), encoder.encode(timestamp + '\n' + body),
    );
    if (!valid) return new Response(null, { status: 401 });
  } catch {
    return new Response(null, { status: 401 });
  }
  let input;
  try { input = JSON.parse(body); } catch { return new Response(null, { status: 400 }); }
  const keys = input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input) : [];
  if (!keys.length || !keys.every(key => key === 'token' || key === 'messageId')
    || typeof input.token !== 'string' || !/^[A-Za-z0-9_:-]{20,4000}$/.test(input.token)
    || ('messageId' in input && (typeof input.messageId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(input.messageId)))) {
    return new Response(null, { status: 400 });
  }
  const data = input.messageId ? { type: 'sync_mail', messageId: input.messageId } : { type: 'sync_mail' };
  const android = input.messageId
    ? { restricted_package_name: 'sh.mailflow.fork', priority: 'high', ttl: '3600s' }
    : { restricted_package_name: 'sh.mailflow.fork', collapse_key: 'mailflow-sync', priority: 'normal', ttl: '3600s' };
  try {
    const account = JSON.parse(env.FCM_SERVICE_ACCOUNT);
    if (account.project_id !== 't3-private-android') return new Response(null, { status: 503 });
    const token = await fcmAccess(account);
    const response = await fetch('https://fcm.googleapis.com/v1/projects/t3-private-android/messages:send', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token: input.token, data, android } }),
    });
    if (response.ok) return new Response(null, { status: 202 });
    if (response.status === 401) access = undefined;
    const result = await response.json().catch(() => null);
    if (result?.error?.details?.some(detail => detail.errorCode === 'UNREGISTERED')) return new Response(null, { status: 410 });
    if (response.status === 429) return new Response(null, { status: 429 });
  } catch { /* Avoid logging credentials or registration tokens. */ }
  return new Response(null, { status: 502 });
}
