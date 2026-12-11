const RETRYABLE_BODY_ERROR = /not found|Command failed|Command canceled|timed out|ECONNRESET|socket hang up|EPIPE/i;

export async function fetchMessageBodyWithRetry(messageId, {
  load,
  remoteImages = false,
  attempts = 2,
  delay = 500,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  isCancelled = () => false,
  onSyncPending,
}) {
  try {
    return await load(messageId, remoteImages);
  } catch (error) {
    const syncing = error.code === 'BODY_SYNC_PENDING';
    if ((!syncing && !RETRYABLE_BODY_ERROR.test(error.message)) || attempts <= 0 || isCancelled()) throw error;
    if (syncing) onSyncPending?.(error.message);
    await wait(syncing ? delay * 10 : delay);
    if (isCancelled()) throw error;
    return fetchMessageBodyWithRetry(messageId, {
      load,
      remoteImages,
      attempts: attempts - 1,
      delay: delay * 2,
      wait,
      isCancelled,
      onSyncPending,
    });
  }
}
