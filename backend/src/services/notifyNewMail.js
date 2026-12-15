import { newMailPushPayload } from './inboxRules.js';
import { inboxUnreadTotal } from './notificationReconcile.js';
import { sendPushToUser } from './pushNotifications.js';
import { notifyWebhook } from './webhooks.js';
import { sendAndroidWake } from './androidPush.js';

// Called only for alert-eligible INBOX arrivals. Delivery never blocks mail sync.
export function notifyNewMail({ userId, accountName, alertMessages, alertCount }) {
  const latest = alertMessages[alertMessages.length - 1];
  for (const msg of alertMessages.filter(msg => msg?.id).slice(-10)) {
    sendAndroidWake(userId, msg.id).catch(() => console.warn('Android mail push unavailable'));
  }
  // Each channel starts independently; webhook failures must never delay Web Push.
  notifyWebhook({ userId, accountName, count: alertCount, latest })
    .catch(() => console.warn('Webhook notification unavailable'));
  const basePayload = newMailPushPayload(alertMessages, alertCount);
  // Try to include the total unread count for the home screen badge.
  // If the query fails for any reason, send the push without it so
  // notifications are never silently dropped.
  inboxUnreadTotal(userId).then(unreadCount => {
    sendPushToUser(userId, { ...basePayload, unreadCount })
      .catch(err => console.warn('Push notification error:', err.message));
  }).catch(() => {
    sendPushToUser(userId, basePayload)
      .catch(err => console.warn('Push notification error:', err.message));
  });
}
