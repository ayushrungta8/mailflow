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

// Prefer an alias preserved in the delivery headers. Some providers only stamp the
// primary mailbox there, so look at To before falling back to the primary address.
const addressRows = `SELECT lower(trim(value)) AS address, 0 AS priority, position
  FROM jsonb_array_elements_text(COALESCE(m.delivery_addresses, '[]')) WITH ORDINALITY AS entry(value, position)
  UNION ALL
  SELECT lower(trim(value->>'address')), 1, position
  FROM jsonb_array_elements(COALESCE(m.to_addresses, '[]')) WITH ORDINALITY AS entry(value, position)`;

export function groupAddressSql(account) {
  if (account.imap_host === 'imap.gmail.com') return 'lower(trim(m.from_email))';
  if (!/^imap(?:pro)?\.zoho\.[a-z.]+$/.test(account.imap_host || '')) return null;
  const primary = account.email_address.toLowerCase();
  // The primary address is passed as a SQL parameter by the caller.
  return primary.includes('@') ? 'zoho' : null;
}

export function recipientAddressSql(primaryParam) {
  return `(SELECT address FROM (${addressRows}) AS candidates
    WHERE split_part(address, '@', 2) = split_part(${primaryParam}, '@', 2)
      AND address ~ '^[^@[:space:]]+@[^@[:space:]]+$'
    ORDER BY (address = ${primaryParam}), priority, position
    LIMIT 1)`;
}

export async function listInboxGroups(userId, notPlaceholderSql) {
  const { rows: accounts } = await query(
    'SELECT id, email_address, imap_host FROM email_accounts WHERE user_id = $1 AND enabled = true',
    [userId],
  );
  const groups = await Promise.all(accounts.map(async account => {
    const addressSql = groupAddressSql(account);
    if (!addressSql) return null;
    const recipient = addressSql === 'zoho';
    const expression = recipient ? recipientAddressSql('$2') : addressSql;
    const { rows } = await query(`
      SELECT address, COUNT(*) FILTER (WHERE NOT is_read)::int AS unread
      FROM (
        SELECT ${expression} AS address, m.is_read
        FROM messages m
        WHERE m.account_id = $1 AND m.folder = 'INBOX' AND NOT m.is_deleted AND ${notPlaceholderSql}
      ) AS inbox
      WHERE address LIKE '%@%' AND length(address) < 200
      GROUP BY address ORDER BY unread DESC, address
    `, recipient ? [account.id, account.email_address.toLowerCase()] : [account.id]);
    return { accountId: account.id, kind: recipient ? 'recipient' : 'sender', rows };
  }));
  return groups.filter(Boolean);
}

export async function unreadInboxViewIds(userId, accountId, group, notPlaceholderSql) {
  const requestedAccount = group?.accountId ?? accountId;
  const values = [userId, requestedAccount];
  let groupFilter = '';
  if (group) {
    const account = (await query('SELECT email_address, imap_host, enabled FROM email_accounts WHERE user_id = $1 AND id = $2', [userId, requestedAccount])).rows[0];
    const addressSql = account?.enabled && groupAddressSql(account);
    if (!addressSql) return [];
    const expression = addressSql === 'zoho' ? recipientAddressSql('$4') : addressSql;
    values.push(group.address);
    if (addressSql === 'zoho') values.push(account.email_address.toLowerCase());
    groupFilter = `AND ${expression} = $3`;
  }
  const { rows } = await query(`
    SELECT m.id FROM messages m JOIN email_accounts a ON a.id = m.account_id
    WHERE a.user_id = $1 AND a.enabled AND m.folder = 'INBOX'
      AND ($2::uuid IS NULL AND a.include_in_unified_inbox IS DISTINCT FROM false OR a.id = $2)
      AND NOT m.is_read AND NOT m.is_deleted AND ${notPlaceholderSql} ${groupFilter}
  `, values);
  return rows;
}
