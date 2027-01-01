import { query } from './db.js';
import { syncsMessageBodies } from './providers.js';
import { storeFetchedBody } from './messageBodyStore.js';
import { sendAndroidWake } from './androidPush.js';

const SYNC_INTERVAL_MS = 10_000;
const BATCH_SIZE = 4;
const POOL_BUSY_PAUSE_MS = 5_000;
const MIN_REFUSAL_PAUSE_MS = 60_000;
const DEFAULT_ERROR_PAUSE_MS = 60_000;

let imapManager = null;
const runningAccounts = new Set();
const pendingWakes = new Set();
const retryAccountAfter = new Map();

async function claimBody(accountId) {
  const { rows } = await query(`
    WITH next_body AS (
      SELECT id FROM messages
      WHERE account_id = $1 AND uid > 0 AND body_html IS NULL AND body_text IS NULL
        AND body_synced_at IS NULL AND (body_sync_after IS NULL OR body_sync_after <= NOW())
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

async function runAccount(account) {
  if (runningAccounts.has(account.id)) return;
  runningAccounts.add(account.id);
  let freshInboxMail = false;
  try {
    for (let index = 0; index < BATCH_SIZE; index += 1) {
      const message = await claimBody(account.id);
      if (!message) break;
      try {
        if (await reuseProviderBody(message)) continue;
        const body = await imapManager.fetchMessageBody(account, message.uid, message.folder, { background: true, requireComplete: true });
        // A real result includes cidsComplete even for a legitimately empty MIME body.
        // Missing IMAP UIDs return a sentinel without it and stay eligible after the lease.
        if (typeof body.cidsComplete === 'boolean') {
          const stored = await storeFetchedBody(message.id, body, { over: message, complete: true });
          if (stored.stored && message.folder.toUpperCase() === 'INBOX' && Date.now() - new Date(message.date) < 120_000) {
            freshInboxMail = true;
          }
        }
      } catch (error) {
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

export function startMessageBodySync(manager) {
  imapManager = manager;
  runningAccounts.clear();
  pendingWakes.clear();
  retryAccountAfter.clear();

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
