export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "initial_auto_skill_schema",
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS repos (
        repo_id TEXT PRIMARY KEY,
        root_path TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ingest_cursors (
        conversation_id TEXT NOT NULL,
        transcript_path TEXT NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0,
        last_step_index INTEGER NOT NULL DEFAULT -1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, transcript_path)
      );

      CREATE TABLE IF NOT EXISTS tool_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        step_idx INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        command_summary TEXT NOT NULL,
        is_error INTEGER NOT NULL DEFAULT 0,
        error_snippet TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS candidates (
        id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        signal_type TEXT NOT NULL,
        recommended_tier TEXT NOT NULL,
        confidence REAL NOT NULL,
        fingerprint TEXT NOT NULL,
        title TEXT NOT NULL,
        problem_summary TEXT NOT NULL,
        error_signature TEXT NOT NULL DEFAULT '',
        resolution_summary TEXT NOT NULL,
        draft_markdown TEXT NOT NULL,
        evidence_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        occurrence_count INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(repo_id, fingerprint)
      );

      CREATE TABLE IF NOT EXISTS lessons (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        repo_id TEXT NOT NULL,
        tier TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        problem TEXT NOT NULL,
        error_signature TEXT NOT NULL DEFAULT '',
        solution TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        tags_text TEXT NOT NULL DEFAULT '',
        target_path TEXT NOT NULL DEFAULT '',
        content_hash TEXT NOT NULL,
        source_candidate_id TEXT NOT NULL DEFAULT '',
        hit_count INTEGER NOT NULL DEFAULT 0,
        last_hit_at TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS lessons_fts USING fts5(
        title,
        problem,
        error_signature,
        solution,
        tags_text,
        content='lessons',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS lessons_ai AFTER INSERT ON lessons BEGIN
        INSERT INTO lessons_fts(rowid, title, problem, error_signature, solution, tags_text)
        VALUES (new.rowid, new.title, new.problem, new.error_signature, new.solution, new.tags_text);
      END;

      CREATE TRIGGER IF NOT EXISTS lessons_ad AFTER DELETE ON lessons BEGIN
        INSERT INTO lessons_fts(lessons_fts, rowid, title, problem, error_signature, solution, tags_text)
        VALUES ('delete', old.rowid, old.title, old.problem, old.error_signature, old.solution, old.tags_text);
      END;

      CREATE TRIGGER IF NOT EXISTS lessons_au AFTER UPDATE ON lessons BEGIN
        INSERT INTO lessons_fts(lessons_fts, rowid, title, problem, error_signature, solution, tags_text)
        VALUES ('delete', old.rowid, old.title, old.problem, old.error_signature, old.solution, old.tags_text);
        INSERT INTO lessons_fts(rowid, title, problem, error_signature, solution, tags_text)
        VALUES (new.rowid, new.title, new.problem, new.error_signature, new.solution, new.tags_text);
      END;

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo_id TEXT NOT NULL,
        action TEXT NOT NULL,
        target_path TEXT NOT NULL DEFAULT '',
        backup_path TEXT NOT NULL DEFAULT '',
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_candidates_repo_status
        ON candidates(repo_id, status);
      CREATE INDEX IF NOT EXISTS idx_lessons_repo_tier_status
        ON lessons(repo_id, tier, status);
      CREATE INDEX IF NOT EXISTS idx_tool_events_conversation_step
        ON tool_events(conversation_id, step_idx);
      CREATE INDEX IF NOT EXISTS idx_tool_events_created_at
        ON tool_events(created_at);
    `,
  },
  {
    version: 2,
    name: "lesson_lineage_and_versioning",
    sql: `
      ALTER TABLE lessons ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE lessons ADD COLUMN superseded_by TEXT NOT NULL DEFAULT '';
      CREATE INDEX IF NOT EXISTS idx_lessons_repo_slug_status
        ON lessons(repo_id, slug, status);
      CREATE INDEX IF NOT EXISTS idx_lessons_superseded_by
        ON lessons(superseded_by);
    `,
  },
];
