package sh.mailflow.app;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.webkit.CookieManager;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import org.json.JSONArray;
import org.json.JSONObject;

final class MailFlowOfflineMail extends SQLiteOpenHelper {
    private static MailFlowOfflineMail instance;

    private MailFlowOfflineMail(Context context) {
        super(context.getApplicationContext(), "offline-mail.db", null, 1);
    }

    static synchronized MailFlowOfflineMail get(Context context) {
        if (instance == null) instance = new MailFlowOfflineMail(context);
        return instance;
    }

    @Override
    public void onCreate(SQLiteDatabase database) {
        database.execSQL("CREATE TABLE mail (scope TEXT NOT NULL, id TEXT NOT NULL, date TEXT, message TEXT, body TEXT, PRIMARY KEY(scope, id))");
        database.execSQL("CREATE INDEX mail_by_date ON mail (scope, date DESC, id DESC)");
        database.execSQL("CREATE TABLE preview (scope TEXT PRIMARY KEY, owner TEXT NOT NULL, allowed INTEGER NOT NULL, revision TEXT)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase database, int oldVersion, int newVersion) {}

    static String scope(Context context) {
        String host = MailFlowNativePlugin.getSavedHost(context);
        if (host == null) return null;
        String cookies = CookieManager.getInstance().getCookie(host);
        if (cookies == null) return null;
        for (String cookie : cookies.split(";")) {
            String value = cookie.trim();
            if (!value.startsWith("connect.sid=") || value.length() <= "connect.sid=".length()) continue;
            try {
                return android.util.Base64.encodeToString(
                    MessageDigest.getInstance("SHA-256").digest((host + "\n" + value).getBytes(StandardCharsets.UTF_8)),
                    android.util.Base64.NO_WRAP
                );
            } catch (Exception ignored) { return null; }
        }
        return null;
    }

    synchronized void save(Context context, String scope, String owner, JSONArray records, Boolean allowPreview, String revision) throws Exception {
        if (scope == null || owner == null || owner.isEmpty() || !scope.equals(scope(context))) return;
        SQLiteDatabase database = getWritableDatabase();
        database.beginTransaction();
        try {
            if (allowPreview != null) {
                database.delete("mail", "scope <> ?", new String[] {scope});
                database.delete("preview", null, null);
                ContentValues preview = new ContentValues();
                preview.put("scope", scope);
                preview.put("owner", owner);
                preview.put("allowed", allowPreview ? 1 : 0);
                preview.put("revision", revision);
                database.insertOrThrow("preview", null, preview);
            } else {
                try (Cursor session = database.query("preview", new String[] {"owner"},
                    "scope = ? AND owner = ?", new String[] {scope, owner}, null, null, null)) {
                    if (!session.moveToFirst()) return;
                }
            }
            for (int index = 0; index < records.length(); index++) {
                JSONObject entry = records.optJSONObject(index);
                if (entry == null) continue;
                JSONObject message = entry.optJSONObject("message");
                JSONObject body = entry.optJSONObject("body");
                String id = message == null ? "" : message.optString("id");
                if (!id.matches("[0-9a-fA-F-]{36}")) continue;
                ContentValues values = new ContentValues();
                values.put("scope", scope);
                values.put("id", id);
                database.insertWithOnConflict("mail", null, values, SQLiteDatabase.CONFLICT_IGNORE);
                values.clear();
                if (message.length() > 1) {
                    values.put("message", message.toString());
                    values.put("date", message.optString("date"));
                }
                if (body != null) values.put("body", body.toString());
                if (values.size() > 0) database.update("mail", values, "scope = ? AND id = ?", new String[] {scope, id});
            }
            database.setTransactionSuccessful();
        } finally {
            database.endTransaction();
        }
    }

    synchronized String revision(String scope) {
        try (Cursor cursor = getReadableDatabase().query("preview", new String[] {"revision"},
            "scope = ?", new String[] {scope}, null, null, null)) {
            return cursor.moveToFirst() && !cursor.isNull(0) ? cursor.getString(0) : "";
        }
    }

    synchronized JSONArray read(Context context, String id, int offset) throws Exception {
        String scope = scope(context);
        JSONArray results = new JSONArray();
        if (scope == null) return results;
        SQLiteDatabase database = getReadableDatabase();
        try (Cursor preview = database.query("preview", new String[] {"scope"}, "scope = ? AND allowed = 1", new String[] {scope}, null, null, null)) {
            if (!preview.moveToFirst()) return results;
        }
        String condition = id == null ? "scope = ? AND message IS NOT NULL" : "scope = ? AND id = ?";
        String[] args = id == null ? new String[] {scope} : new String[] {scope, id};
        try (Cursor rows = database.query("mail", new String[] {"id", "message"}, condition, args,
            null, null, "date DESC, id DESC", id == null ? "100 OFFSET " + offset : "1")) {
            while (rows.moveToNext()) {
                JSONObject entry = new JSONObject().put("id", rows.getString(0));
                if (!rows.isNull(1)) entry.put("message", new JSONObject(rows.getString(1)));
                if (id != null) {
                    String body = readBody(database, scope, id);
                    if (!body.isEmpty()) entry.put("body", new JSONObject(body));
                }
                results.put(entry);
            }
        }
        return results;
    }

    // CursorWindow has a row-size limit. Keep large inline images on disk without relying on
    // a cursor being able to return the whole JSON document as one column.
    private static String readBody(SQLiteDatabase database, String scope, String id) {
        final int chunkSize = 64 * 1024;
        StringBuilder body = new StringBuilder();
        int start = 1;
        while (true) {
            try (Cursor chunk = database.rawQuery(
                "SELECT substr(body, ?, ?) FROM mail WHERE scope = ? AND id = ?",
                new String[] {Integer.toString(start), Integer.toString(chunkSize), scope, id}
            )) {
                if (!chunk.moveToFirst() || chunk.isNull(0)) break;
                String value = chunk.getString(0);
                body.append(value);
                if (value.codePointCount(0, value.length()) < chunkSize) break;
            }
            start += chunkSize;
        }
        return body.toString();
    }

    synchronized void clear() {
        SQLiteDatabase database = getWritableDatabase();
        database.delete("preview", null, null);
        database.delete("mail", null, null);
    }
}
