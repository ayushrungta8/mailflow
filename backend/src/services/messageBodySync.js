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

let imapManager = null;
let downloadBudgetBytes = BODY_DOWNLOAD_BUDGET_BYTES;
const runningAccounts = new Set();
const pendingWakes = new Set();
const retryAccountAfter = new Map();
const downloadWindows = new Map(); // accountId -> { events: [{ at, bytes }], head, total }
const budgetLogged = new Set();
const backlogWork = new Set();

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
  const priorityClause = priorityOnly
    ? `\n        AND (body_sync_requested_at IS NOT NULL OR date >= NOW() - interval '2 days')`
    : '';
  const { rows } = await query(`
    WITH next_body AS (
      SELECT id FROM messages
      WHERE account_id = $1 AND uid > 0 AND body_html IS NULL AND body_text IS NULL
        AND body_synced_at IS NULL AND (body_sync_after IS NULL OR body_sync_after <= NOW())${priorityClause}
      ORDER BY body_sync_requested_at DESC NULLS LAST, date DESC NULLS LAST, id
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE messages AS message
    SET body_sync_after = NOW() + interval '10 minutes'
    FROM next_body WHERE message.id = next_body.id
    RETURNING message.id, message.folder, message.uid, message.date, message.provider_msgid,
      message.body_sync_after::text AS body_sync_claim
  `, [accountId]);
  return rows[0];
}

async function hasMissingBodies(accountId) {
  const { rows } = await query(`
    SELECT 1 FROM messages
    WHERE account_id = $1 AND uid > 0 AND body_html IS NULL AND body_text IS NULL
      AND body_synced_at IS NULL
    LIMIT 1
  `, [accountId]);
  return rows.length > 0;
}

async function noteBacklogFinished(account, overBudget) {
  if (!backlogWork.has(account.id)) return;
  if (overBudget && await hasMissingBodies(account.id)) return;
  backlogWork.delete(account.id);
  console.log(`Message body backlog finished for account ${account.id}`);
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

async function runAccount(account) {
  if (runningAccounts.has(account.id)) return;
  runningAccounts.add(account.id);
  const dedicated = Boolean(providerProfile(account).dedicatedBodySyncSession);
  let freshInboxMail = false;
  try {
    for (;;) {
      let processed = 0;
      let errored = false;
      for (let index = 0; index < BATCH_SIZE; index += 1) {
        const overBudget = dedicated && isOverBudget(account.id);
        const message = await claimBody(account.id, { priorityOnly: overBudget });
        if (!message) {
          if (dedicated) await noteBacklogFinished(account, overBudget);
          break;
        }
        backlogWork.add(account.id);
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
      if (!dedicated || errored || processed < BATCH_SIZE) break;
      await waitForNextBatch(BATCH_CONTINUE_MS);
    }
  } catch (error) {
    console.warn('Background message body sync failed:', error.message);
  } finally {
    runningAccounts.delete(account.id);
    if (freshInboxMail) sendAndroidWake(account.user_id).catch(() => console.warn('Android mail push unavailable'));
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
  const { rows } = await query(
    "SELECT * FROM email_accounts WHERE id = $1 AND enabled AND protocol = 'imap'",
    [accountId]
  );
  const account = rows[0];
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
  backlogWork.clear();
}

export function startMessageBodySync(manager) {
  imapManager = manager;
  runningAccounts.clear();
  pendingWakes.clear();
  retryAccountAfter.clear();
  downloadWindows.clear();
  budgetLogged.clear();
  backlogWork.clear();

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
