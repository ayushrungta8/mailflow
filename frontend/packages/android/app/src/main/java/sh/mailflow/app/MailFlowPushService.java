package sh.mailflow.app;

import androidx.annotation.NonNull;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

public final class MailFlowPushService extends FirebaseMessagingService {
    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        if ("sync_mail".equals(message.getData().get("type"))) {
            String messageId = message.getData().get("messageId");
            if (messageId != null && messageId.matches("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")) {
                MailFlowBackgroundSync.alert(this, messageId);
            } else {
                MailFlowBackgroundSync.wake(this);
            }
        }
    }

    @Override
    public void onNewToken(@NonNull String token) {
        MailFlowBackgroundSync.wake(this);
    }
}
