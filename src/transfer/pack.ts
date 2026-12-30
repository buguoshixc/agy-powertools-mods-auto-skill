import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { GLOBAL_REPO_ID, PLUGIN_ID } from "../shared/constants.js";
import { normalizeRepoPath, slugify } from "../shared/paths.js";
import { redactSecrets } from "../shared/redact.js";
import type { CandidateInput, LessonRecord, LessonTier } from "../shared/types.js";
import type { AutoSkillRepository } from "../storage/repository.js";
import { buildRuleDocument, buildSkillDocument } from "../writer/applier.js";

export const LESSON_PACK_SCHEMA_VERSION = 1;
const MAX_PACK_ITEMS = 200;

export interface LessonPackItem {
  tier: LessonTier;
  slug: string;
  title: string;
  problem: string;
  errorSignature: string;
  solution: string;
  tags: string[];
  version: number;
  targetHint: string;
}

export interface LessonPack {
  schemaVersion: 1;
  pluginId: string;
  exportedAt: string;
  sourceRepoName: string | null;
  count: number;
  lessons: LessonPackItem[];
}

export interface ExportLessonPackOptions {
  repoId?: string;
  tier?: LessonTier;
  includeGlobal?: boolean;
  lessonIds?: string[];
  limit?: number;
}

export interface ImportLessonPackOptions {
  repoId?: string;
  repoPath?: string;
}

export interface LessonPackImportItemPlan {
  index: number;
  tier: LessonTier;
  slug: string;
  title: string;
  action: "import_memory" | "queue_candidate" | "skip_duplicate";
  reason: string;
  similarLessonId: string | null;
  similarLessonTitle: string | null;
  similarity: number | null;
}

export interface LessonPackImportPreview {
  ok: true;
  targetRepoId: string;
  total: number;
  willImportMemory: number;
  willQueueCandidates: number;
  willSkipDuplicates: number;
  writtenToDisk: false;
  items: LessonPackImportItemPlan[];
}

export interface LessonPackImportResult {
  ok: true;
  targetRepoId: string;
  total: number;
  importedMemoryCount: number;
  queuedCandidateCount: number;
  skippedDuplicateCount: number;
  writtenToDisk: false;
  importedLessonIds: string[];
  queuedCandidateIds: string[];
  items: LessonPackImportItemPlan[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeRelativeHint(rawPath: string): string {
  const trimmed = redactSecrets(rawPath || "").trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  if (isAbsolute(trimmed) || /^[A-Za-z]:\//.test(trimmed) || trimmed.startsWith("/")) {
    return "";
  }
  if (trimmed.split("/").includes("..")) return "";
  return trimmed;
}

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const tags: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const clean = redactSecrets(entry).trim();
    if (clean && !tags.includes(clean)) tags.push(clean);
    if (tags.length >= 20) break;
  }
  return tags;
}

function computeNormalizedHash(item: {
  tier: LessonTier;
  title: string;
  problem: string;
  errorSignature: string;
  solution: string;
  tags: string[];
  targetPath: string;
}): string {
  const payload = JSON.stringify([
    item.tier,
    item.title,
    item.problem,
    item.errorSignature,
    item.solution,
    item.tags,
    item.targetPath,
  ]);
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function computeImportCandidateFingerprint(repoId: string, item: LessonPackItem): string {
  return createHash("sha256")
    .update(
      JSON.stringify([repoId, item.tier, item.title, item.problem, item.errorSignature]),
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);
}

export function exportLessonPack(
  repo: AutoSkillRepository,
  opts: ExportLessonPackOptions = {},
): LessonPack {
  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit)
      ? Math.max(1, Math.min(MAX_PACK_ITEMS, Math.floor(opts.limit)))
      : MAX_PACK_ITEMS;

  let records: LessonRecord[];
  if (Array.isArray(opts.lessonIds) && opts.lessonIds.length > 0) {
    records = [];
    for (const id of opts.lessonIds.slice(0, MAX_PACK_ITEMS)) {
      const found = repo.getLesson(id);
      if (found && found.status === "active") records.push(found);
    }
  } else {
    records = repo.listLessons({
      repoId: opts.repoId,
      tier: opts.tier,
      status: "active",
      includeGlobal: opts.includeGlobal !== false,
      limit,
    });
  }

  const repoRecord = opts.repoId ? repo.getRepo(opts.repoId) : null;
  const sourceRepoName = repoRecord ? redactSecrets(repoRecord.displayName || "").trim() || null : null;

  const lessons: LessonPackItem[] = records.map((record) => {
    const title = redactSecrets(record.title).trim();
    const problem = redactSecrets(record.problem).trim();
    const solution = redactSecrets(record.solution).trim();
    const errorSignature = redactSecrets(record.errorSignature).trim();
    const tags = sanitizeTags(record.tags);
    return {
      tier: record.tier,
      slug: record.slug || slugify(title),
      title,
      problem,
      errorSignature,
      solution,
      tags,
      version: record.version >= 1 ? record.version : 1,
      targetHint: sanitizeRelativeHint(record.targetPath),
    };
  });

  return {
    schemaVersion: LESSON_PACK_SCHEMA_VERSION,
    pluginId: PLUGIN_ID,
    exportedAt: new Date().toISOString(),
    sourceRepoName,
    count: lessons.length,
    lessons,
  };
}

