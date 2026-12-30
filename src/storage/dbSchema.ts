export const VAULT_SCHEMA_VERSION = 1;

export const USERS_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT,
  avatar_url TEXT,
  is_secret INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_secret ON users(is_secret) WHERE is_secret = 1;
`;

export const PRIVACY_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS user_privacy (
  user_id TEXT PRIMARY KEY,
  pseudonym TEXT UNIQUE,
  pseudonym_num INTEGER UNIQUE,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS page_user_overrides (
  page_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (page_id, user_id)
);
CREATE TABLE IF NOT EXISTS namesake_decisions (
  page_id TEXT NOT NULL,
  mention_text TEXT NOT NULL,
  user_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (page_id, mention_text, user_id)
);
CREATE TABLE IF NOT EXISTS database_row_people (
  database_id TEXT NOT NULL,
  row_id TEXT NOT NULL,
  column_key TEXT NOT NULL,
  user_ids_json TEXT NOT NULL,
  PRIMARY KEY (database_id, row_id, column_key)
);
CREATE TABLE IF NOT EXISTS page_authors (
  page_id TEXT PRIMARY KEY,
  created_by_id TEXT,
  last_edited_by_id TEXT
);
CREATE TABLE IF NOT EXISTS finding_boundaries (
  fingerprint TEXT PRIMARY KEY,
  boundary TEXT NOT NULL,
  custom_value TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS privacy_audit_log (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  target_label TEXT NOT NULL,
  detail TEXT NOT NULL,
  revert_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_page_user_overrides_user ON page_user_overrides(user_id);
CREATE INDEX IF NOT EXISTS idx_namesake_decisions_page ON namesake_decisions(page_id);
CREATE INDEX IF NOT EXISTS idx_privacy_audit_created ON privacy_audit_log(created_at DESC);
`;

export const VIEWS_AND_LAYOUT_DDL = `
CREATE TABLE IF NOT EXISTS database_views (
  database_id TEXT NOT NULL REFERENCES databases(id) ON DELETE CASCADE,
  view_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  config_json TEXT NOT NULL,
  PRIMARY KEY (database_id, view_id)
);
CREATE TABLE IF NOT EXISTS page_layouts (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  page_type TEXT NOT NULL DEFAULT 'page',
  is_full_width INTEGER NOT NULL DEFAULT 0
);
`;

export const DATABASE_ROW_FLAGS_DDL = `
CREATE TABLE IF NOT EXISTS database_row_flags (
  database_id TEXT NOT NULL REFERENCES databases(id) ON DELETE CASCADE,
  row_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  has_body_content INTEGER,
  has_discussions INTEGER,
  PRIMARY KEY (database_id, row_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_row_flags_db_page ON database_row_flags(database_id, page_id);
`;

