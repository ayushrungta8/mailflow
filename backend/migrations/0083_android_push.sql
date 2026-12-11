CREATE TABLE IF NOT EXISTS android_push_devices (
  token text PRIMARY KEY,
  session_id text NOT NULL REFERENCES sessions(sid) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS android_push_devices_session_idx ON android_push_devices (session_id);
