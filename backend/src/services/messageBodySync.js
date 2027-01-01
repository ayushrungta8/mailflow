import { query } from './db.js';
import { syncsMessageBodies, providerProfile } from './providers.js';
import { storeFetchedBody } from './messageBodyStore.js';
import { sendAndroidWake } from './androidPush.js';

const SYNC_INTERVAL_MS = 10_000;
const BATCH_SIZE = 4;
const BATCH_CONTINUE_MS = 1_000;
const BODY_DOWNLOAD_BUDGET_BYTES = 1024 * 1024 * 1024;
const BODY_DOWNLOAD_WINDOW_MS = 24 * 60 * 60 * 1000;
const POOL_BUSY_PAUSE_MS = 5_000;
const MIN_REFUSAL_PAUSE_MS = 60_000;
const DEFAULT_ERROR_PAUSE_MS = 60_000;
const BULK_SKIP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BULK_SKIP_RETRY_MS = 60 * 60 * 1000;

let imapManager = null;
let downloadBudgetBytes = BODY_DOWNLOAD_BUDGET_BYTES;
const runningAccounts = new Set();
const pendingWakes = new Set();
const retryAccountAfter = new Map();
const downloadWindows = new Map(); // accountId -> { events: [{ at, bytes }], head, total }
const budgetLogged = new Set();
const bulkSkipAfter = new Map(); // accountId -> when to ask for promotional mail again

function pruneDownloads(accountId, now) {
  const state = downloadWindows.get(accountId);
  if (!state) return null;
  while (state.head < state.events.length && now - state.events[state.head].at >= BODY_DOWNLOAD_WINDOW_MS) {
    state.total -= state.events[state.head].bytes;
    state.head += 1;
  }
  if (state.head === state.events.length) {
    downloadWindows.delete(accountId);
    return null;
  }
  if (state.head > 1000) {
    state.events.splice(0, state.head);
    state.head = 0;
  }
  return state;
}

function isOverBudget(accountId, now = Date.now()) {
  const state = pruneDownloads(accountId, now);
  const total = state ? state.total : 0;
  if (total < downloadBudgetBytes) budgetLogged.delete(accountId);
  return total >= downloadBudgetBytes;
}

function recordDownload(accountId, bytes, now = Date.now()) {
  if (!(bytes > 0)) return;
  let state = pruneDownloads(accountId, now);
  if (!state) {
    state = { events: [], head: 0, total: 0 };
    downloadWindows.set(accountId, state);
  }
  state.events.push({ at: now, bytes });
  state.total += bytes;
  if (state.total >= downloadBudgetBytes && !budgetLogged.has(accountId)) {
    budgetLogged.add(accountId);
    console.log(`Message body download budget reached for account ${accountId} (${downloadBudgetBytes} bytes in 24 hours); only opened or recent mail will be fetched`);
  }
}

function bodyDownloadBytes(body) {
  const size = value => (typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0);
  return size(body?.html) + size(body?.text);
}

async function claimBody(accountId, { priorityOnly = false } = {}) {
  // Checked on the one row already picked: opened mail sorts first and then the newest, so when
  // that row is not priority none is, and filtering inside would read the whole backlog each time.
  const priorityClause = priorityOnly
    ? ` AND (next_body.body_sync_requested_at IS NOT NULL OR next_body.date >= NOW() - interval '2 days')`
    : '';
  const { rows } = await query(`
    WITH next_body AS (
      SELECT id, body_sync_requested_at, date FROM messages
      WHERE account_id = $1 AND uid > 0 AND body_html IS NULL AND body_text IS NULL
        AND body_synced_at IS NULL AND (body_sync_after IS NULL OR body_sync_after <= NOW())
      ORDER BY body_sync_requested_at DESC NULLS LAST, date DESC NULLS LAST, id
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE messages AS message
    SET body_sync_after = NOW() + interval '10 minutes'
    FROM next_body WHERE message.id = next_body.id${priorityClause}
    RETURNING message.id, message.folder, message.uid, message.date, message.provider_msgid,
      message.body_sync_after::text AS body_sync_claim
  `, [accountId]);
  return rows[0];
}