export const COMMENTS_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS page_discussions (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  block_id TEXT,
  context TEXT,
  resolved INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS page_comments (
  id TEXT PRIMARY KEY,
  discussion_id TEXT NOT NULL REFERENCES page_discussions(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  author_id TEXT,
  author_name TEXT,
  markdown TEXT NOT NULL,
  created_at TEXT,
  edited_at TEXT,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_page_discussions_page ON page_discussions(page_id, position);
CREATE INDEX IF NOT EXISTS idx_page_comments_disc ON page_comments(discussion_id, position);
CREATE INDEX IF NOT EXISTS idx_page_comments_page ON page_comments(page_id);
CREATE TABLE IF NOT EXISTS page_comment_sync (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  synced_at TEXT NOT NULL
);
`;

export const PERFORMANCE_INDEXES_DDL = `
CREATE INDEX IF NOT EXISTS idx_databases_page ON databases(page_id) WHERE page_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pages_secret_lock ON pages(secret_lock) WHERE secret_lock != 'none';
CREATE INDEX IF NOT EXISTS idx_page_children_child ON page_children(child_id);
CREATE INDEX IF NOT EXISTS idx_findings_status_created ON secret_findings(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_assets_status_updated ON assets(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_databases_secret_cols ON databases(id) WHERE secret_columns_json != '[]';
CREATE INDEX IF NOT EXISTS idx_rows_db_title ON database_rows(database_id, title);
CREATE INDEX IF NOT EXISTS idx_pages_row_title ON pages(is_database_row, title);
`;

export const VAULT_SCHEMA = `
CREATE TABLE IF NOT EXISTS scopes (
  id TEXT PRIMARY KEY,
  server_name TEXT NOT NULL,
  root_page_id TEXT NOT NULL,
  label TEXT NOT NULL,
  db_depth TEXT NOT NULL DEFAULT 'all',
  db_days INTEGER NOT NULL DEFAULT 30,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pages (
  doc_id INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  scope_id TEXT,
  parent_id TEXT,
  title TEXT NOT NULL,
  is_database_row INTEGER NOT NULL DEFAULT 0,
  database_id TEXT,
  is_favorite INTEGER NOT NULL DEFAULT 0,
  secret_lock TEXT NOT NULL DEFAULT 'none',
  is_notion_locked INTEGER NOT NULL DEFAULT 0,
  agent_hint TEXT NOT NULL DEFAULT '',
  remote_version INTEGER NOT NULL DEFAULT 0,
  remote_created_at TEXT,
  remote_edited_at TEXT,
  created_by TEXT,
  last_edited_by TEXT,
  synced_at TEXT,
  sync_status TEXT NOT NULL DEFAULT 'synced',
  last_error TEXT,
  icon TEXT,
  cover TEXT,
  origin TEXT NOT NULL DEFAULT 'https://www.notion.so',
  position INTEGER NOT NULL DEFAULT 0,
  viewed_at TEXT
);

CREATE TABLE IF NOT EXISTS page_bodies (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  remote_markdown TEXT NOT NULL DEFAULT '',
  remote_block_map TEXT
);

CREATE TABLE IF NOT EXISTS page_local_edits (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  base_markdown TEXT NOT NULL,
  local_markdown TEXT NOT NULL,
  local_blocks_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS page_databases (
  page_id TEXT NOT NULL,
  database_id TEXT NOT NULL,
  block_id TEXT NOT NULL DEFAULT '',
  owner_block_id TEXT NOT NULL DEFAULT '',
  view_ids_json TEXT,
  PRIMARY KEY (page_id, database_id, block_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS page_children (
  parent_id TEXT NOT NULL,
  child_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (parent_id, child_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS databases (
  id TEXT PRIMARY KEY,
  page_id TEXT,
  block_id TEXT,
  view_ids_json TEXT,
  title TEXT NOT NULL,
  schema_json TEXT NOT NULL,
  secret_columns_json TEXT NOT NULL DEFAULT '[]',
  synced_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS database_rows (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES databases(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL,
  title TEXT NOT NULL,
  properties_json TEXT NOT NULL,
  remote_edited_at TEXT,
  synced_at TEXT
);

CREATE TABLE IF NOT EXISTS page_links (
  from_page_id TEXT NOT NULL,
  to_page_id TEXT NOT NULL,
  PRIMARY KEY (from_page_id, to_page_id)
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  block_id TEXT,
  owner_block_id TEXT,
  source_url TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime TEXT,
  ext TEXT,
  sha256 TEXT,
  size_bytes INTEGER,
  is_secret INTEGER NOT NULL DEFAULT 0,
  secret_override TEXT,
  auto_secret_reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  storage_zone TEXT,
  file_name TEXT,
  thumb_name TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS secret_findings (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  preview TEXT NOT NULL,
  secret_value TEXT,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS secret_rules (
  fingerprint TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  preview TEXT NOT NULL,
  secret_value TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS secret_phrases (
  id TEXT PRIMARY KEY,
  page_id TEXT,
  phrase TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS page_revisions (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  remote_version INTEGER NOT NULL DEFAULT 0,
  author TEXT,
  markdown TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hidden_blocks (
  page_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (page_id, block_id)
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  mode TEXT NOT NULL,
  synced_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  diverged_count INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sync_exclusions (
  page_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_meta (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS agent_search_fts USING fts5(
  title,
  body,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);

CREATE INDEX IF NOT EXISTS idx_pages_parent ON pages(parent_id);
CREATE INDEX IF NOT EXISTS idx_pages_tree ON pages(is_database_row, position, title);
CREATE INDEX IF NOT EXISTS idx_pages_status ON pages(sync_status);
CREATE INDEX IF NOT EXISTS idx_pages_db ON pages(database_id) WHERE database_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_page_databases_db ON page_databases(database_id);
CREATE INDEX IF NOT EXISTS idx_rows_db ON database_rows(database_id);
CREATE INDEX IF NOT EXISTS idx_rows_page ON database_rows(page_id);
CREATE INDEX IF NOT EXISTS idx_assets_page ON assets(page_id);
CREATE INDEX IF NOT EXISTS idx_assets_sha256 ON assets(sha256) WHERE sha256 IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_findings_page ON secret_findings(page_id);
CREATE INDEX IF NOT EXISTS idx_findings_fp ON secret_findings(fingerprint);
CREATE INDEX IF NOT EXISTS idx_secret_phrases_page ON secret_phrases(page_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_secret_phrases_unique ON secret_phrases(COALESCE(page_id, ''), phrase);
CREATE INDEX IF NOT EXISTS idx_links_to ON page_links(to_page_id);
CREATE INDEX IF NOT EXISTS idx_revisions_page ON page_revisions(page_id, created_at DESC);
${PERFORMANCE_INDEXES_DDL}
${USERS_TABLE_DDL}
${PRIVACY_TABLES_DDL}
${VIEWS_AND_LAYOUT_DDL}
${COMMENTS_TABLES_DDL}
${DATABASE_ROW_FLAGS_DDL}
`;
