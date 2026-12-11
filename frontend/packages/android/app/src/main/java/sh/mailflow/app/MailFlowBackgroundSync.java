package sh.mailflow.app;

import android.content.Context;
import android.os.Build;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.OutOfQuotaPolicy;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import java.util.concurrent.TimeUnit;

public final class MailFlowBackgroundSync {
    private static final String PERIODIC_WORK = "mailflow-background-mail-check";
    private static final String ONE_TIME_WORK = "mailflow-background-mail-check-once";
    private static final String PUSH_WORK = "mailflow-background-mail-push";
    static final String ALERT_MESSAGE_ID = "alertMessageId";

    private MailFlowBackgroundSync() {}

    static void wake(Context context) {
        Constraints constraints = new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(MailFlowBackgroundWorker.class)
            .setConstraints(constraints)
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(PUSH_WORK, ExistingWorkPolicy.APPEND_OR_REPLACE, request);
    }

    static void alert(Context context, String messageId) {
        Constraints constraints = new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
        OneTimeWorkRequest.Builder request = new OneTimeWorkRequest.Builder(MailFlowBackgroundWorker.class)
            .setConstraints(constraints)
            .setInputData(new Data.Builder().putString(ALERT_MESSAGE_ID, messageId).build());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            request.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST);
        }
        WorkManager.getInstance(context).enqueueUniqueWork(PUSH_WORK + ":" + messageId,
            ExistingWorkPolicy.KEEP, request.build());
    }

    public static void schedule(Context context) {
        if (context == null || MailFlowNativePlugin.getSavedHost(context) == null) return;

        Constraints constraints = new Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build();

        PeriodicWorkRequest periodicRequest = new PeriodicWorkRequest.Builder(
            MailFlowBackgroundWorker.class,
            15,
            TimeUnit.MINUTES
        )
            .setConstraints(constraints)
            .build();

        OneTimeWorkRequest oneTimeRequest = new OneTimeWorkRequest.Builder(MailFlowBackgroundWorker.class)
            .setInitialDelay(45, TimeUnit.SECONDS)
            .setConstraints(constraints)
            .build();

        WorkManager workManager = WorkManager.getInstance(context.getApplicationContext());
        workManager.enqueueUniquePeriodicWork(PERIODIC_WORK, ExistingPeriodicWorkPolicy.UPDATE, periodicRequest);
        workManager.enqueueUniqueWork(ONE_TIME_WORK, ExistingWorkPolicy.REPLACE, oneTimeRequest);
    }
}
