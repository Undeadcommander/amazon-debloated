-- Optional Google sync, end-to-end encrypted. One row per Google account, keyed by
-- HMAC-SHA-256(SESSION_PEPPER, "user:" + Google sub), so the raw Google ID is never stored.
-- The server never sees a readable item: `keys` is the account's data key wrapped by the sync passphrase and by the
-- recovery key (see public/crypto.js), and `blob` is the encrypted state envelope { v, keyId, iv, ct }.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  keys TEXT,                               -- NULL until encryption is set up
  key_id TEXT,                             -- keys.keyId, so a save made with a replaced key is refused
  key_rev INTEGER NOT NULL DEFAULT 0,      -- optimistic concurrency for `keys`
  blob TEXT,                               -- NULL until the first save, and again after starting over
  rev INTEGER NOT NULL DEFAULT 0,          -- optimistic concurrency for `blob`; never goes down for a row
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Sessions store only SHA-256 of the cookie token.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);
