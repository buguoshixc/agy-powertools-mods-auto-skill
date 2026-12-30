import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { GLOBAL_REPO_ID, TOOL_EVENT_RETENTION_DAYS } from "../shared/constants.js";
import { computeRepoId, normalizeRepoPath, slugify } from "../shared/paths.js";
import {
  computeLessonSimilarity,
  containsCjk,
  extractCjkBigrams,
  tokenizeMixedQuery,
  type SimilarityQueryInput,
} from "../shared/similarity.js";
import type {
  AuditLogInput,
  AuditLogRecord,
  CandidateDraftPatch,
  CandidateInput,
  CandidateRecord,
  CandidateStatus,
  CandidateUpsertOptions,
  CandidateUpsertResult,
  IngestCursor,
  LessonAnalytics,
  LessonInput,
  LessonListOptions,
  LessonRecord,
  LessonSearchOptions,
  LessonSearchResult,
  LessonStatus,
  LessonTier,
  RepoRecord,
  SignalType,
  SimilarLessonMatch,
  StorageStats,
  ToolEventInput,
  ToolEventRecord,
} from "../shared/types.js";

type SqlRow = Record<string, SQLOutputValue>;
type SqlParam = string | number;

const REPO_PRIORITY_BOOST = 1000;
const MATCH_SCORE_BASE = 100;
const BIGRAM_SCORE_BASE = 40;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_CANDIDATE_SCAN = 200;
const DEFAULT_STALE_RULE_DAYS = 14;

const LIKE_FIELDS = [
  { column: "title", weight: 6 },
  { column: "slug", weight: 4 },
  { column: "error_signature", weight: 3 },
  { column: "problem", weight: 2 },
  { column: "tags_text", weight: 2 },
  { column: "solution", weight: 1 },
] as const;

function rowString(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}

function rowNullableString(row: SqlRow, column: string): string | null {
  const value = row[column];
  return typeof value === "string" ? value : null;
}

function rowNumber(row: SqlRow, column: string): number {
  const value = row[column];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") return Number(value);
  return 0;
}

function toIsoTimestamp(value?: Date | string): string {
  if (value === undefined) return new Date().toISOString();
  if (value instanceof Date) return value.toISOString();
  const trimmed = value.trim();
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? trimmed : new Date(parsed).toISOString();
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed JSON is treated as an empty object so reads never throw.
  }
  return {};
}

function parseTags(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((tag): tag is string => typeof tag === "string");
    }
  } catch {
    // Malformed tags JSON is treated as an empty tag list.
  }
  return [];
}

function normalizeTags(tags?: string[]): string[] {
  if (!tags) return [];
  const normalized: string[] = [];
  for (const tag of tags) {
    const trimmed = String(tag).trim();
    if (trimmed && !normalized.includes(trimmed)) normalized.push(trimmed);
  }
  return normalized;
}

function computeContentHash(input: {
  tier: string;
  title: string;
  problem: string;
  errorSignature: string;
  solution: string;
  tags: string[];
  targetPath: string;
}): string {
  const payload = JSON.stringify([
    input.tier,
    input.title,
    input.problem,
    input.errorSignature,
    input.solution,
    input.tags,
    input.targetPath,
  ]);
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(limit)));
}

function tokenizeQuery(query: string): string[] {
  return tokenizeMixedQuery(query, 16);
}

function quoteFtsTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function mapRepoRow(row: SqlRow): RepoRecord {
  return {
    repoId: rowString(row, "repo_id"),
    rootPath: rowString(row, "root_path"),
    displayName: rowString(row, "display_name"),
    lastSeenAt: rowString(row, "last_seen_at"),
  };
}

function mapCursorRow(row: SqlRow): IngestCursor {
  return {
    conversationId: rowString(row, "conversation_id"),
    transcriptPath: rowString(row, "transcript_path"),
    byteOffset: rowNumber(row, "byte_offset"),
    lastStepIndex: rowNumber(row, "last_step_index"),
    updatedAt: rowString(row, "updated_at"),
  };
}

function mapToolEventRow(row: SqlRow): ToolEventRecord {
  return {
    id: rowNumber(row, "id"),
    repoId: rowString(row, "repo_id"),
    conversationId: rowString(row, "conversation_id"),
    stepIdx: rowNumber(row, "step_idx"),
    toolName: rowString(row, "tool_name"),
    commandSummary: rowString(row, "command_summary"),
    isError: rowNumber(row, "is_error") !== 0,
    errorSnippet: rowString(row, "error_snippet"),
    createdAt: rowString(row, "created_at"),
  };
}

function mapCandidateRow(row: SqlRow): CandidateRecord {
  return {
    id: rowString(row, "id"),
    repoId: rowString(row, "repo_id"),
    conversationId: rowString(row, "conversation_id"),
    signalType: rowString(row, "signal_type") as CandidateRecord["signalType"],
    recommendedTier: rowString(row, "recommended_tier") as CandidateRecord["recommendedTier"],
    confidence: rowNumber(row, "confidence"),
    fingerprint: rowString(row, "fingerprint"),
    title: rowString(row, "title"),
    problemSummary: rowString(row, "problem_summary"),
    errorSignature: rowString(row, "error_signature"),
    resolutionSummary: rowString(row, "resolution_summary"),
    draftMarkdown: rowString(row, "draft_markdown"),
    evidence: parseJsonObject(rowString(row, "evidence_json")),
    status: rowString(row, "status") as CandidateStatus,
    occurrenceCount: rowNumber(row, "occurrence_count"),
    createdAt: rowString(row, "created_at"),
    updatedAt: rowString(row, "updated_at"),
  };
}

function mapLessonRow(row: SqlRow): LessonRecord {
  const rawVersion = rowNumber(row, "version");
  return {
    rowid: rowNumber(row, "rowid"),
    id: rowString(row, "id"),
    repoId: rowString(row, "repo_id"),
    tier: rowString(row, "tier") as LessonTier,
    slug: rowString(row, "slug"),
    title: rowString(row, "title"),
    problem: rowString(row, "problem"),
    errorSignature: rowString(row, "error_signature"),
    solution: rowString(row, "solution"),
    tags: parseTags(rowString(row, "tags_json")),
    targetPath: rowString(row, "target_path"),
    contentHash: rowString(row, "content_hash"),
    sourceCandidateId: rowString(row, "source_candidate_id"),
    version: rawVersion >= 1 ? Math.trunc(rawVersion) : 1,
    supersededBy: rowString(row, "superseded_by"),
    hitCount: rowNumber(row, "hit_count"),
    lastHitAt: rowNullableString(row, "last_hit_at"),
    status: rowString(row, "status") as LessonStatus,
    createdAt: rowString(row, "created_at"),
    updatedAt: rowString(row, "updated_at"),
  };
}

