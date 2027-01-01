const RETRYABLE_BODY_ERROR = /not found|Command failed|Command canceled|timed out|ECONNRESET|socket hang up|EPIPE/i;
const SYNC_RETRY_DELAY_MS = 2000;
const SYNC_RETRY_WINDOW_MS = 5 * 60 * 1000;

export async function fetchMessageBodyWithRetry(messageId, {
  load,
  remoteImages = false,
  attempts = 2,
  delay = 500,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  isCancelled = () => false,
  onSyncPending,
}) {
  let remainingAttempts = attempts;
  let retryDelay = delay;
  let remainingSyncRetries = Math.ceil(SYNC_RETRY_WINDOW_MS / SYNC_RETRY_DELAY_MS);
  for (;;) {
    try {
      return await load(messageId, remoteImages);
    } catch (error) {
      if (isCancelled()) throw error;
      if (error.code === 'BODY_SYNC_PENDING') {
        onSyncPending?.(error.message);
        if (remainingSyncRetries <= 0) throw error;
        remainingSyncRetries -= 1;
        await wait(SYNC_RETRY_DELAY_MS);
        if (isCancelled()) throw error;
        continue;
      }
      if (!RETRYABLE_BODY_ERROR.test(error.message) || remainingAttempts <= 0) throw error;
      remainingAttempts -= 1;
      await wait(retryDelay);
      retryDelay *= 2;
      if (isCancelled()) throw error;
    }
  }
}
