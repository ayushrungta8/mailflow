package sh.mailflow.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.webkit.CookieManager;
import androidx.annotation.NonNull;
import com.getcapacitor.JSObject;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import com.google.android.gms.tasks.Tasks;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLSocketFactory;
import org.json.JSONArray;
import org.json.JSONObject;

public class MailFlowBackgroundWorker extends Worker {
    private static final String PREFS_NAME = "mailflow-background-sync";
    private static final String PREF_LAST_UNREAD_TOTAL = "lastUnreadTotal";

    public MailFlowBackgroundWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    static void updateUnreadBaseline(Context context, int unreadTotal) {
        if (context == null) return;
        context.getApplicationContext()
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putInt(PREF_LAST_UNREAD_TOTAL, Math.max(0, unreadTotal))
            .apply();
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        String host = MailFlowNativePlugin.getSavedHost(context);
        if (host == null || host.isEmpty()) return Result.success();
        // The certificate is missing and the user has been told once: no retries until the app is opened.
        if (MailFlowClientCertificate.isMissing(context, host)) return Result.success();

        String cookie = CookieManager.getInstance().getCookie(host);
        if (cookie == null || cookie.trim().isEmpty()) return Result.success();

        try {
            SSLSocketFactory socketFactory = MailFlowClientCertificate.socketFactory(context, host);
            String messageId = getInputData().getString(MailFlowBackgroundSync.ALERT_MESSAGE_ID);
            String scope = MailFlowOfflineMail.scope(context);
            if (messageId != null && scope != null) {
                try {
                    JSONObject message = getJson(host + "/api/mail/messages/" + Uri.encode(messageId), cookie, socketFactory);
                    if (scope.equals(MailFlowOfflineMail.scope(context))) postAlert(context, message, 1);
                } catch (HttpError error) {
                    if (error.status != 401 && error.status != 404 && error.status != 423) throw error;
                }
            }
            boolean pushAlerts = syncOfflineMail(context, host, cookie, socketFactory);
            if (pushAlerts || messageId != null) return Result.success();

            JSONObject counts = getJson(host + "/api/mail/unread-counts", cookie, socketFactory);
            int unreadTotal = counts.optInt("total", 0);

            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            int lastUnreadTotal = prefs.getInt(PREF_LAST_UNREAD_TOTAL, -1);

            if (lastUnreadTotal >= 0 && unreadTotal > lastUnreadTotal) {
                JSONObject latest = getLatestUnreadMessage(host, cookie, socketFactory);
                postAlert(context, latest, unreadTotal - lastUnreadTotal);
            }

            updateUnreadBaseline(context, unreadTotal);
            return Result.success();
        } catch (MailFlowClientCertificate.MissingCertificateException error) {
            MailFlowClientCertificate.reportMissing(context, host);
            return Result.success();
        } catch (Exception ignored) {
            return Result.retry();
        }
    }

    private static void postAlert(Context context, JSONObject message, int delta) throws Exception {
        String title = message.optString("from_name", "");
        if (title.isEmpty()) title = message.optString("from_email", "New mail");
        String fallbackBody = delta == 1 ? "You have new mail." : delta + " new messages";
        String body = message.optString("subject", fallbackBody);
        MailFlowNativePlugin.postNewMailNotification(context,
            title.isEmpty() ? "New mail" : title, body.isEmpty() ? fallbackBody : body,
            message.optString("id", null), message.optString("account_id", null),
            message.optString("folder", "INBOX"), JSObject.fromJSONObject(message));
    }

    private static boolean syncOfflineMail(Context context, String host, String cookie, SSLSocketFactory socketFactory) throws Exception {
        String scope = MailFlowOfflineMail.scope(context);
        if (scope == null) return false;
        MailFlowOfflineMail database = MailFlowOfflineMail.get(context);
        String revision = database.revision(scope);
        JSONObject snapshot;
        try {
            snapshot = getJson(host + "/api/mail/offline-inbox?native=1&since=" + Uri.encode(revision), cookie, socketFactory);
        } catch (HttpError error) {
            // Older MailFlow servers can still use the unread-count notifications.
            if (error.status == 404) return false;
            if (error.status == 401 || error.status == 423) {
                if (scope.equals(MailFlowOfflineMail.scope(context))) database.clear();
                return false;
            }
            throw error;
        }
        JSONArray records = snapshot.optJSONArray("records");
        if (records != null) {
            database.save(context, scope, snapshot.optString("owner"), records,
                snapshot.optBoolean("localPreviewAllowed"), snapshot.optString("revision"));
        }
        if (snapshot.optBoolean("pushConfigured") && !FirebaseApp.getApps(context).isEmpty()) {
            try {
                String token = Tasks.await(FirebaseMessaging.getInstance().getToken(), 8, TimeUnit.SECONDS);
                if (scope.equals(MailFlowOfflineMail.scope(context))) {
                    request(host + "/api/mail/android-push", cookie, socketFactory, new JSONObject().put("token", token));
                    return snapshot.optBoolean("pushAlerts");
                }
            } catch (Exception ignored) {
                // Polling still works if this installation cannot register with Firebase.
            }
        }
        return false;
    }

    private static JSONObject getLatestUnreadMessage(String host, String cookie, SSLSocketFactory socketFactory) throws Exception {
        JSONObject result = getJson(host + "/api/mail/messages?folder=INBOX&limit=1&unreadOnly=true", cookie, socketFactory);
        JSONArray messages = result.optJSONArray("messages");
        if (messages == null || messages.length() == 0) return new JSONObject();
        return messages.optJSONObject(0) == null ? new JSONObject() : messages.optJSONObject(0);
    }

    private static JSONObject getJson(String url, String cookie, SSLSocketFactory socketFactory) throws Exception {
        return request(url, cookie, socketFactory, null);
    }

    private static JSONObject request(String url, String cookie, SSLSocketFactory socketFactory, JSONObject payload) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        MailFlowClientCertificate.use(connection, socketFactory);
        connection.setInstanceFollowRedirects(false);
        connection.setRequestMethod(payload == null ? "GET" : "POST");
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(15000);
        connection.setRequestProperty("Accept", "application/json");
        connection.setRequestProperty("Cookie", cookie);
        connection.setRequestProperty("X-Requested-With", "MailFlow");
        try {
            if (payload != null) {
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                try (java.io.OutputStream output = connection.getOutputStream()) {
                    output.write(payload.toString().getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) throw new HttpError(status);
            if (status == 204) return new JSONObject();
            try (InputStream stream = connection.getInputStream()) {
                return new JSONObject(readAll(stream));
            }
        } finally {
            connection.disconnect();
        }
    }

    private static final class HttpError extends Exception {
        final int status;

        HttpError(int status) {
            super("MailFlow background check failed: HTTP " + status);
            this.status = status;
        }
    }

    private static String readAll(InputStream stream) throws Exception {
        if (stream == null) return "{}";
        StringBuilder result = new StringBuilder();
        BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8));
        String line;
        while ((line = reader.readLine()) != null) result.append(line);
        return result.toString();
    }
}
