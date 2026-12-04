-- Owner-imported runtime data only; never publishes, pays or grants owner bridge access.
CREATE TABLE IF NOT EXISTS douyinloop_provider_draft_batches (
  namespace TEXT PRIMARY KEY, manifest_hash TEXT NOT NULL, manifest_json TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS douyinloop_provider_drafts (
  namespace TEXT NOT NULL REFERENCES douyinloop_provider_draft_batches(namespace),
  offer_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'imported',
  provider_id TEXT UNIQUE, before_ids_json TEXT, started_at INTEGER, create_nonce TEXT, safe_error TEXT,
  updated_at INTEGER NOT NULL, PRIMARY KEY(namespace,offer_id),
  CHECK(state IN('imported','creating','created','inactive_verified','active_verified','uncertain','conflict'))
);