export function parseLessonPack(raw: unknown): LessonPack {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Invalid lesson pack JSON");
    }
  }
  if (!isRecord(parsed)) {
    throw new Error("Lesson pack must be a JSON object");
  }
  if (parsed.schemaVersion !== LESSON_PACK_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported lesson pack schemaVersion: ${String(parsed.schemaVersion)} (expected ${LESSON_PACK_SCHEMA_VERSION})`,
    );
  }
  if (!Array.isArray(parsed.lessons)) {
    throw new Error("Lesson pack must contain a lessons array");
  }
  if (parsed.lessons.length === 0) {
    throw new Error("Lesson pack contains no lessons to import");
  }
  if (parsed.lessons.length > MAX_PACK_ITEMS) {
    throw new Error(`Lesson pack exceeds maximum of ${MAX_PACK_ITEMS} lessons`);
  }

  const lessons: LessonPackItem[] = [];
  for (let i = 0; i < parsed.lessons.length; i += 1) {
    const entry = parsed.lessons[i];
    if (!isRecord(entry)) {
      throw new Error(`Lesson pack entry #${i + 1} must be an object`);
    }
    const tierRaw = typeof entry.tier === "string" ? entry.tier.trim().toLowerCase() : "memory";
    if (tierRaw !== "rule" && tierRaw !== "skill" && tierRaw !== "memory") {
      throw new Error(`Lesson pack entry #${i + 1} has invalid tier: ${String(entry.tier)}`);
    }
    const title = redactSecrets(typeof entry.title === "string" ? entry.title : "").trim();
    const problem = redactSecrets(typeof entry.problem === "string" ? entry.problem : "").trim();
    const solution = redactSecrets(typeof entry.solution === "string" ? entry.solution : "").trim();
    if (!title || !problem || !solution) {
      throw new Error(`Lesson pack entry #${i + 1} must include non-empty title, problem, and solution`);
    }
    const errorSignature = redactSecrets(
      typeof entry.errorSignature === "string" ? entry.errorSignature : "",
    ).trim();
    const rawSlug = typeof entry.slug === "string" ? entry.slug.trim() : "";
    const slug = slugify(rawSlug || title);
    const tags = sanitizeTags(entry.tags);
    const version =
      typeof entry.version === "number" && Number.isFinite(entry.version) && entry.version >= 1
        ? Math.trunc(entry.version)
        : 1;
    const targetHint = sanitizeRelativeHint(
      typeof entry.targetHint === "string" ? entry.targetHint : "",
    );

    lessons.push({
      tier: tierRaw,
      slug,
      title,
      problem,
      errorSignature,
      solution,
      tags,
      version,
      targetHint,
    });
  }

  const sourceRepoName =
    typeof parsed.sourceRepoName === "string" && parsed.sourceRepoName.trim()
      ? redactSecrets(parsed.sourceRepoName).trim()
      : null;

  return {
    schemaVersion: LESSON_PACK_SCHEMA_VERSION,
    pluginId: typeof parsed.pluginId === "string" ? parsed.pluginId : PLUGIN_ID,
    exportedAt:
      typeof parsed.exportedAt === "string" && parsed.exportedAt.trim()
        ? parsed.exportedAt.trim()
        : new Date().toISOString(),
    sourceRepoName,
    count: lessons.length,
    lessons,
  };
}