function mapAuditLogRow(row: SqlRow): AuditLogRecord {
  return {
    id: rowNumber(row, "id"),
    repoId: rowString(row, "repo_id"),
    action: rowString(row, "action"),
    targetPath: rowString(row, "target_path"),
    backupPath: rowString(row, "backup_path"),
    detail: parseJsonObject(rowString(row, "detail_json")),
    createdAt: rowString(row, "created_at"),
  };
}

interface SearchAccumulator {
  lesson: LessonRecord;
  score: number;
  fts: boolean;
  like: boolean;
}

export interface RevisionSnapshot {
  reposCount: number;
  reposLastSeen: string;
  candidatesCount: number;
  pendingCandidates: number;
  candidatesUpdatedAt: string;
  candidatesOccurrenceSum: number;
  lessonsCount: number;
  activeLessons: number;
  lessonsMaxRowid: number;
  lessonsUpdatedAt: string;
  lessonsHitSum: number;
  auditCount: number;
  auditMaxId: number;
  toolEventsCount: number;
  toolEventsMaxId: number;
}

export class AutoSkillRepository {
  constructor(private readonly db: DatabaseSync) {}

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors so the original failure is preserved.
      }
      throw error;
    }
  }

  private countRows(sql: string, params: SqlParam[] = []): number {
    const row = this.db.prepare(sql).get(...params);
    return row ? rowNumber(row, "c") : 0;
  }

  upsertRepo(input: {
    repoId?: string;
    rootPath: string;
    displayName?: string;
    lastSeenAt?: string;
  }): RepoRecord {
    const rootPath = normalizeRepoPath(input.rootPath);
    const repoId = input.repoId?.trim() || computeRepoId(rootPath);
    const displayName = input.displayName?.trim() || basename(rootPath) || repoId;
    const lastSeenAt = toIsoTimestamp(input.lastSeenAt);
    this.db
      .prepare(
        `INSERT INTO repos (repo_id, root_path, display_name, last_seen_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(repo_id) DO UPDATE SET
           root_path = excluded.root_path,
           display_name = excluded.display_name,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(repoId, rootPath, displayName, lastSeenAt);
    return this.getRepo(repoId)!;
  }

  getRepo(repoId: string): RepoRecord | null {
    const row = this.db.prepare("SELECT * FROM repos WHERE repo_id = ?").get(repoId);
    return row ? mapRepoRow(row) : null;
  }

  getRepoByRootPath(rootPath: string): RepoRecord | null {
    const normalized = normalizeRepoPath(rootPath);
    const row = this.db.prepare("SELECT * FROM repos WHERE root_path = ?").get(normalized);
    return row ? mapRepoRow(row) : null;
  }

  listRepos(): RepoRecord[] {
    return this.db
      .prepare("SELECT * FROM repos ORDER BY last_seen_at DESC, repo_id ASC")
      .all()
      .map(mapRepoRow);
  }

  touchRepo(repoId: string, lastSeenAt?: string): boolean {
    const result = this.db
      .prepare("UPDATE repos SET last_seen_at = ? WHERE repo_id = ?")
      .run(toIsoTimestamp(lastSeenAt), repoId);
    return Number(result.changes) > 0;
  }

  upsertCursor(input: {
    conversationId: string;
    transcriptPath: string;
    byteOffset?: number;
    lastStepIndex?: number;
    updatedAt?: string;
  }): IngestCursor {
    const updatedAt = toIsoTimestamp(input.updatedAt);
    this.db
      .prepare(
        `INSERT INTO ingest_cursors
           (conversation_id, transcript_path, byte_offset, last_step_index, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id, transcript_path) DO UPDATE SET
           byte_offset = excluded.byte_offset,
           last_step_index = excluded.last_step_index,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.conversationId,
        input.transcriptPath,
        Math.max(0, Math.trunc(input.byteOffset ?? 0)),
        Math.trunc(input.lastStepIndex ?? -1),
        updatedAt,
      );
    return this.getCursor(input.conversationId, input.transcriptPath)!;
  }

  getCursor(conversationId: string, transcriptPath: string): IngestCursor | null {
    const row = this.db
      .prepare(
        "SELECT * FROM ingest_cursors WHERE conversation_id = ? AND transcript_path = ?",
      )
      .get(conversationId, transcriptPath);
    return row ? mapCursorRow(row) : null;
  }

  insertToolEvent(input: ToolEventInput): ToolEventRecord {
    const createdAt = toIsoTimestamp(input.createdAt);
    const result = this.db
      .prepare(
        `INSERT INTO tool_events
           (repo_id, conversation_id, step_idx, tool_name, command_summary, is_error, error_snippet, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.repoId,
        input.conversationId,
        Math.trunc(input.stepIdx),
        input.toolName,
        input.commandSummary,
        input.isError ? 1 : 0,
        input.errorSnippet ?? "",
        createdAt,
      );
    const id = Number(result.lastInsertRowid);
    const row = this.db.prepare("SELECT * FROM tool_events WHERE id = ?").get(id);
    if (!row) throw new Error("Failed to read inserted tool event");
    return mapToolEventRow(row);
  }

  listToolEvents(filter: {
    conversationId?: string;
    repoId?: string;
    limit?: number;
    order?: "asc" | "desc";
  } = {}): ToolEventRecord[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (filter.conversationId) {
      where.push("conversation_id = ?");
      params.push(filter.conversationId);
    }
    if (filter.repoId) {
      where.push("repo_id = ?");
      params.push(filter.repoId);
    }
    const limit = clampLimit(filter.limit, 200, 1000);
    const direction = filter.order === "desc" ? "DESC" : "ASC";
    const whereSql = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
    params.push(limit);
    return this.db
      .prepare(`SELECT * FROM tool_events${whereSql} ORDER BY id ${direction} LIMIT ?`)
      .all(...params)
      .map(mapToolEventRow);
  }

  pruneToolEvents(
    retentionDays: number = TOOL_EVENT_RETENTION_DAYS,
    referenceTime: Date | string = new Date(),
  ): number {
    const days = Number.isFinite(retentionDays)
      ? Math.max(0, retentionDays)
      : TOOL_EVENT_RETENTION_DAYS;
    const referenceMs =
      referenceTime instanceof Date ? referenceTime.getTime() : Date.parse(referenceTime);
    const baseMs = Number.isNaN(referenceMs) ? Date.now() : referenceMs;
    const cutoff = new Date(baseMs - days * 86_400_000).toISOString();
    const result = this.db.prepare("DELETE FROM tool_events WHERE created_at < ?").run(cutoff);
    return Number(result.changes);
  }

  upsertCandidate(
    input: CandidateInput,
    options: CandidateUpsertOptions = {},
  ): CandidateUpsertResult {
    const now = toIsoTimestamp(options.now);
    const cooldownMs = Math.max(0, options.cooldownHours ?? 0) * 3_600_000;
    const errorSignature = input.errorSignature ?? "";
    const evidenceJson = JSON.stringify(input.evidence ?? {});

    return this.transaction(() => {
      const existing = this.findCandidateByFingerprint(input.repoId, input.fingerprint);
      if (!existing) {
        const id = `cand_${randomUUID()}`;
        this.db
          .prepare(
            `INSERT INTO candidates
               (id, repo_id, conversation_id, signal_type, recommended_tier, confidence, fingerprint,
                title, problem_summary, error_signature, resolution_summary, draft_markdown,
                evidence_json, status, occurrence_count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?)`,
          )
          .run(
            id,
            input.repoId,
            input.conversationId,
            input.signalType,
            input.recommendedTier,
            input.confidence,
            input.fingerprint,
            input.title,
            input.problemSummary,
            errorSignature,
            input.resolutionSummary,
            input.draftMarkdown,
            evidenceJson,
            now,
            now,
          );
        return { candidate: this.getCandidate(id)!, created: true, suppressed: false };
      }

      const nextCount = existing.occurrenceCount + 1;
      if (existing.status !== "pending") {
        this.db
          .prepare(
            "UPDATE candidates SET occurrence_count = ?, updated_at = ? WHERE id = ?",
          )
          .run(nextCount, now, existing.id);
        return {
          candidate: this.getCandidate(existing.id)!,
          created: false,
          suppressed: true,
        };
      }

      const elapsedMs = Date.parse(now) - Date.parse(existing.updatedAt);
      const withinCooldown =
        cooldownMs > 0 && Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < cooldownMs;
      if (withinCooldown) {
        this.db
          .prepare(
            "UPDATE candidates SET occurrence_count = ?, updated_at = ? WHERE id = ?",
          )
          .run(nextCount, now, existing.id);
      } else {
        this.db
          .prepare(
            `UPDATE candidates SET
               conversation_id = ?,
               signal_type = ?,
               recommended_tier = ?,
               confidence = ?,
               title = ?,
               problem_summary = ?,
               error_signature = ?,
               resolution_summary = ?,
               draft_markdown = ?,
               evidence_json = ?,
               occurrence_count = ?,
               updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.conversationId,
            input.signalType,
            input.recommendedTier,
            input.confidence,
            input.title,
            input.problemSummary,
            errorSignature,
            input.resolutionSummary,
            input.draftMarkdown,
            input.evidence !== undefined ? evidenceJson : JSON.stringify(existing.evidence),
            nextCount,
            now,
            existing.id,
          );
      }
      return { candidate: this.getCandidate(existing.id)!, created: false, suppressed: false };
    });
  }

  getCandidate(id: string): CandidateRecord | null {
    const row = this.db.prepare("SELECT * FROM candidates WHERE id = ?").get(id);
    return row ? mapCandidateRow(row) : null;
  }

  findCandidateByFingerprint(repoId: string, fingerprint: string): CandidateRecord | null {
    const row = this.db
      .prepare("SELECT * FROM candidates WHERE repo_id = ? AND fingerprint = ?")
      .get(repoId, fingerprint);
    return row ? mapCandidateRow(row) : null;
  }

  listCandidates(filter: {
    repoId?: string;
    status?: CandidateStatus;
    conversationId?: string;
    limit?: number;
  } = {}): CandidateRecord[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (filter.repoId) {
      where.push("repo_id = ?");
      params.push(filter.repoId);
    }
    if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.conversationId) {
      where.push("conversation_id = ?");
      params.push(filter.conversationId);
    }
    const limit = clampLimit(filter.limit, 100, 1000);
    const whereSql = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
    params.push(limit);
    return this.db
      .prepare(`SELECT * FROM candidates${whereSql} ORDER BY updated_at DESC, id ASC LIMIT ?`)
      .all(...params)
      .map(mapCandidateRow);
  }

  countCandidatesByConversation(repoId: string, conversationId: string): number {
    return this.countRows(
      "SELECT COUNT(*) AS c FROM candidates WHERE repo_id = ? AND conversation_id = ?",
      [repoId, conversationId],
    );
  }

  updateCandidateStatus(id: string, status: CandidateStatus): CandidateRecord | null {
    const result = this.db
      .prepare("UPDATE candidates SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, toIsoTimestamp(), id);
    if (Number(result.changes) === 0) return null;
    return this.getCandidate(id);
  }

  updateCandidateDraft(id: string, patch: CandidateDraftPatch): CandidateRecord | null {
    const existing = this.getCandidate(id);
    if (!existing) return null;
    const assignments: string[] = [];
    const params: SqlParam[] = [];
    const setText = (column: string, value: string) => {
      assignments.push(`${column} = ?`);
      params.push(value);
    };
    if (patch.title !== undefined) setText("title", patch.title);
    if (patch.problemSummary !== undefined) setText("problem_summary", patch.problemSummary);
    if (patch.errorSignature !== undefined) setText("error_signature", patch.errorSignature);
    if (patch.resolutionSummary !== undefined) {
      setText("resolution_summary", patch.resolutionSummary);
    }
    if (patch.draftMarkdown !== undefined) setText("draft_markdown", patch.draftMarkdown);
    if (patch.recommendedTier !== undefined) {
      setText("recommended_tier", patch.recommendedTier);
    }
    if (patch.confidence !== undefined) {
      assignments.push("confidence = ?");
      params.push(patch.confidence);
    }
    if (patch.evidence !== undefined) {
      setText("evidence_json", JSON.stringify(patch.evidence));
    }
    if (assignments.length === 0) return existing;
    assignments.push("updated_at = ?");
    params.push(toIsoTimestamp());
    params.push(id);
    this.db
      .prepare(`UPDATE candidates SET ${assignments.join(", ")} WHERE id = ?`)
      .run(...params);
    return this.getCandidate(id);
  }

  deleteCandidate(id: string): boolean {
    const result = this.db.prepare("DELETE FROM candidates WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  insertLesson(input: LessonInput): LessonRecord {
    const now = toIsoTimestamp();
    const id = input.id?.trim() || `lesson_${randomUUID()}`;
    const slug = input.slug?.trim() || slugify(input.title);
    const errorSignature = input.errorSignature ?? "";
    const tags = normalizeTags(input.tags);
    const targetPath = input.targetPath ?? "";
    const status = input.status ?? "active";
    const version =
      typeof input.version === "number" && Number.isFinite(input.version) && input.version >= 1
        ? Math.trunc(input.version)
        : 1;
    const supersededBy = input.supersededBy?.trim() ?? "";
    const contentHash = computeContentHash({
      tier: input.tier,
      title: input.title,
      problem: input.problem,
      errorSignature,
      solution: input.solution,
      tags,
      targetPath,
    });
    this.db
      .prepare(
        `INSERT INTO lessons
           (id, repo_id, tier, slug, title, problem, error_signature, solution,
            tags_json, tags_text, target_path, content_hash, source_candidate_id,
            version, superseded_by, hit_count, last_hit_at, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        input.repoId,
        input.tier,
        slug,
        input.title,
        input.problem,
        errorSignature,
        input.solution,
        JSON.stringify(tags),
        tags.join(" "),
        targetPath,
        contentHash,
        input.sourceCandidateId ?? "",
        version,
        supersededBy,
        status,
        now,
        now,
      );
    return this.getLesson(id)!;
  }

  getLesson(id: string): LessonRecord | null {
    const row = this.db.prepare("SELECT * FROM lessons WHERE id = ?").get(id);
    return row ? mapLessonRow(row) : null;
  }

  getLessonBySlug(repoId: string, slug: string): LessonRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM lessons WHERE repo_id = ? AND slug = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1",
      )
      .get(repoId, slug);
    return row ? mapLessonRow(row) : null;
  }

  findActiveLessonsBySlug(repoId: string, slug: string, tier?: LessonTier): LessonRecord[] {
    if (tier) {
      return this.db
        .prepare(
          "SELECT * FROM lessons WHERE repo_id = ? AND slug = ? AND tier = ? AND status = 'active' ORDER BY version DESC, updated_at DESC, rowid DESC",
        )
        .all(repoId, slug, tier)
        .map(mapLessonRow);
    }
    return this.db
      .prepare(
        "SELECT * FROM lessons WHERE repo_id = ? AND slug = ? AND status = 'active' ORDER BY version DESC, updated_at DESC, rowid DESC",
      )
      .all(repoId, slug)
      .map(mapLessonRow);
  }

  findLessonByContentHash(repoId: string, contentHash: string): LessonRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM lessons WHERE repo_id = ? AND content_hash = ? AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 1",
      )
      .get(repoId, contentHash);
    return row ? mapLessonRow(row) : null;
  }

  supersedeLesson(oldLessonId: string, newLessonId: string): LessonRecord | null {
    if (!oldLessonId || !newLessonId || oldLessonId === newLessonId) return null;
    const result = this.db
      .prepare(
        "UPDATE lessons SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?",
      )
      .run(newLessonId, toIsoTimestamp(), oldLessonId);
    if (Number(result.changes) === 0) return null;
    return this.getLesson(oldLessonId);
  }

  getLessonHistory(lessonId: string): LessonRecord[] {
    const pivot = this.getLesson(lessonId);
    if (!pivot) return [];
    const visited = new Set<string>([pivot.id]);

    // Walk backward to predecessors that were superseded by the current node.
    const predecessors: LessonRecord[] = [];
    let currentId = pivot.id;
    for (let depth = 0; depth < 50; depth += 1) {
      const prevRow = this.db
        .prepare(
          "SELECT * FROM lessons WHERE superseded_by = ? ORDER BY version DESC, rowid DESC LIMIT 1",
        )
        .get(currentId);
      if (!prevRow) break;
      const prev = mapLessonRow(prevRow);
      if (visited.has(prev.id)) break;
      visited.add(prev.id);
      predecessors.unshift(prev);
      currentId = prev.id;
    }

    // Walk forward along superseded_by links.
    const successors: LessonRecord[] = [];
    let nextId = pivot.supersededBy;
    for (let depth = 0; depth < 50 && nextId; depth += 1) {
      if (visited.has(nextId)) break;
      const next = this.getLesson(nextId);
      if (!next) break;
      visited.add(next.id);
      successors.push(next);
      nextId = next.supersededBy;
    }

    return [...predecessors, pivot, ...successors];
  }

  updateLesson(
    id: string,
    patch: Partial<Omit<LessonInput, "id" | "repoId">>,
  ): LessonRecord | null {
    const existing = this.getLesson(id);
    if (!existing) return null;
    const assignments: string[] = [];
    const params: SqlParam[] = [];
    const setText = (column: string, value: string) => {
      assignments.push(`${column} = ?`);
      params.push(value);
    };

    let contentChanged = false;
    if (patch.tier !== undefined) {
      setText("tier", patch.tier);
      contentChanged = true;
    }
    if (patch.slug !== undefined) setText("slug", patch.slug.trim() || existing.slug);
    if (patch.title !== undefined) {
      setText("title", patch.title);
      contentChanged = true;
    }
    if (patch.problem !== undefined) {
      setText("problem", patch.problem);
      contentChanged = true;
    }
    if (patch.errorSignature !== undefined) {
      setText("error_signature", patch.errorSignature);
      contentChanged = true;
    }
    if (patch.solution !== undefined) {
      setText("solution", patch.solution);
      contentChanged = true;
    }
    let nextTags = existing.tags;
    if (patch.tags !== undefined) {
      nextTags = normalizeTags(patch.tags);
      setText("tags_json", JSON.stringify(nextTags));
      setText("tags_text", nextTags.join(" "));
      contentChanged = true;
    }
    if (patch.targetPath !== undefined) {
      setText("target_path", patch.targetPath);
      contentChanged = true;
    }
    if (patch.sourceCandidateId !== undefined) {
      setText("source_candidate_id", patch.sourceCandidateId);
    }
    if (patch.version !== undefined && Number.isFinite(patch.version) && patch.version >= 1) {
      assignments.push("version = ?");
      params.push(Math.trunc(patch.version));
    }
    if (patch.supersededBy !== undefined) {
      setText("superseded_by", patch.supersededBy);
    }
    if (patch.status !== undefined) setText("status", patch.status);

    if (assignments.length === 0) return existing;
    if (contentChanged) {
      const nextHash = computeContentHash({
        tier: patch.tier ?? existing.tier,
        title: patch.title ?? existing.title,
        problem: patch.problem ?? existing.problem,
        errorSignature: patch.errorSignature ?? existing.errorSignature,
        solution: patch.solution ?? existing.solution,
        tags: nextTags,
        targetPath: patch.targetPath ?? existing.targetPath,
      });
      setText("content_hash", nextHash);
    }
    assignments.push("updated_at = ?");
    params.push(toIsoTimestamp());
    params.push(id);
    this.db.prepare(`UPDATE lessons SET ${assignments.join(", ")} WHERE id = ?`).run(...params);
    return this.getLesson(id);
  }

  setLessonStatus(id: string, status: LessonStatus): LessonRecord | null {
    return this.updateLesson(id, { status });
  }

  deleteLesson(id: string): boolean {
    const result = this.db.prepare("DELETE FROM lessons WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  private appendRepoFilter(
    where: string[],
    params: SqlParam[],
    repoId: string | undefined,
    includeGlobal: boolean,
    alias: string,
  ): void {
    if (!repoId) return;
    if (repoId === GLOBAL_REPO_ID) {
      where.push(`${alias}.repo_id = ?`);
      params.push(GLOBAL_REPO_ID);
      return;
    }
    if (includeGlobal) {
      where.push(`${alias}.repo_id IN (?, ?)`);
      params.push(repoId, GLOBAL_REPO_ID);
    } else {
      where.push(`${alias}.repo_id = ?`);
      params.push(repoId);
    }
  }

  private repoBoost(lesson: LessonRecord, repoId: string | undefined): number {
    if (!repoId || repoId === GLOBAL_REPO_ID) return 0;
    return lesson.repoId === repoId ? REPO_PRIORITY_BOOST : 0;
  }

  private queryFts(
    ftsQuery: string,
    status: LessonStatus | "all",
    tier: LessonTier | undefined,
    repoId: string | undefined,
    includeGlobal: boolean,
  ): SqlRow[] {
    const where = ["lessons_fts MATCH ?"];
    const params: SqlParam[] = [ftsQuery];
    if (status !== "all") {
      where.push("l.status = ?");
      params.push(status);
    }
    if (tier) {
      where.push("l.tier = ?");
      params.push(tier);
    }
    this.appendRepoFilter(where, params, repoId, includeGlobal, "l");
    const sql = `
      SELECT l.*, bm25(lessons_fts) AS bm25_score
      FROM lessons_fts
      JOIN lessons l ON l.rowid = lessons_fts.rowid
      WHERE ${where.join(" AND ")}
      ORDER BY bm25(lessons_fts) ASC
      LIMIT ${MAX_CANDIDATE_SCAN}
    `;
    return this.db.prepare(sql).all(...params);
  }

  private queryLike(
    tokens: string[],
    status: LessonStatus | "all",
    tier: LessonTier | undefined,
    repoId: string | undefined,
    includeGlobal: boolean,
  ): SqlRow[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (status !== "all") {
      where.push("l.status = ?");
      params.push(status);
    }
    if (tier) {
      where.push("l.tier = ?");
      params.push(tier);
    }
    this.appendRepoFilter(where, params, repoId, includeGlobal, "l");
    for (const token of tokens) {
      const pattern = `%${escapeLikePattern(token.toLowerCase())}%`;
      const fieldClauses: string[] = [];
      for (const field of LIKE_FIELDS) {
        fieldClauses.push(`LOWER(l.${field.column}) LIKE ? ESCAPE '\\'`);
        params.push(pattern);
      }
      where.push(`(${fieldClauses.join(" OR ")})`);
    }
    const whereSql = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
    const sql = `
      SELECT l.*
      FROM lessons l
      ${whereSql}
      ORDER BY l.updated_at DESC, l.rowid DESC
      LIMIT ${MAX_CANDIDATE_SCAN}
    `;
    return this.db.prepare(sql).all(...params);
  }

  private queryBigramLike(
    terms: string[],
    status: LessonStatus | "all",
    tier: LessonTier | undefined,
    repoId: string | undefined,
    includeGlobal: boolean,
  ): SqlRow[] {
    if (terms.length === 0) return [];
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (status !== "all") {
      where.push("l.status = ?");
      params.push(status);
    }
    if (tier) {
      where.push("l.tier = ?");
      params.push(tier);
    }
    this.appendRepoFilter(where, params, repoId, includeGlobal, "l");

    const termClauses: string[] = [];
    for (const term of terms.slice(0, 16)) {
      const pattern = `%${escapeLikePattern(term.toLowerCase())}%`;
      const fieldClauses: string[] = [];
      for (const field of LIKE_FIELDS) {
        fieldClauses.push(`LOWER(l.${field.column}) LIKE ? ESCAPE '\\'`);
        params.push(pattern);
      }
      termClauses.push(`(${fieldClauses.join(" OR ")})`);
    }
    where.push(`(${termClauses.join(" OR ")})`);
    const sql = `
      SELECT l.*
      FROM lessons l
      WHERE ${where.join(" AND ")}
      ORDER BY l.updated_at DESC, l.rowid DESC
      LIMIT ${MAX_CANDIDATE_SCAN}
    `;
    return this.db.prepare(sql).all(...params);
  }

  private computeLikeScore(lesson: LessonRecord, tokens: string[]): number {
    let score = 0;
    const title = lesson.title.toLowerCase();
    const slug = lesson.slug.toLowerCase();
    const errorSignature = lesson.errorSignature.toLowerCase();
    const problem = lesson.problem.toLowerCase();
    const tagsText = lesson.tags.join(" ").toLowerCase();
    const solution = lesson.solution.toLowerCase();
    for (const token of tokens) {
      const needle = token.toLowerCase();
      if (title.includes(needle)) score += 6;
      if (slug.includes(needle)) score += 4;
      if (errorSignature.includes(needle)) score += 3;
      if (problem.includes(needle)) score += 2;
      if (tagsText.includes(needle)) score += 2;
      if (solution.includes(needle)) score += 1;
    }
    return score;
  }

  private computeBigramMatch(
    lesson: LessonRecord,
    cjkBigrams: string[],
    nonCjkTokens: string[],
  ): { score: number; matchedCjk: number; coverage: number } {
    const title = lesson.title.toLowerCase();
    const slug = lesson.slug.toLowerCase();
    const errorSignature = lesson.errorSignature.toLowerCase();
    const problem = lesson.problem.toLowerCase();
    const tagsText = lesson.tags.join(" ").toLowerCase();
    const solution = lesson.solution.toLowerCase();

    let rawScore = 0;
    let matchedCjk = 0;
    let matchedNonCjk = 0;

    const scoreNeedle = (needle: string): number => {
      let s = 0;
      if (title.includes(needle)) s += 5;
      if (slug.includes(needle)) s += 3;
      if (errorSignature.includes(needle)) s += 3;
      if (problem.includes(needle)) s += 2;
      if (tagsText.includes(needle)) s += 2;
      if (solution.includes(needle)) s += 1;
      return s;
    };

    for (const gram of cjkBigrams) {
      const s = scoreNeedle(gram.toLowerCase());
      if (s > 0) {
        matchedCjk += 1;
        rawScore += s;
      }
    }
    for (const token of nonCjkTokens) {
      const s = scoreNeedle(token.toLowerCase());
      if (s > 0) {
        matchedNonCjk += 1;
        rawScore += s * 1.25;
      }
    }

    const totalTerms = cjkBigrams.length + nonCjkTokens.length;
    const coverage = totalTerms > 0 ? (matchedCjk + matchedNonCjk) / totalTerms : 0;
    return {
      score: rawScore * coverage,
      matchedCjk,
      coverage,
    };
  }

  private hitBoost(lesson: LessonRecord): number {
    if (!lesson.hitCount || lesson.hitCount <= 0) return 0;
    return Math.min(2, Math.log1p(lesson.hitCount) * 0.5);
  }

  searchLessons(query: string, options: LessonSearchOptions = {}): LessonSearchResult[] {
    const tokens = tokenizeQuery(query);
    if (tokens.length === 0) return [];
    const status = options.status ?? "active";
    const limit = clampLimit(options.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
    const includeGlobal = options.includeGlobal !== false;
    const hasCjk = tokens.some(containsCjk);
    const ftsTokens = hasCjk ? tokens.filter((token) => !containsCjk(token)) : tokens;
    const merged = new Map<string, SearchAccumulator>();

    if (ftsTokens.length > 0) {
      const ftsQuery = ftsTokens.map(quoteFtsTerm).join(" ");
      try {
        const rows = this.queryFts(
          ftsQuery,
          status,
          options.tier,
          options.repoId,
          includeGlobal,
        );
        for (const row of rows) {
          const lesson = mapLessonRow(row);
          const relevance = Math.max(0, -rowNumber(row, "bm25_score"));
          const score =
            MATCH_SCORE_BASE +
            relevance +
            this.hitBoost(lesson) +
            this.repoBoost(lesson, options.repoId);
          merged.set(lesson.id, { lesson, score, fts: true, like: false });
        }
      } catch {
        // Any FTS syntax failure falls through to the substring fallback below.
      }
    }

    let exactLikeCount = 0;
    if (hasCjk || merged.size === 0) {
      try {
        const rows = this.queryLike(
          tokens,
          status,
          options.tier,
          options.repoId,
          includeGlobal,
        );
        exactLikeCount = rows.length;
        for (const row of rows) {
          const lesson = mapLessonRow(row);
          const score =
            MATCH_SCORE_BASE +
            this.computeLikeScore(lesson, tokens) +
            this.hitBoost(lesson) +
            this.repoBoost(lesson, options.repoId);
          const existing = merged.get(lesson.id);
          if (existing) {
            existing.like = true;
            existing.score = Math.max(existing.score, score) + 10;
          } else {
            merged.set(lesson.id, { lesson, score, fts: false, like: true });
          }
        }
      } catch {
        // Ignore LIKE fallback failures and return whatever FTS produced.
      }
    }

    // CJK bigram fallback: handles paraphrased or non-contiguous CJK phrasing
    // (e.g. "Windows卸载目录占用" matching "Windows 卸载时目录被进程占用").
    if (hasCjk && exactLikeCount < limit) {
      const cjkText = tokens.filter(containsCjk).join(" ");
      const cjkBigrams = extractCjkBigrams(cjkText, 16);
      if (cjkBigrams.length > 0) {
        try {
          const rows = this.queryBigramLike(
            [...cjkBigrams, ...ftsTokens],
            status,
            options.tier,
            options.repoId,
            includeGlobal,
          );
          for (const row of rows) {
            const lesson = mapLessonRow(row);
            const match = this.computeBigramMatch(lesson, cjkBigrams, ftsTokens);
            if (match.matchedCjk === 0 || match.coverage < 0.35) continue;
            const score =
              BIGRAM_SCORE_BASE +
              match.score +
              this.hitBoost(lesson) +
              this.repoBoost(lesson, options.repoId);
            const existing = merged.get(lesson.id);
            if (existing) {
              existing.like = true;
              // Boost an FTS match that also matches CJK bigrams so mixed queries rank higher.
              existing.score = existing.fts
                ? existing.score + match.score + 15
                : Math.max(existing.score, score);
            } else {
              merged.set(lesson.id, { lesson, score, fts: false, like: true });
            }
          }
        } catch {
          // Ignore bigram fallback errors.
        }
      }
    }

    if (merged.size === 0) return [];
    const ordered = [...merged.values()]
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const updatedCompare = b.lesson.updatedAt.localeCompare(a.lesson.updatedAt);
        if (updatedCompare !== 0) return updatedCompare;
        return a.lesson.id.localeCompare(b.lesson.id);
      })
      .slice(0, limit);

    const hitAt = toIsoTimestamp();
    if (options.recordHits !== false) {
      this.transaction(() => {
        const statement = this.db.prepare(
          "UPDATE lessons SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?",
        );
        for (const entry of ordered) {
          statement.run(hitAt, entry.lesson.id);
          entry.lesson.hitCount += 1;
          entry.lesson.lastHitAt = hitAt;
        }
      });
    }

    return ordered.map((entry): LessonSearchResult => {
      const matchType: LessonSearchResult["matchType"] =
        entry.fts && entry.like ? "fts+like" : entry.fts ? "fts" : "like";
      return {
        ...entry.lesson,
        score: entry.score,
        matchType,
      };
    });
  }

  findSimilarLessons(
    query: SimilarityQueryInput,
    options: {
      repoId?: string;
      tier?: LessonTier;
      includeGlobal?: boolean;
      excludeLessonId?: string;
      minSimilarity?: number;
      limit?: number;
    } = {},
  ): SimilarLessonMatch[] {
    const minSimilarity =
      typeof options.minSimilarity === "number" && Number.isFinite(options.minSimilarity)
        ? Math.max(0, Math.min(1, options.minSimilarity))
        : 0.28;
    const limit = clampLimit(options.limit, 3, 20);
    const pool = this.listLessons({
      repoId: options.repoId,
      tier: options.tier,
      status: "active",
      includeGlobal: options.includeGlobal !== false,
      limit: MAX_CANDIDATE_SCAN,
    });
    const matches: SimilarLessonMatch[] = [];
    for (const lesson of pool) {
      if (options.excludeLessonId && lesson.id === options.excludeLessonId) continue;
      const scored = computeLessonSimilarity(query, lesson);
      if (scored.similarity >= minSimilarity) {
        matches.push({
          lesson,
          similarity: scored.similarity,
          reason: scored.reason,
        });
      }
    }
    matches.sort((a, b) => {
      const sameRepoA = options.repoId && a.lesson.repoId === options.repoId ? 0.05 : 0;
      const sameRepoB = options.repoId && b.lesson.repoId === options.repoId ? 0.05 : 0;
      const scoreDiff = b.similarity + sameRepoB - (a.similarity + sameRepoA);
      if (Math.abs(scoreDiff) > 1e-6) return scoreDiff;
      return b.lesson.updatedAt.localeCompare(a.lesson.updatedAt);
    });
    return matches.slice(0, limit);
  }

  listLessons(options: LessonListOptions = {}): LessonRecord[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    const status = options.status ?? "active";
    if (status !== "all") {
      where.push("l.status = ?");
      params.push(status);
    }
    if (options.tier) {
      where.push("l.tier = ?");
      params.push(options.tier);
    }
    this.appendRepoFilter(where, params, options.repoId, options.includeGlobal !== false, "l");
    const limit = clampLimit(options.limit, 100, 1000);
    const whereSql = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
    params.push(limit);
    return this.db
      .prepare(`SELECT l.* FROM lessons l${whereSql} ORDER BY l.updated_at DESC, l.rowid DESC LIMIT ?`)
      .all(...params)
      .map(mapLessonRow);
  }

  insertAuditLog(input: AuditLogInput): AuditLogRecord {
    const createdAt = toIsoTimestamp(input.createdAt);
    const result = this.db
      .prepare(
        `INSERT INTO audit_log (repo_id, action, target_path, backup_path, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.repoId,
        input.action,
        input.targetPath ?? "",
        input.backupPath ?? "",
        JSON.stringify(input.detail ?? {}),
        createdAt,
      );
    const id = Number(result.lastInsertRowid);
    const row = this.db.prepare("SELECT * FROM audit_log WHERE id = ?").get(id);
    if (!row) throw new Error("Failed to read inserted audit log");
    return mapAuditLogRow(row);
  }

  getAuditLog(id: number): AuditLogRecord | null {
    if (!Number.isInteger(id) || id <= 0) return null;
    const row = this.db.prepare("SELECT * FROM audit_log WHERE id = ?").get(id);
    return row ? mapAuditLogRow(row) : null;
  }

  listAuditLogs(filter: { repoId?: string; action?: string; limit?: number } = {}): AuditLogRecord[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (filter.repoId) {
      where.push("repo_id = ?");
      params.push(filter.repoId);
    }
    if (filter.action) {
      where.push("action = ?");
      params.push(filter.action);
    }
    const limit = clampLimit(filter.limit, 100, 1000);
    const whereSql = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
    params.push(limit);
    return this.db
      .prepare(`SELECT * FROM audit_log${whereSql} ORDER BY id DESC LIMIT ?`)
      .all(...params)
      .map(mapAuditLogRow);
  }

  getStats(repoId?: string): StorageStats {
    const scoped = repoId !== undefined;
    const repoWhere = scoped ? " WHERE repo_id = ?" : "";
    const repoParams: SqlParam[] = repoId !== undefined ? [repoId] : [];
    const condition = (extra: string): string =>
      scoped ? ` WHERE repo_id = ? AND ${extra}` : ` WHERE ${extra}`;
    return {
      repos: this.countRows("SELECT COUNT(*) AS c FROM repos" + repoWhere, repoParams),
      ingestCursors: this.countRows("SELECT COUNT(*) AS c FROM ingest_cursors"),
      toolEvents: this.countRows("SELECT COUNT(*) AS c FROM tool_events" + repoWhere, repoParams),
      candidates: this.countRows("SELECT COUNT(*) AS c FROM candidates" + repoWhere, repoParams),
      pendingCandidates: this.countRows(
        "SELECT COUNT(*) AS c FROM candidates" + condition("status = 'pending'"),
        repoParams,
      ),
      lessons: this.countRows("SELECT COUNT(*) AS c FROM lessons" + repoWhere, repoParams),
      activeLessons: this.countRows(
        "SELECT COUNT(*) AS c FROM lessons" + condition("status = 'active'"),
        repoParams,
      ),
      auditLogs: this.countRows("SELECT COUNT(*) AS c FROM audit_log" + repoWhere, repoParams),
    };
  }

  getAnalytics(
    repoId?: string,
    opts?: { staleDays?: number; topLimit?: number; referenceTime?: Date | string },
  ): LessonAnalytics {
    const scoped = repoId !== undefined;
    const repoWhere = scoped ? " WHERE repo_id = ?" : "";
    const repoAnd = scoped ? " AND repo_id = ?" : "";
    const repoParams: SqlParam[] = repoId !== undefined ? [repoId] : [];

    const tierCounts: Record<LessonTier, number> = { rule: 0, skill: 0, memory: 0 };
    const tierRows = this.db
      .prepare(
        `SELECT tier, COUNT(*) AS c FROM lessons WHERE status = 'active'${repoAnd} GROUP BY tier`,
      )
      .all(...repoParams);
    for (const row of tierRows) {
      const tier = rowString(row, "tier") as LessonTier;
      if (tier === "rule" || tier === "skill" || tier === "memory") {
        tierCounts[tier] = rowNumber(row, "c");
      }
    }

    const candidateCounts: Record<CandidateStatus, number> = {
      pending: 0,
      approved_rule: 0,
      approved_skill: 0,
      approved_memory: 0,
      dismissed: 0,
    };
    const statusRows = this.db
      .prepare(`SELECT status, COUNT(*) AS c FROM candidates${repoWhere} GROUP BY status`)
      .all(...repoParams);
    for (const row of statusRows) {
      const status = rowString(row, "status") as CandidateStatus;
      if (status in candidateCounts) {
        candidateCounts[status] = rowNumber(row, "c");
      }
    }

    const signalCounts: Record<SignalType, number> = {
      error_fix_loop: 0,
      user_correction: 0,
      multi_step_workflow: 0,
    };
    const signalRows = this.db
      .prepare(`SELECT signal_type, COUNT(*) AS c FROM candidates${repoWhere} GROUP BY signal_type`)
      .all(...repoParams);
    for (const row of signalRows) {
      const signal = rowString(row, "signal_type") as SignalType;
      if (signal in signalCounts) {
        signalCounts[signal] = rowNumber(row, "c");
      }
    }

    const approvedTotal =
      candidateCounts.approved_rule +
      candidateCounts.approved_skill +
      candidateCounts.approved_memory;
    const decidedTotal = approvedTotal + candidateCounts.dismissed;
    const acceptanceRate =
      decidedTotal > 0 ? Number((approvedTotal / decidedTotal).toFixed(4)) : null;

    const hitRow = this.db
      .prepare(`SELECT COALESCE(SUM(hit_count), 0) AS total_hits FROM lessons${repoWhere}`)
      .get(...repoParams);
    const totalHits = hitRow ? rowNumber(hitRow, "total_hits") : 0;

    const topLimit = clampLimit(opts?.topLimit, 5, 20);
    const topHitLessons = this.db
      .prepare(
        `SELECT * FROM lessons WHERE status = 'active' AND hit_count > 0${repoAnd} ORDER BY hit_count DESC, updated_at DESC LIMIT ?`,
      )
      .all(...repoParams, topLimit)
      .map(mapLessonRow);

    const staleDays =
      typeof opts?.staleDays === "number" && Number.isFinite(opts.staleDays)
        ? Math.max(0, opts.staleDays)
        : DEFAULT_STALE_RULE_DAYS;
    const refMs =
      opts?.referenceTime instanceof Date
        ? opts.referenceTime.getTime()
        : typeof opts?.referenceTime === "string"
          ? Date.parse(opts.referenceTime)
          : Date.now();
    const cutoffIso = new Date(
      (Number.isNaN(refMs) ? Date.now() : refMs) - staleDays * 86_400_000,
    ).toISOString();
    const staleRuleLessons = this.db
      .prepare(
        `SELECT * FROM lessons
         WHERE status = 'active' AND tier = 'rule'${repoAnd}
           AND hit_count = 0 AND updated_at <= ?
         ORDER BY updated_at ASC LIMIT 10`,
      )
      .all(...repoParams, cutoffIso)
      .map(mapLessonRow);

    return {
      repoId: repoId ?? null,
      tierCounts,
      candidateCounts,
      signalCounts,
      acceptanceRate,
      totalHits,
      topHitLessons,
      staleRuleLessons,
    };
  }

  getRevisionSnapshot(): RevisionSnapshot {
    const row = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM repos) AS repos_count,
           (SELECT COALESCE(MAX(last_seen_at), '') FROM repos) AS repos_last_seen,
           (SELECT COUNT(*) FROM candidates) AS candidates_count,
           (SELECT COUNT(*) FROM candidates WHERE status = 'pending') AS pending_candidates,
           (SELECT COALESCE(MAX(updated_at), '') FROM candidates) AS candidates_updated_at,
           (SELECT COALESCE(SUM(occurrence_count), 0) FROM candidates) AS candidates_occurrence_sum,
           (SELECT COUNT(*) FROM lessons) AS lessons_count,
           (SELECT COUNT(*) FROM lessons WHERE status = 'active') AS active_lessons,
           (SELECT COALESCE(MAX(rowid), 0) FROM lessons) AS lessons_max_rowid,
           (SELECT COALESCE(MAX(updated_at), '') FROM lessons) AS lessons_updated_at,
           (SELECT COALESCE(SUM(hit_count), 0) FROM lessons) AS lessons_hit_sum,
           (SELECT COUNT(*) FROM audit_log) AS audit_count,
           (SELECT COALESCE(MAX(id), 0) FROM audit_log) AS audit_max_id,
           (SELECT COUNT(*) FROM tool_events) AS tool_events_count,
           (SELECT COALESCE(MAX(id), 0) FROM tool_events) AS tool_events_max_id`,
      )
      .get();
    if (!row) {
      return {
        reposCount: 0,
        reposLastSeen: "",
        candidatesCount: 0,
        pendingCandidates: 0,
        candidatesUpdatedAt: "",
        candidatesOccurrenceSum: 0,
        lessonsCount: 0,
        activeLessons: 0,
        lessonsMaxRowid: 0,
        lessonsUpdatedAt: "",
        lessonsHitSum: 0,
        auditCount: 0,
        auditMaxId: 0,
        toolEventsCount: 0,
        toolEventsMaxId: 0,
      };
    }
    return {
      reposCount: rowNumber(row, "repos_count"),
      reposLastSeen: rowString(row, "repos_last_seen"),
      candidatesCount: rowNumber(row, "candidates_count"),
      pendingCandidates: rowNumber(row, "pending_candidates"),
      candidatesUpdatedAt: rowString(row, "candidates_updated_at"),
      candidatesOccurrenceSum: rowNumber(row, "candidates_occurrence_sum"),
      lessonsCount: rowNumber(row, "lessons_count"),
      activeLessons: rowNumber(row, "active_lessons"),
      lessonsMaxRowid: rowNumber(row, "lessons_max_rowid"),
      lessonsUpdatedAt: rowString(row, "lessons_updated_at"),
      lessonsHitSum: rowNumber(row, "lessons_hit_sum"),
      auditCount: rowNumber(row, "audit_count"),
      auditMaxId: rowNumber(row, "audit_max_id"),
      toolEventsCount: rowNumber(row, "tool_events_count"),
      toolEventsMaxId: rowNumber(row, "tool_events_max_id"),
    };
  }
}
