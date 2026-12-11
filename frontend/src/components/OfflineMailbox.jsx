import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import MessageBodyView from './MessageBodyView.jsx';
import { readOfflineBody } from '../utils/offlineMail.js';

export default function OfflineMailbox({ records, refreshing, onRetry }) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState(null);
  const iframeRef = useRef(null);
  const emailScaleRef = useRef(1);
  const record = records.find(item => item.id === selected);
  const [savedBody, setSavedBody] = useState(null);
  useEffect(() => {
    if (!selected) return;
    let current = true;
    readOfflineBody(selected).then(body => {
      if (current) setSavedBody({ id: selected, body });
    }).catch(() => {});
    return () => { current = false; };
  }, [selected]);
  const body = savedBody?.id === selected ? savedBody.body : null;

  return (
    <main style={{ height: '100dvh', overflow: 'auto', background: 'var(--bg-primary)', color: 'var(--text-primary)', padding: 16 }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingBottom: 12 }}>
        <h1 style={{ fontSize: 20, margin: 0 }}>{t('offlineMail.title')}</h1>
        <span role="status">{refreshing ? t('common.loading') : t('offlineMail.offline')}</span>
        {!refreshing && <button type="button" onClick={onRetry}>{t('common.retry')}</button>}
      </header>
      {record ? (
        <article>
          <button type="button" onClick={() => setSelected(null)}>{t('common.back')}</button>
          <h2>{record.message?.subject || t('common.noSubject')}</h2>
          <p>{record.message?.from_name || record.message?.from_email || record.body?.senderEmail}</p>
          {body?.html ? (
            <MessageBodyView
              body={{ ...body, remoteImagesBlocked: true, remoteImagesProxied: false }}
              messageId={record.id}
              iframeRef={iframeRef}
              emailScaleRef={emailScaleRef}
            />
          ) : body ? (
            <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{body.text || t('offlineMail.noText')}</p>
          ) : (
            <p>{record.message?.snippet || t('offlineMail.noBody')}</p>
          )}
        </article>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {records.map(({ id, message }) => (
            <li key={id} style={{ borderBottom: '1px solid var(--border)' }}>
              <button type="button" onClick={() => setSelected(id)} style={{ width: '100%', padding: '12px 0', color: 'inherit', textAlign: 'left' }}>
                <strong style={{ display: 'block' }}>{message?.subject || t('common.noSubject')}</strong>
                {message?.from_name || message?.from_email}
              </button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
