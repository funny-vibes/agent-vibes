CREATE TABLE IF NOT EXISTS openai_files (
  owner_hash TEXT NOT NULL,
  file_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  purpose TEXT NOT NULL,
  filename TEXT,
  bytes INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, file_id)
);
CREATE INDEX IF NOT EXISTS openai_files_created_at ON openai_files(created_at);
