package sh.mailflow.app;

import androidx.annotation.NonNull;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

public final class MailFlowPushService extends FirebaseMessagingService {
    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        if ("sync_mail".equals(message.getData().get("type"))) MailFlowBackgroundSync.wake(this);
    }

    @Override
    public void onNewToken(@NonNull String token) {
        MailFlowBackgroundSync.wake(this);
    }
}
