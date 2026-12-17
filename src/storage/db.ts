import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, type Migration } from "./schema.js";

export interface AutoSkillDbHandle {
  db: DatabaseSync;
  close: () => void;
}

function ensureMigrationsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
}

export function applyMigrations(
  db: DatabaseSync,
  migrations: readonly Migration[] = MIGRATIONS,
): number[] {
  ensureMigrationsTable(db);
  const appliedRows = db.prepare("SELECT version FROM schema_migrations").all();
  const applied = new Set<number>(
    appliedRows.map((row) => Number(row.version)).filter((version) => Number.isFinite(version)),
  );
  const newlyApplied: number[] = [];
  const ordered = [...migrations].sort((a, b) => a.version - b.version);

  for (const migration of ordered) {
    if (applied.has(migration.version)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        migration.version,
        new Date().toISOString(),
      );
      db.exec("COMMIT");
      applied.add(migration.version);
      newlyApplied.push(migration.version);
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors so the original migration failure is preserved.
      }
      throw error;
    }
  }
  return newlyApplied;
}

export function openAutoSkillDb(dbPath: string): AutoSkillDbHandle {
  const targetPath = dbPath === ":memory:" || dbPath.startsWith("file:") ? dbPath : resolve(dbPath);
  if (targetPath !== ":memory:" && !targetPath.startsWith("file:")) {
    mkdirSync(dirname(targetPath), { recursive: true });
  }
  const db = new DatabaseSync(targetPath);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 3000;");
    applyMigrations(db);
  } catch (error) {
    try {
      db.close();
    } catch {
      // Ignore close errors while propagating the initialization failure.
    }
    throw error;
  }

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    db.close();
  };
  return { db, close };
}