async function reuseProviderBody(message) {
  if (!message.provider_msgid) return false;
  // Gmail labels can expose several rows for the same provider message. Reuse the canonical
  // cached body and MIME part list within this account rather than downloading each copy.
  const result = await query(`
    UPDATE messages AS target
    SET body_html = source.body_html, body_text = source.body_text, attachments = source.attachments,
        snippet = COALESCE(NULLIF(source.snippet, ''), target.snippet),
        body_synced_at = NOW(), body_sync_after = NULL
    FROM messages AS source
    WHERE target.id = $1 AND target.uid = $2 AND target.folder = $3
      AND target.body_sync_after = $4::timestamptz AND target.body_html IS NULL AND target.body_text IS NULL
      AND source.account_id = target.account_id AND source.provider_msgid = target.provider_msgid
      AND source.id <> target.id AND (source.body_synced_at IS NOT NULL OR source.body_html IS NOT NULL OR source.body_text IS NOT NULL)
      AND NOT (target.flags ? $5) AND NOT (source.flags ? $5)
  `, [message.id, message.uid, message.folder, message.body_sync_claim, '\\Draft']);
  return result.rowCount > 0;
}

// Old mail the provider files as promotions or social is left out of the backlog: its lease never
// ends, so it stays listed and searchable and is downloaded only when opened (the body route
// lifts an infinite lease). The list names All Mail UIDs; every label's copy of those messages is
// matched through provider_msgid, and only while the folder still has the UIDVALIDITY it was
// read under.
async function skipBulkBacklog(account) {
  if (bulkSkipAfter.get(account.id) > Date.now()) return;
  bulkSkipAfter.set(account.id, Date.now() + BULK_SKIP_RETRY_MS);
  try {
    const bulk = await imapManager.listBulkMail(account);
    if (bulk?.uids.length) {
      const { rowCount } = await query(`
        WITH bulk AS (
          SELECT DISTINCT listed.provider_msgid FROM messages AS listed
          JOIN folders ON folders.account_id = listed.account_id AND folders.path = listed.folder
          WHERE listed.account_id = $1 AND listed.folder = $2 AND folders.uid_validity::text = $3
            AND listed.uid = ANY($4::bigint[]) AND listed.provider_msgid IS NOT NULL
        )
        UPDATE messages AS message SET body_sync_after = 'infinity'
        FROM bulk
        WHERE message.account_id = $1 AND message.provider_msgid = bulk.provider_msgid
          AND message.body_html IS NULL AND message.body_text IS NULL AND message.body_synced_at IS NULL
          AND message.body_sync_requested_at IS NULL AND message.date < NOW() - interval '2 days'
          AND (message.body_sync_after IS NULL OR message.body_sync_after <= NOW())
      `, [account.id, bulk.path, bulk.uidValidity, bulk.uids]);
      console.log(`Message body backlog for account ${account.id}: left out ${rowCount} promotional or social rows until they are opened`);
    }
    bulkSkipAfter.set(account.id, Date.now() + BULK_SKIP_INTERVAL_MS);
  } catch (error) {
    console.warn('Could not leave promotional mail out of the body backlog, retrying in an hour:', error.message);
  }
}

const isRefusing = (error) => Boolean(error?.providerRefusing || error?.retryAfterMs != null);

function isPausedByRefusal(accountId) {
  const pause = retryAccountAfter.get(accountId);
  return Boolean(pause?.providerRefusing && pause.until > Date.now());
}

async function releaseClaim(message, error) {
  if (error?.poolExhausted || isRefusing(error)) {
    await query(
      `UPDATE messages SET body_sync_after = NULL
       WHERE id = $1 AND body_sync_after = $2::timestamptz`,
      [message.id, message.body_sync_claim]
    );
  } else {
    await query(
      `UPDATE messages SET body_sync_after = NOW() + interval '1 minute'
       WHERE id = $1 AND body_sync_after = $2::timestamptz`,
      [message.id, message.body_sync_claim]
    );
  }
}

function errorPauseMs(error) {
  if (isRefusing(error)) return Math.max(MIN_REFUSAL_PAUSE_MS, error.retryAfterMs || 0);
  if (error?.poolExhausted) return POOL_BUSY_PAUSE_MS;
  return DEFAULT_ERROR_PAUSE_MS;
}

const waitForNextBatch = (ms) => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

async function loadAccount(accountId) {
  const { rows } = await query(
    "SELECT * FROM email_accounts WHERE id = $1 AND enabled AND protocol = 'imap'",
    [accountId]
  );
  return rows[0];
}

