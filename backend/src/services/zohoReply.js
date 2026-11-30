import { readFile } from 'node:fs/promises';
import { createKeyedSerializer } from '../utils/keyedSerializer.js';
import { isUuid } from '../utils/uuid.js';
import { query } from './db.js';
import { findOwnedAccount } from './ownership.js';

const serialize = createKeyedSerializer();
const validAlias = /^[a-z0-9](?:[a-z0-9._+%-]{0,62}[a-z0-9])?@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/;

function primaryAddress() {
  const address = process.env.ZOHO_REPLY_PRIMARY?.trim().toLowerCase();
  return address && validAlias.test(address) ? address : null;
}

export function canActivateZohoReply(address) {
  const primary = primaryAddress();
  return primary !== null && address?.toLowerCase() === primary;
}

function addressList(input) {
  if (!Array.isArray(input)) return [];
  return input.map(value => typeof value === 'string' ? value : value?.address || value?.email)
    .filter(value => typeof value === 'string').map(value => value.trim().toLowerCase());
}

export function replyAliases(message) {
  const primary = primaryAddress();
  if (!primary) return [];
  const domain = primary.split('@')[1];
  const isAlias = value => value !== primary && validAlias.exec(value)?.[1] === domain;
  const delivery = addressList(message.delivery_addresses).filter(isAlias);
  const recipients = [...addressList(message.to_addresses), ...addressList(message.cc_addresses)];
  return [...new Set(delivery.length ? delivery : recipients.filter(isAlias))];
}

async function zohoRequest(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
  const responseBody = await response.json();
  if (!response.ok || (responseBody.status && responseBody.status.code !== 200)) {
    throw new Error('Zoho did not confirm the request.');
  }
  return responseBody;
}

async function registerAlias(address, primary) {
  const config = JSON.parse(await readFile('/run/zoho-reply/connection.json', 'utf8'));
  const { access_token: token } = await zohoRequest('https://accounts.zoho.in/oauth/v2/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: config.client_id, client_secret: config.client_secret,
      refresh_token: config.refresh_token, grant_type: 'refresh_token' }),
  });
  if (!token) throw new Error('Zoho authentication failed.');

  const headers = { Authorization: 'Zoho-oauthtoken ' + token, 'Content-Type': 'application/json' };
  const base = 'https://mail.zoho.in/api';
  const get = async path => (await zohoRequest(base + path, { headers })).data;
  const accounts = await get('/accounts');
  const mailbox = accounts.find(account => account.primaryEmailAddress?.toLowerCase() === primary
    || account.emailAddress?.some(entry => entry.isPrimary && entry.mailId?.toLowerCase() === primary));
  const orgId = String(config.org_id || mailbox?.policyId?.zoid || '');
  const userId = String(mailbox?.zuid || '');
  const accountId = String(mailbox?.accountId || '');
  if (![orgId, userId, accountId].every(id => /^\d+$/.test(id))) {
    throw new Error('Could not verify the target Zoho mailbox.');
  }

  const active = async () => {
    const account = await get('/accounts/' + accountId);
    return new Set(account.emailAddress.map(entry => entry.mailId.toLowerCase()));
  };
  const current = await active();
  if (current.has(address)) return true;
  if (current.size >= 30) return false;

  try {
    await zohoRequest(base + '/organization/' + orgId + '/accounts/' + userId, {
      method: 'PUT', headers,
      body: JSON.stringify({ zuid: userId, mode: 'addEmailAlias', emailAlias: [address] }),
    });
  } catch (error) {
    if ((await active()).has(address)) return true;
    throw error;
  }
  if (!(await active()).has(address)) throw new Error('Zoho alias verification pending.');
  return true;
}

export async function zohoReply(req, res) {
  if (!req.session?.userId || !isUuid(req.params.messageId)) return res.sendStatus(404);
  const account = await findOwnedAccount(req.session.userId, req.params.id, { columns: 'id, email_address, sender_name, name' });
  if (!canActivateZohoReply(account?.email_address)) return res.sendStatus(404);
  const primary = primaryAddress();
  const { rows: [message] } = await query(
    'SELECT delivery_addresses, to_addresses, cc_addresses, from_email FROM messages WHERE id = $1 AND account_id = $2 AND is_deleted = false',
    [req.params.messageId, account.id],
  );
  if (!message) return res.sendStatus(404);
  const candidates = replyAliases(message).filter(address => address !== message.from_email?.toLowerCase());
  if (req.method === 'GET') return res.json({ candidates });
  const address = req.body?.address;
  if (!candidates.includes(address)) return res.status(400).json({ error: 'Choose an original recipient on ' + primary.split('@')[1] + '.' });

  return serialize(primary, async () => {
    try {
      const { rows: [existing] } = await query(
        'SELECT id, name, email, reply_to, signature FROM account_aliases WHERE account_id = $1 AND lower(email) = $2',
        [account.id, address],
      );
      if (!(await registerAlias(address, primary))) {
        return res.status(409).json({ error: 'Zoho has no free alias slots. Existing aliases were kept.' });
      }
      if (existing) return res.json({ alias: existing });
      const { rows: [alias] } = await query(
        'INSERT INTO account_aliases (account_id, name, email) VALUES ($1, $2, $3) RETURNING id, name, email, reply_to, signature',
        [account.id, account.sender_name || account.name, address],
      );
      return res.json({ alias });
    } catch {
      return res.status(502).json({ error: 'Could not verify this alias. Try again before sending from it.' });
    }
  });
}