function resolveImportTargetRepo(
  repo: AutoSkillRepository,
  opts: ImportLessonPackOptions,
  createRepoIfNeeded: boolean,
): { targetRepoId: string; rootPath: string | null } {
  if (opts.repoPath && opts.repoPath.trim()) {
    const normalized = normalizeRepoPath(opts.repoPath);
    const existing = repo.getRepoByRootPath(normalized);
    if (existing) return { targetRepoId: existing.repoId, rootPath: existing.rootPath };
    if (createRepoIfNeeded) {
      const created = repo.upsertRepo({ rootPath: normalized });
      return { targetRepoId: created.repoId, rootPath: created.rootPath };
    }
    return { targetRepoId: GLOBAL_REPO_ID, rootPath: normalized };
  }
  if (opts.repoId && opts.repoId.trim()) {
    const existing = repo.getRepo(opts.repoId.trim());
    if (existing) return { targetRepoId: existing.repoId, rootPath: existing.rootPath };
    return { targetRepoId: opts.repoId.trim(), rootPath: null };
  }
  return { targetRepoId: GLOBAL_REPO_ID, rootPath: null };
}

function planPackItems(
  pack: LessonPack,
  repo: AutoSkillRepository,
  targetRepoId: string,
): LessonPackImportItemPlan[] {
  const seenMemoryHashes = new Set<string>();
  const seenFingerprints = new Set<string>();

  return pack.lessons.map((item, index): LessonPackImportItemPlan => {
    const similar = repo.findSimilarLessons(
      {
        title: item.title,
        problem: item.problem,
        solution: item.solution,
        errorSignature: item.errorSignature,
        tags: item.tags,
      },
      { repoId: targetRepoId, includeGlobal: true, minSimilarity: 0.55, limit: 1 },
    )[0];

    if (item.tier === "memory") {
      const hash = computeNormalizedHash({
        tier: "memory",
        title: item.title,
        problem: item.problem,
        errorSignature: item.errorSignature,
        solution: item.solution,
        tags: item.tags,
        targetPath: "",
      });
      const exactExisting = repo.findLessonByContentHash(targetRepoId, hash);
      if (exactExisting || seenMemoryHashes.has(hash)) {
        return {
          index,
          tier: item.tier,
          slug: item.slug,
          title: item.title,
          action: "skip_duplicate",
          reason: "Identical active memory lesson already exists in target repository.",
          similarLessonId: exactExisting?.id ?? similar?.lesson.id ?? null,
          similarLessonTitle: exactExisting?.title ?? similar?.lesson.title ?? null,
          similarity: exactExisting ? 1 : (similar?.similarity ?? null),
        };
      }
      seenMemoryHashes.add(hash);
      return {
        index,
        tier: item.tier,
        slug: item.slug,
        title: item.title,
        action: "import_memory",
        reason: "Will import directly into local SQLite Tier 3 memory (no repository file modified).",
        similarLessonId: similar?.lesson.id ?? null,
        similarLessonTitle: similar?.lesson.title ?? null,
        similarity: similar?.similarity ?? null,
      };
    }

    const fingerprint = computeImportCandidateFingerprint(targetRepoId, item);
    const existingCandidate = repo.findCandidateByFingerprint(targetRepoId, fingerprint);
    if (existingCandidate || seenFingerprints.has(fingerprint)) {
      return {
        index,
        tier: item.tier,
        slug: item.slug,
        title: item.title,
        action: "skip_duplicate",
        reason: existingCandidate
          ? `Candidate already exists (${existingCandidate.status}).`
          : "Duplicate entry inside the same lesson pack.",
        similarLessonId: similar?.lesson.id ?? null,
        similarLessonTitle: similar?.lesson.title ?? null,
        similarity: similar?.similarity ?? null,
      };
    }
    seenFingerprints.add(fingerprint);
    return {
      index,
      tier: item.tier,
      slug: item.slug,
      title: item.title,
      action: "queue_candidate",
      reason: `Will queue as a pending ${item.tier} candidate for Sidecar preview and approval (never writes repository files silently).`,
      similarLessonId: similar?.lesson.id ?? null,
      similarLessonTitle: similar?.lesson.title ?? null,
      similarity: similar?.similarity ?? null,
    };
  });
}