async function runAccount(account) {
  if (runningAccounts.has(account.id)) return;
  runningAccounts.add(account.id);
  const dedicated = Boolean(providerProfile(account).dedicatedBodySyncSession);
  try {
    for (;;) {
      let freshInboxMail = false;
      let processed = 0;
      let errored = false;
      for (let index = 0; index < BATCH_SIZE; index += 1) {
        const overBudget = dedicated && isOverBudget(account.id);
        const message = await claimBody(account.id, { priorityOnly: overBudget });
        if (!message) break;
        processed += 1;
        try {
          if (await reuseProviderBody(message)) continue;
          const body = await imapManager.fetchMessageBody(account, message.uid, message.folder, { background: true, requireComplete: true });
          // A real result includes cidsComplete even for a legitimately empty MIME body.
          // Missing IMAP UIDs return a sentinel without it and stay eligible after the lease.
          if (typeof body.cidsComplete === 'boolean') {
            if (dedicated) recordDownload(account.id, bodyDownloadBytes(body));
            const stored = await storeFetchedBody(message.id, body, { over: message, complete: true });
            if (stored.stored && message.folder.toUpperCase() === 'INBOX' && Date.now() - new Date(message.date) < 120_000) {
              freshInboxMail = true;
            }
          }
        } catch (error) {
          errored = true;
          try {
            await releaseClaim(message, error);
          } catch (releaseError) {
            console.warn('Background message body sync lease release failed:', releaseError.message);
          }
          retryAccountAfter.set(account.id, {
            until: Date.now() + errorPauseMs(error),
            providerRefusing: isRefusing(error),
          });
          console.warn('Background message body sync deferred:', error.message);
          break;
        }
      }
      if (freshInboxMail) sendAndroidWake(account.user_id).catch(() => console.warn('Android mail push unavailable'));
      if (!dedicated || errored || processed < BATCH_SIZE) break;
      // Only once a full batch shows there is a backlog, so new mail never waits for it.
      await skipBulkBacklog(account);
      await waitForNextBatch(BATCH_CONTINUE_MS);
      // A backlog keeps this loop going for days: stop when the account is disabled or removed,
      // and follow its current settings and tokens.
      const current = await loadAccount(account.id);
      if (!current) break;
      account = current;
    }
  } catch (error) {
    console.warn('Background message body sync failed:', error.message);
  } finally {
    runningAccounts.delete(account.id);
    const rerun = pendingWakes.delete(account.id);
    if (rerun && !isPausedByRefusal(account.id)) {
      const pause = retryAccountAfter.get(account.id);
      if (pause && !pause.providerRefusing) retryAccountAfter.delete(account.id);
      runAccount(account).catch(error => console.warn('Background message body sync failed:', error.message));
    }
  }
}

export async function requestBodySync(accountId) {
  if (!imapManager || !accountId) return;
  if (runningAccounts.has(accountId)) {
    pendingWakes.add(accountId);
    return;
  }
  if (isPausedByRefusal(accountId)) return;
  retryAccountAfter.delete(accountId);
  const account = await loadAccount(accountId);
  if (!account || !syncsMessageBodies(account)) return;
  if (runningAccounts.has(accountId)) {
    pendingWakes.add(accountId);
    return;
  }
  if (isPausedByRefusal(accountId)) return;
  retryAccountAfter.delete(accountId);
  await runAccount(account);
}

export function resetMessageBodySyncForTests({ budgetBytes = BODY_DOWNLOAD_BUDGET_BYTES } = {}) {
  downloadBudgetBytes = budgetBytes;
  downloadWindows.clear();
  budgetLogged.clear();
  bulkSkipAfter.clear();
}

export function startMessageBodySync(manager) {
  imapManager = manager;
  runningAccounts.clear();
  pendingWakes.clear();
  retryAccountAfter.clear();
  downloadWindows.clear();
  budgetLogged.clear();
  bulkSkipAfter.clear();

  async function tick() {
    try {
      const { rows: accounts } = await query("SELECT * FROM email_accounts WHERE enabled AND protocol = 'imap'");
      for (const account of accounts.filter(syncsMessageBodies)) {
        if (runningAccounts.has(account.id)) continue;
        if (retryAccountAfter.get(account.id)?.until > Date.now()) continue;
        retryAccountAfter.delete(account.id);
        runAccount(account).catch(error => console.warn('Background message body sync failed:', error.message));
      }
    } catch (error) {
      console.warn('Background message body sync failed:', error.message);
    }
  }

  const timer = setInterval(tick, SYNC_INTERVAL_MS);
  timer.unref();
}
