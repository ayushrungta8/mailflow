import { query } from './db.js';
import { isUuid } from '../utils/uuid.js';

export const GROUP_PREFIX = '@inbox-group/';

export function readInboxGroup(folder) {
  if (!folder.startsWith(GROUP_PREFIX)) return null;
  const rest = folder.slice(GROUP_PREFIX.length);
  const slash = rest.indexOf('/');
  const accountId = rest.slice(0, slash);
  const address = rest.slice(slash + 1);
  return isUuid(accountId) && address.includes('@') ? { accountId, address } : null;
}

export function groupAddressSql(account) {
  return account.imap_host === 'imap.gmail.com' ? 'lower(trim(m.from_email))' : null;
}

export async function listInboxGroups(userId, notPlaceholderSql) {
  const { rows: accounts } = await query(
    'SELECT id, imap_host FROM email_accounts WHERE user_id = $1 AND enabled = true',
    [userId],
  );
  const groups = await Promise.all(accounts.map(async account => {
    const addressSql = groupAddressSql(account);
    if (!addressSql) return null;
    const { rows } = await query(`
      SELECT address, COUNT(*) FILTER (WHERE NOT is_read)::int AS unread
      FROM (
        SELECT ${addressSql} AS address, m.is_read
        FROM messages m
        WHERE m.account_id = $1 AND m.folder = 'INBOX' AND NOT m.is_deleted AND ${notPlaceholderSql}
      ) AS inbox
      WHERE address LIKE '%@%' AND length(address) < 200
      GROUP BY address ORDER BY unread DESC, address
    `, [account.id]);
    return { accountId: account.id, kind: 'sender', rows };
  }));
  return groups.filter(Boolean);
}
