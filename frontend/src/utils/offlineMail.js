const OWNER_KEY = 'mailflow_offline_owner';
const DATABASE = 'mailflow-offline';
let opening;

function database() {
  if (!globalThis.indexedDB) return Promise.resolve(null);
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      const records = request.result.createObjectStore('mail', { keyPath: ['owner', 'id'] });
      records.createIndex('owner', 'owner');
      const bodies = request.result.createObjectStore('bodies', { keyPath: ['owner', 'id'] });
      bodies.createIndex('owner', 'owner');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(() => { opening = undefined; return null; });
  return opening;
}

export function offlineOwner({ includeLocked = false } = {}) {
  try {
    return !includeLocked && localStorage.getItem('mailflow_locked') === '1' ? null : localStorage.getItem(OWNER_KEY);
  } catch {
    return null;
  }
}

export function setOfflineOwner(id) {
  try {
    const previous = localStorage.getItem(OWNER_KEY);
    if (previous && previous !== id) {
      eraseMail(previous).catch(() => {});
      globalThis.window?.mailflowNative?.savedMail?.clear()?.catch(() => {});
    }
    if (id) localStorage.setItem(OWNER_KEY, id);
    else localStorage.removeItem(OWNER_KEY);
  } catch { /* Offline storage is optional. */ }
}

async function eraseMail(owner) {
  const db = await database();
  if (!db) return;
  const transaction = db.transaction(['mail', 'bodies'], 'readwrite');
  for (const name of ['mail', 'bodies']) {
    const cursor = transaction.objectStore(name).index('owner').openCursor(owner);
    cursor.onsuccess = () => {
      if (!cursor.result) return;
      cursor.result.delete();
      cursor.result.continue();
    };
  }
}

export async function cacheOfflineMail(owner, messages, body) {
  return writeOfflineRecords(owner, messages?.map(message => ({ message, body })));
}

export async function cacheOfflineSnapshot(snapshot) {
  return writeOfflineRecords(snapshot.owner, snapshot.records);
}

async function writeOfflineRecords(owner, entries) {
  if (!owner || offlineOwner() !== owner || !entries?.length) return;
  globalThis.window?.mailflowNative?.savedMail?.save(owner, entries)?.catch(() => {});
  const db = await database();
  if (!db || offlineOwner() !== owner) return;
  const transaction = db.transaction(['mail', 'bodies'], 'readwrite');
  const records = transaction.objectStore('mail');
  const bodies = transaction.objectStore('bodies');
  for (const { message, body } of entries) {
    if (!message?.id) continue;
    const request = records.get([owner, message.id]);
    request.onsuccess = () => {
      if (offlineOwner() !== owner) return;
      const record = request.result ?? { owner, id: message.id };
      records.put({ ...record, message: { ...record.message, ...message } });
      if (body) bodies.put({ owner, id: message.id, body });
    };
  }
}

export async function readOfflineMail(owner = offlineOwner()) {
  if (!owner || owner !== offlineOwner()) return [];
  const db = await database();
  if (!db || owner !== offlineOwner()) return [];
  const stored = new Promise(resolve => {
    const request = db.transaction('mail').objectStore('mail').index('owner').getAll(owner);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve([]);
  });
  const native = globalThis.window?.mailflowNative?.savedMail?.read();
  const [records, nativeMail] = await Promise.all([stored, native?.catch(() => null)]);
  if (owner !== offlineOwner()) return [];
  const merged = new Map(records.map(record => [record.id, record]));
  for (const record of nativeMail?.records ?? []) {
    const earlier = merged.get(record.id);
    merged.set(record.id, { ...earlier, ...record, owner });
  }
  return [...merged.values()];
}

export async function readOfflineBody(id) {
  const owner = offlineOwner();
  if (!owner) return null;
  const db = await database();
  const stored = db && await new Promise(resolve => {
    const request = db.transaction('bodies').objectStore('bodies').get([owner, id]);
    request.onsuccess = () => resolve(request.result?.body);
    request.onerror = () => resolve(null);
  });
  if (owner !== offlineOwner()) return null;
  if (stored) return stored;
  const native = await globalThis.window?.mailflowNative?.savedMail?.read(id);
  return owner === offlineOwner() ? native?.records?.[0]?.body ?? null : null;
}
