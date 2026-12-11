-- no-transaction
ALTER TABLE messages ADD COLUMN IF NOT EXISTS body_synced_at timestamptz;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS body_sync_after timestamptz;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS body_sync_requested_at timestamptz;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_messages_missing_body
  ON messages (account_id, body_sync_requested_at DESC NULLS LAST, date DESC NULLS LAST, id)
  WHERE body_html IS NULL AND body_text IS NULL AND body_synced_at IS NULL AND uid > 0;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_messages_provider_body
  ON messages (account_id, provider_msgid) WHERE provider_msgid IS NOT NULL;
