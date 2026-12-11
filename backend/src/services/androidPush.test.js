import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { androidPushAlertsEnabled, sendAndroidWake } from './androidPush.js';
import { query } from './db.js';

vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    async getAccessToken() { return 'fixture-access-token'; }
  },
}));

const token = 'fixture-registration-token';
const messageId = 'f1f00d01-2345-6789-abcd-0123456789ab';
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubEnv('MAILFLOW_FCM_PROJECT_ID', 'fixture-project');
  vi.stubEnv('MAILFLOW_ANDROID_RELAY_URL', '');
  vi.stubGlobal('fetch', fetchMock);
  query.mockResolvedValue({ rows: [{ token }] });
  fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('sends a noncollapsible new-mail alert with only an opaque message identifier', async () => {
  expect(androidPushAlertsEnabled()).toBe(true);
  await sendAndroidWake('user', messageId);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
    message: {
      token,
      data: { type: 'sync_mail', messageId },
      android: { priority: 'high', ttl: '3600s' },
    },
  });
});

it('keeps body-prefetch wakes collapsible and silent', async () => {
  await sendAndroidWake('user');
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
    message: {
      token,
      data: { type: 'sync_mail' },
      android: { collapse_key: 'mailflow-sync', priority: 'normal', ttl: '3600s' },
    },
  });
});
