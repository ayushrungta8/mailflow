import { useEffect, useState } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useStore } from './store/index.js';
import { api } from './utils/api.js';
import { startBootPrefetch, takeBootPrefetch, discardBootPrefetch } from './utils/bootPrefetch.js';
import { applyTheme, getInitialTheme } from './themes.js';
import { applyFontSet, effectiveFontSet } from './fonts.js'; // still used for the instant localStorage apply on mount
import { applyLayout } from './layouts.js';
import LoginPage from './components/LoginPage.jsx';
import MailApp from './components/MailApp.jsx';
import LockScreen from './components/LockScreen.jsx';
import OfflineMailbox from './components/OfflineMailbox.jsx';
import { offlineOwner, readOfflineMail } from './utils/offlineMail.js';

export default function App() {
  const { t } = useTranslation();
  const { user, setUser, loadPreferences, isLocked, setLocked, lockScreen } = useStore();
  const [checking, setChecking] = useState(true);
  const [offline, setOffline] = useState(false);
  const [savedMail, setSavedMail] = useState([]);
  const [reconnect, setReconnect] = useState(0);

  useEffect(() => {
    const retry = () => { if (offline) setReconnect(value => value + 1); };
    const refreshOwner = () => {
      const activeOwner = offlineOwner();
      setSavedMail(records => records.filter(record => record.owner === activeOwner));
    };
    window.addEventListener('online', retry);
    window.addEventListener('storage', refreshOwner);
    const retryTimer = offline ? setInterval(retry, 30_000) : null;
    return () => {
      window.removeEventListener('online', retry);
      window.removeEventListener('storage', refreshOwner);
      if (retryTimer) clearInterval(retryTimer);
    };
  }, [offline]);

  useEffect(() => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch((err) =>
        console.warn('Service worker registration failed:', err)
      );
    }
  }, []);

  useEffect(() => {
    const onExpired = () => { setUser(null); setLocked(false); };
    const onLocked = () => setLocked(true);
    window.addEventListener('mailflow:session_expired', onExpired);
    window.addEventListener('mailflow:locked', onLocked);
    return () => {
      window.removeEventListener('mailflow:session_expired', onExpired);
      window.removeEventListener('mailflow:locked', onLocked);
    };
  }, [setUser, setLocked]);

  useEffect(() => {
    let cancelled = false;
    setChecking(true);
    const updateSavedMail = () => readOfflineMail().then(records => {
      if (!cancelled) setSavedMail(records.sort((a, b) => new Date(b.message?.date || 0) - new Date(a.message?.date || 0)));
    }).catch(() => {});
    updateSavedMail();
    // Apply localStorage immediately so there's no flash while we check auth
    const bootTheme = localStorage.getItem('mailflow_theme') || getInitialTheme();
    applyTheme(bootTheme);
    applyFontSet(effectiveFontSet(bootTheme, localStorage.getItem('mailflow_font') || 'default'));
    const savedListWidth = Number(localStorage.getItem('mailflow_list_width')) || undefined;
    applyLayout(localStorage.getItem('mailflow_layout') || 'comfortable', savedListWidth);

    // Handle OAuth popup callback
    const params = new URLSearchParams(window.location.search);
    const oauthSuccess = params.get('oauth_success');
    const oauthError = params.get('oauth_error');
    if ((oauthSuccess || oauthError) && window.opener) {
      const opener = window.opener;
      // The details (how the first connection went, or which address was signed in instead)
      // are kept in the session rather than the URL; fetch them once and hand them over.
      const details = params.get('oauth_result') ? api.oauthResult().catch(() => null) : Promise.resolve(null);
      details.then((result) => {
        if (oauthSuccess) {
          opener.postMessage({
            type: 'oauth_success', provider: oauthSuccess,
            accountId: result?.accountId, email: result?.email,
            connection: result?.connection, code: result?.code, detail: result?.error,
          }, window.location.origin);
        } else {
          opener.postMessage({
            type: 'oauth_error', error: oauthError, signedInAs: result?.signedInAs, expected: result?.expected,
          }, window.location.origin);
        }
        window.close();
      });
      return;
    }

    // The preferences and accounts are asked for now too, not one after another (bootPrefetch.js).
    // Not while this browser is locked: nothing behind the lock is fetched before the unlock.
    if (localStorage.getItem('mailflow_locked') !== '1') startBootPrefetch();
    api.me()
      .then(async (data) => {
        if (cancelled) return;
        setOffline(false);
        setUser(data.user);
        // Skip loading prefs while locked: the API is 423'd until unlock (#235).
        if (data.user?.locked) {
          discardBootPrefetch();
          setLocked(true);
          return;
        }
        // Locked in this browser but not on the server: the lock request never got there
        // (the network was still down when auto-lock fired, or the backend was restarting).
        // Send it again rather than let a reload lift the lock without the PIN.
        if (localStorage.getItem('mailflow_locked') === '1') {
          discardBootPrefetch();
          lockScreen();
          return;
        }
        // Load server preferences after confirming auth — overwrites localStorage so
        // settings survive cache clears and stay consistent across devices.
        await loadPreferences(takeBootPrefetch('preferences'));
      })
      .catch((err) => {
        if (cancelled) return;
        discardBootPrefetch();
        if (offlineOwner({ includeLocked: true }) && (!err?.status || err.status >= 500)) {
          setOffline(Boolean(offlineOwner()));
          return;
        }
        setOffline(false);
        setSavedMail([]);
        const params = new URLSearchParams(window.location.search);
        const m = params.get('m');
        if (m) sessionStorage.setItem('mailflow_deep_link_id', m);
        const resetToken = params.get('reset_token');
        if (resetToken) sessionStorage.setItem('mailflow_reset_token', resetToken);
        setUser(null);
        // Clear any stale client lock so a locked session that has since expired
        // doesn't strand the user back on the lock screen after they re-login (#235).
        // Only a 401 means that: a 5xx or a network error says nothing about the lock,
        // and clearing it then would let the next load in without the PIN.
        if (err?.status === 401) setLocked(false);
      })
      .finally(() => { if (!cancelled) setChecking(false); });
    window.addEventListener('mailflow:saved-mail-ready', updateSavedMail);
    return () => {
      cancelled = true;
      window.removeEventListener('mailflow:saved-mail-ready', updateSavedMail);
    };
  }, [loadPreferences, setUser, setLocked, lockScreen, reconnect]);

  const owner = offlineOwner();
  const visibleSavedMail = (checking || offline) ? savedMail.filter(record => record.owner === owner) : [];
  if (owner && visibleSavedMail.length > 0) {
    return <OfflineMailbox records={visibleSavedMail} refreshing={checking} onRetry={() => setReconnect(value => value + 1)} />;
  }
  if (offline && !checking) {
    return (
      <main style={{ padding: 24 }}>
        <p>{t('offlineMail.noSaved')}</p>
        <button type="button" onClick={() => setReconnect(value => value + 1)}>{t('common.retry')}</button>
      </main>
    );
  }

  if (checking) {
    return (
      <div style={{
        height: 'var(--app-height, 100svh)', display: 'flex', alignItems: 'center',
        justifyContent: 'center', background: 'var(--bg-primary)'
      }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16 }}>
          <div style={{
            width: 40, height: 40, borderRadius: '50%',
            border: '2px solid var(--border)',
            borderTopColor: 'var(--accent)',
            animation: 'spin 0.8s linear infinite'
          }} />
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        </div>
      </div>
    );
  }

  return (
    <Routes>
      <Route path="/login" element={user ? <Navigate to="/" replace /> : <LoginPage />} />
      <Route path="/register" element={user ? <Navigate to="/" replace /> : <LoginPage />} />
      <Route path="/*" element={user ? (isLocked ? <LockScreen /> : <MailApp />) : <Navigate to="/login" replace />} />
    </Routes>
  );
}
