import { useEffect, useState } from 'react';
import { useStore } from '../store/index.js';
import { api } from '../utils/api.js';

export const INBOX_GROUP_PREFIX = '@inbox-group/';

export const COMBINED_MAILBOXES = [
  ['sent', 'All Sent'], ['drafts', 'All Drafts'], ['archive', 'All Archive'],
  ['spam', 'All Spam'], ['trash', 'All Trash'],
];

function GroupIcon({ sender, item = false }) {
  return <svg aria-hidden="true" width={item ? 14 : 17} height={item ? 14 : 17} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"
    style={{ flexShrink: 0, color: 'var(--text-tertiary)' }}>
    {sender
      ? <><circle cx="12" cy="8" r="3.5"/><path d="M4.5 20v-2a4.5 4.5 0 0 1 4.5-4.5h6a4.5 4.5 0 0 1 4.5 4.5v2"/></>
      : <><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 8 6 8-6"/></>}
  </svg>;
}

function groupFolder(accountId, address) {
  return `${INBOX_GROUP_PREFIX}${accountId}/${address}`;
}

export function inboxGroupKind(account) {
  if (account.imap_host === 'imap.gmail.com') return 'sender';
  return /^imap(?:pro)?\.zoho\.[a-z.]+$/.test(account.imap_host || '') ? 'recipient' : null;
}

export default function InboxGroups({ collapsed, renderFolders }) {
  const userId = useStore(s => s.user?.id);
  if (collapsed || !userId) return null;
  return <GroupLists key={userId} userId={userId} renderFolders={renderFolders} />;
}

function GroupLists({ userId, renderFolders }) {
  const accounts = useStore(s => s.accounts);
  const selectedAccountId = useStore(s => s.selectedAccountId);
  const showContacts = useStore(s => s.showContacts);
  const selected = useStore(s => s.selectedFolder);
  const unreadTotal = useStore(s => s.unreadCounts.total);
  const [groups, setGroups] = useState([]);
  const [error, setError] = useState(false);
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState({ recipient: false, sender: false });
  const pinKey = `mailflow_sender_pins_${userId}`;
  const [pins, setPins] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(pinKey) || '[]');
      return Array.isArray(saved) ? saved : [];
    } catch { return []; }
  });

  useEffect(() => {
    let active = true;
    let timer;
    let sequence = 0;
    let pendingDelay;
    const refresh = (delay = 250) => {
      if (pendingDelay === 0 && delay > 0) return;
      clearTimeout(timer);
      pendingDelay = delay;
      timer = setTimeout(async () => {
        pendingDelay = undefined;
        const current = ++sequence;
        try {
          const data = await api.get('/mail/inbox-groups');
          if (active && current === sequence) {
            setGroups(data);
            setError(false);
          }
        } catch {
          if (active && current === sequence) setError(true);
        }
      }, delay);
    };
    const onRefresh = () => refresh();
    const onRead = () => refresh(0);
    refresh();
    window.addEventListener('mailflow:refresh', onRefresh);
    window.addEventListener('mailflow:inbox-groups-refresh', onRead);
    const interval = setInterval(onRefresh, 15000);
    return () => {
      active = false;
      clearTimeout(timer);
      clearInterval(interval);
      window.removeEventListener('mailflow:refresh', onRefresh);
      window.removeEventListener('mailflow:inbox-groups-refresh', onRead);
    };
  }, [unreadTotal]);

  function select(folder) {
    const store = useStore.getState();
    store.setSearchQuery('');
    store.setSelectedAccount(null, folder);
    store.setMobileSidebarOpen(false);
  }

  function togglePin(folder) {
    const next = pins.includes(folder) ? pins.filter(pin => pin !== folder) : [...pins, folder];
    localStorage.setItem(pinKey, JSON.stringify(next));
    setPins(next);
  }

  return <>
    {accounts.filter(account => account.enabled && inboxGroupKind(account))
      .sort((a, b) => Number(inboxGroupKind(b) === 'sender') - Number(inboxGroupKind(a) === 'sender')).map(account => {
      const accountId = account.id;
      const kind = inboxGroupKind(account);
      const rows = groups.find(group => group.accountId === accountId)?.rows || [];
      const sender = kind === 'sender';
      const title = sender ? 'Gmail' : 'Zoho';
      const open = Boolean(expanded[accountId]);
      const inboxSelected = selectedAccountId === accountId && selected === 'INBOX' && !showContacts;
      const totalUnread = rows.reduce((total, row) => total + row.unread, 0);
      const matching = sender && search.trim()
        ? rows.filter(({ address }) => address.includes(search.trim().toLowerCase())).slice(0, 100)
        : rows.filter(({ address, unread }) => {
            const folder = groupFolder(accountId, address);
            return !sender || unread > 0 || pins.includes(folder) || selected === folder;
          });
      return <section key={accountId} style={{ margin: '5px 0', borderTop: '1px solid var(--border-subtle)', paddingTop: 4 }}>
        <div style={{
          display: 'flex', borderRadius: 6,
          background: inboxSelected ? 'var(--bg-tertiary)' : 'transparent',
        }}>
          <button type="button" aria-current={inboxSelected ? 'page' : undefined} onClick={() => {
            const store = useStore.getState();
            if (!inboxSelected) {
              store.setSearchQuery('');
              store.setSelectedAccount(accountId, 'INBOX');
            }
            store.setMobileSidebarOpen(false);
          }} style={{ ...buttonStyle, flex: 1, minWidth: 0, fontWeight: 600, paddingRight: 0 }}>
            <span style={{ display: 'inline-flex', gap: 9, alignItems: 'center' }}><img src={`/mail-provider-icons/${sender ? 'gmail' : 'zoho'}.png`} alt=""
                width="17" height="17" style={{ objectFit: 'contain', flexShrink: 0 }} />{title}</span>
            {groups.some(group => group.accountId === accountId) && <UnreadBadge count={totalUnread} />}
          </button>
          <button type="button" aria-label={`${title} groups`} aria-expanded={open}
            onClick={() => setExpanded(current => ({ ...current, [accountId]: !current[accountId] }))}
            style={{ ...buttonStyle, flexShrink: 0, width: 40, justifyContent: 'center', padding: 0 }}>
            <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
              strokeWidth="1.5" style={{ transform: open ? 'rotate(90deg)' : undefined, color: 'var(--text-tertiary)' }}>
              <path d="m6 3 5 5-5 5" />
            </svg>
          </button>
        </div>
        {open && <>
          {sender && <input type="search" aria-label="Find a Gmail sender" placeholder="Find a sender"
            value={search} onChange={event => setSearch(event.target.value)}
            style={{ width: 'calc(100% - 12px)', margin: 6, padding: '4px 7px', fontSize: 12, lineHeight: '18px', color: 'var(--text-primary)',
              background: 'var(--bg-primary)', border: '1px solid var(--border-subtle)', borderRadius: 6 }} />}
          {!matching.length && <div style={{ padding: '4px 12px', color: 'var(--text-tertiary)', fontSize: 12 }}>
            {search.trim() ? 'No matching senders' : 'No unread or pinned senders'}
          </div>}
          <div style={{ maxHeight: 300, overflowY: 'auto', paddingLeft: 8 }}>
            {matching.map(({ address, unread }) => {
              const folder = groupFolder(accountId, address);
              const pinned = pins.includes(folder);
              return <div key={address} style={{ display: 'flex', alignItems: 'center' }}>
                <button type="button" aria-current={selected === folder ? 'page' : undefined}
                  onClick={() => select(folder)} title={address}
                  style={{ ...buttonStyle, flex: 1, minWidth: 0, fontWeight: unread ? 600 : 400,
                    background: selected === folder ? 'var(--bg-tertiary)' : 'transparent' }}>
                  <span style={{ display: 'flex', minWidth: 0, gap: 7, alignItems: 'center' }}>
                    <GroupIcon sender={sender} item />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{address}</span>
                  </span>
                  {unread > 0 && <UnreadBadge count={unread} />}
                </button>
                {sender && <button type="button" title={pinned ? 'Unpin sender' : 'Pin sender'}
                  aria-label={`${pinned ? 'Unpin' : 'Pin'} ${address}`} aria-pressed={pinned}
                  onClick={() => togglePin(folder)} style={{ ...buttonStyle, padding: '4px 8px' }}>
                  {pinned ? '★' : '☆'}
                </button>}
              </div>;
            })}
          </div>
          {renderFolders(account)}
        </>}
      </section>;
    })}
    {error && <div role="status" style={{ padding: 8, fontSize: 12 }}>Address and sender counts could not be refreshed.</div>}
  </>;
}

function UnreadBadge({ count }) {
  return <span aria-label={`${count} unread`} style={{
    fontVariantNumeric: 'tabular-nums', background: count ? 'var(--accent)' : 'var(--bg-tertiary)',
    color: count ? 'white' : 'var(--text-tertiary)', borderRadius: 12, padding: '1px 6px', flexShrink: 0,
  }}>{count}</span>;
}

const buttonStyle = {
  display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8,
  border: 0, borderRadius: 6, cursor: 'pointer', padding: '8px 9px',
  textAlign: 'left', color: 'var(--text-primary)', background: 'transparent', fontSize: 12,
};