export function previewLessonPackImport(
  rawPack: unknown,
  repo: AutoSkillRepository,
  opts: ImportLessonPackOptions = {},
): LessonPackImportPreview {
  const pack = parseLessonPack(rawPack);
  const { targetRepoId } = resolveImportTargetRepo(repo, opts, false);
  const items = planPackItems(pack, repo, targetRepoId);

  let willImportMemory = 0;
  let willQueueCandidates = 0;
  let willSkipDuplicates = 0;
  for (const item of items) {
    if (item.action === "import_memory") willImportMemory += 1;
    else if (item.action === "queue_candidate") willQueueCandidates += 1;
    else willSkipDuplicates += 1;
  }

  return {
    ok: true,
    targetRepoId,
    total: items.length,
    willImportMemory,
    willQueueCandidates,
    willSkipDuplicates,
    writtenToDisk: false,
    items,
  };
}

export function applyLessonPackImport(
  rawPack: unknown,
  repo: AutoSkillRepository,
  opts: ImportLessonPackOptions = {},
): LessonPackImportResult {
  const pack = parseLessonPack(rawPack);
  const { targetRepoId, rootPath } = resolveImportTargetRepo(repo, opts, true);
  const items = planPackItems(pack, repo, targetRepoId);

  const importedLessonIds: string[] = [];
  const queuedCandidateIds: string[] = [];
  let skippedDuplicateCount = 0;

  for (const plan of items) {
    const item = pack.lessons[plan.index]!;
    if (plan.action === "skip_duplicate") {
      skippedDuplicateCount += 1;
      continue;
    }
    if (plan.action === "import_memory") {
      const created = repo.insertLesson({
        repoId: targetRepoId,
        tier: "memory",
        slug: item.slug,
        title: item.title,
        problem: item.problem,
        errorSignature: item.errorSignature,
        solution: item.solution,
        tags: item.tags,
        targetPath: "",
        status: "active",
      });
      importedLessonIds.push(created.id);
      continue;
    }

    const docInput = {
      title: item.title,
      problem: item.problem,
      errorSignature: item.errorSignature,
      resolution: item.solution,
      tags: item.tags,
      slug: item.slug,
    };
    const draftMarkdown =
      item.tier === "skill" ? buildSkillDocument(docInput) : buildRuleDocument(docInput);
    const fingerprint = computeImportCandidateFingerprint(targetRepoId, item);
    const candidateInput: CandidateInput = {
      repoId: targetRepoId,
      conversationId: "pack-import",
      signalType: "user_correction",
      recommendedTier: item.tier,
      confidence: 0.85,
      fingerprint,
      title: item.title,
      problemSummary: item.problem,
      errorSignature: item.errorSignature,
      resolutionSummary: item.solution,
      draftMarkdown,
      evidence: {
        source: "lesson_pack_import",
        sourceRepoName: pack.sourceRepoName,
        exportedAt: pack.exportedAt,
        targetHint: item.targetHint,
        tags: item.tags,
        repoPath: rootPath,
      },
    };
    const upserted = repo.upsertCandidate(candidateInput);
    queuedCandidateIds.push(upserted.candidate.id);
  }

  repo.insertAuditLog({
    repoId: targetRepoId,
    action: "import_lesson_pack",
    detail: {
      sourceRepoName: pack.sourceRepoName,
      total: items.length,
      importedMemoryCount: importedLessonIds.length,
      queuedCandidateCount: queuedCandidateIds.length,
      skippedDuplicateCount,
      writtenToDisk: false,
    },
  });

  return {
    ok: true,
    targetRepoId,
    total: items.length,
    importedMemoryCount: importedLessonIds.length,
    queuedCandidateCount: queuedCandidateIds.length,
    skippedDuplicateCount,
    writtenToDisk: false,
    importedLessonIds,
    queuedCandidateIds,
    items,
  };
}
