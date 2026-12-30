import { randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  MANAGED_SECTION_END,
  MANAGED_SECTION_START,
  RULE_BUDGET_WARN_RATIO,
  RULE_FILE_MAX_BYTES,
  RULES_AGGREGATE_TOKEN_BUDGET,
  SKILL_SLUG_RE,
} from "../shared/constants.js";
import {
  isForbiddenTargetPath,
  isPathWithinRoot,
  normalizeRepoPath,
  resolveBackupDir,
  slugify,
} from "../shared/paths.js";
import { redactSecrets } from "../shared/redact.js";
import type {
  AuditLogRecord,
  CandidateStatus,
  LessonInput,
  LessonRecord,
  LessonTier,
  RuleTargetMode,
} from "../shared/types.js";
import type { AutoSkillRepository } from "../storage/repository.js";
import {
  scanRepoRulesBudget,
  simulateRuleWriteBudget,
  type RepoRulesBudgetReport,
} from "./budget.js";
import { createUnifiedDiff } from "./diff.js";

export interface PromotionRequest {
  repoRoot: string;
  dataDir: string;
  targetTier: LessonTier;
  ruleMode?: RuleTargetMode;
  slug?: string;
  title: string;
  problemSummary: string;
  errorSignature?: string;
  resolutionSummary: string;
  markdownContent?: string;
  tags?: string[];
  candidateId?: string;
  home?: string;
}

export interface PromotionPreview {
  targetTier: LessonTier;
  targetRelativePath: string | null;
  targetAbsolutePath: string | null;
  exists: boolean;
  nextContent: string;
  unifiedDiff: string;
  budgetBefore: RepoRulesBudgetReport | null;
  budgetImpact: ReturnType<typeof simulateRuleWriteBudget> | null;
  warnings: string[];
}

export interface PromotionResult {
  ok: true;
  lesson: LessonRecord;
  targetRelativePath: string | null;
  backupPath: string | null;
  unifiedDiff: string;
}

export interface RollbackOptions {
  dataDir: string;
  repo: AutoSkillRepository;
}

export interface RollbackPreview {
  auditLogId: number;
  repoId: string;
  targetRelativePath: string;
  targetAbsolutePath: string;
  backupPath: string;
  targetExists: boolean;
  nextContent: string;
  unifiedDiff: string;
  warnings: string[];
}

export interface RollbackResult {
  ok: true;
  auditLogId: number;
  repoId: string;
  targetRelativePath: string;
  targetAbsolutePath: string;
  restoredFromBackupPath: string;
  safetyBackupPath: string | null;
  unifiedDiff: string;
  rollbackAuditLog: AuditLogRecord;
}

export interface LessonDocumentInput {
  title: string;
  problem: string;
  errorSignature?: string;
  resolution: string;
  tags?: string[];
  slug?: string;
}

interface SanitizedFields {
  title: string;
  problem: string;
  errorSignature: string;
  resolution: string;
  tags: string[];
  markdownContent: string;
}

interface ResolvedTarget {
  relativePath: string;
  absolutePath: string;
}

const FRONTMATTER_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
const MANAGED_ENTRY_RE =
  /<!-- agy-auto-skill:entry:([a-z0-9][a-z0-9-]{1,48}):start -->\r?\n?([\s\S]*?)\r?\n?<!-- agy-auto-skill:entry:\1:end -->/g;

function sanitizeFields(req: PromotionRequest): SanitizedFields {
  const title = redactSecrets(typeof req.title === "string" ? req.title : "").trim();
  const problem = redactSecrets(
    typeof req.problemSummary === "string" ? req.problemSummary : "",
  ).trim();
  const errorSignature = redactSecrets(
    typeof req.errorSignature === "string" ? req.errorSignature : "",
  ).trim();
  const resolution = redactSecrets(
    typeof req.resolutionSummary === "string" ? req.resolutionSummary : "",
  ).trim();
  const rawMarkdown = redactSecrets(
    typeof req.markdownContent === "string" ? req.markdownContent : "",
  );
  const markdownContent = rawMarkdown.trim().length > 0 ? rawMarkdown : "";
  const tags: string[] = [];
  if (Array.isArray(req.tags)) {
    for (const tag of req.tags) {
      if (typeof tag !== "string") continue;
      const clean = redactSecrets(tag).trim();
      if (clean && !tags.includes(clean)) tags.push(clean);
    }
  }
  return { title, problem, errorSignature, resolution, tags, markdownContent };
}

function resolveSlug(req: PromotionRequest, title: string, validate: boolean): string {
  const raw = typeof req.slug === "string" ? req.slug.trim() : "";
  if (validate) {
    if (raw) {
      if (!SKILL_SLUG_RE.test(raw)) {
        throw new Error(
          `Invalid slug "${raw}": must match ${SKILL_SLUG_RE.source} (lowercase letters, digits, hyphens)`,
        );
      }
      return raw;
    }
    return slugify(title);
  }
  if (raw && SKILL_SLUG_RE.test(raw)) return raw;
  return slugify(raw || title);
}

function validateRepoRoot(rawRepoRoot: string): string {
  const repoRoot = normalizeRepoPath(typeof rawRepoRoot === "string" ? rawRepoRoot : "");
  let stats;
  try {
    stats = statSync(repoRoot);
  } catch {
    throw new Error(`Repository root does not exist: ${repoRoot}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Repository root is not a directory: ${repoRoot}`);
  }
  return repoRoot;
}

function assertNoSymlinkAlongPath(repoRoot: string, targetAbsolutePath: string): void {
  const rel = relative(repoRoot, targetAbsolutePath);
  if (!rel || rel === ".") return;
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing to write outside repository root: ${targetAbsolutePath}`);
  }
  const comparePath = (value: string): string => {
    const resolved = resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  let realRoot: string;
  try {
    realRoot = realpathSync.native(repoRoot);
  } catch {
    realRoot = repoRoot;
  }
  let cursor = repoRoot;
  let expectedRealCursor = realRoot;
  const segments = rel.split(sep);
  for (let index = 0; index < segments.length; index += 1) {
    cursor = join(cursor, segments[index]!);
    expectedRealCursor = join(expectedRealCursor, segments[index]!);
    let stats;
    try {
      stats = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing to write through symbolic link: ${cursor}`);
    }
    // Windows directory junctions are reported as directories by lstat, so also
    // verify that resolving the path does not redirect it elsewhere.
    let realCursor: string;
    try {
      realCursor = realpathSync.native(cursor);
    } catch {
      realCursor = cursor;
    }
    if (comparePath(realCursor) !== comparePath(expectedRealCursor)) {
      throw new Error(`Refusing to write through symbolic link: ${cursor}`);
    }
    const isLast = index === segments.length - 1;
    if (!isLast && !stats.isDirectory()) {
      throw new Error(`Target parent path is not a directory: ${cursor}`);
    }
    if (isLast && !stats.isFile()) {
      throw new Error(`Target path exists and is not a regular file: ${cursor}`);
    }
  }
}

function assertSafeTarget(repoRoot: string, target: ResolvedTarget): void {
  assertNoSymlinkAlongPath(repoRoot, target.absolutePath);
  if (!isPathWithinRoot(repoRoot, target.absolutePath)) {
    throw new Error(`Refusing to write outside repository root: ${target.relativePath}`);
  }
  if (
    isForbiddenTargetPath(target.absolutePath) ||
    isForbiddenTargetPath(target.relativePath) ||
    isForbiddenTargetPath(repoRoot)
  ) {
    throw new Error(`Refusing to write to forbidden target path: ${target.relativePath}`);
  }
}

function resolveTarget(
  req: PromotionRequest,
  fields: SanitizedFields,
  slug: string,
  repoRoot: string,
): ResolvedTarget | null {
  if (req.targetTier === "memory") return null;
  if (req.targetTier === "rule") {
    const ruleMode = req.ruleMode ?? "rule_file";
    if (ruleMode !== "rule_file" && ruleMode !== "agents_md_block") {
      throw new Error(`Invalid ruleMode: ${String(req.ruleMode)}`);
    }
    if (ruleMode === "agents_md_block") {
      return { relativePath: "AGENTS.md", absolutePath: join(repoRoot, "AGENTS.md") };
    }
    const relativePath = `.agents/rules/auto-skill-${slug}.md`;
    return {
      relativePath,
      absolutePath: join(repoRoot, ".agents", "rules", `auto-skill-${slug}.md`),
    };
  }
  if (req.targetTier === "skill") {
    const relativePath = `.agents/skills/${slug}/SKILL.md`;
    return {
      relativePath,
      absolutePath: join(repoRoot, ".agents", "skills", slug, "SKILL.md"),
    };
  }
  throw new Error(`Unsupported target tier: ${String(req.targetTier)}`);
}

function yamlDoubleQuoted(value: string): string {
  const singleLine = value.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
  return JSON.stringify(singleLine);
}

export function ensureSkillFrontmatter(content: string, slug: string, description: string): string {
  const safeSlug = slug.trim() || slugify(description);
  const safeDescription =
    description.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim() || safeSlug;
  const text = content ?? "";
  const match = FRONTMATTER_RE.exec(text);
  if (match) {
    const lines = match[1] ? match[1].split(/\r?\n/) : [];
    let hasName = false;
    let hasDescription = false;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      const nameMatch = /^name\s*:\s*(.*)$/.exec(line);
      if (nameMatch) {
        hasName = true;
        if (!nameMatch[1]!.trim()) lines[index] = `name: ${safeSlug}`;
        continue;
      }
      const descriptionMatch = /^description\s*:\s*(.*)$/.exec(line);
      if (descriptionMatch) {
        hasDescription = true;
        if (!descriptionMatch[1]!.trim()) {
          lines[index] = `description: ${yamlDoubleQuoted(safeDescription)}`;
        }
      }
    }
    if (!hasName) lines.unshift(`name: ${safeSlug}`);
    if (!hasDescription) lines.push(`description: ${yamlDoubleQuoted(safeDescription)}`);
    const body = text.slice(match[0].length);
    return `---\n${lines.join("\n")}\n---\n${body}`;
  }

  const frontmatter = `---\nname: ${safeSlug}\ndescription: ${yamlDoubleQuoted(safeDescription)}\n---\n`;
  const body = text.replace(/^(?:\r?\n)+/, "");
  if (!body) return `${frontmatter}\n`;
  return `${frontmatter}\n${body}`;
}

export function buildRuleDocument(input: LessonDocumentInput): string {
  const title = input.title.trim() || "Lesson";
  const tags = (input.tags ?? []).map((tag) => tag.trim()).filter(Boolean);
  const parts: string[] = [`# ${title}`, ""];
  if (tags.length > 0) {
    parts.push(`Tags: ${tags.map((tag) => `\`${tag.replace(/`/g, "'")}\``).join(", ")}`, "");
  }
  parts.push("## Problem", "", input.problem.trim() || "(not provided)", "");
  if (input.errorSignature && input.errorSignature.trim()) {
    parts.push("## Error Signature", "", "```text", input.errorSignature.trim(), "```", "");
  }
  parts.push("## Resolution", "", input.resolution.trim() || "(not provided)", "");
  return `${parts.join("\n").replace(/\n+$/, "")}\n`;
}

export function buildSkillDocument(input: LessonDocumentInput): string {
  const description = input.title.trim() || "Auto-generated skill";
  const slug = input.slug?.trim() || slugify(description);
  const body = buildRuleDocument(input);
  return ensureSkillFrontmatter(body, slug, description);
}

function renderManagedEntry(slug: string, content: string): string {
  const body = content.trim();
  return `<!-- agy-auto-skill:entry:${slug}:start -->\n${body}\n<!-- agy-auto-skill:entry:${slug}:end -->`;
}

interface ManagedEntry {
  slug: string;
  content: string;
}

function parseManagedEntries(body: string): {
  entries: ManagedEntry[];
  preamble: string;
  postamble: string;
} {
  const entries: ManagedEntry[] = [];
  let firstIndex = -1;
  let lastEnd = 0;
  MANAGED_ENTRY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MANAGED_ENTRY_RE.exec(body)) !== null) {
    if (firstIndex === -1) firstIndex = match.index;
    lastEnd = match.index + match[0].length;
    entries.push({ slug: match[1]!, content: match[2] ?? "" });
  }
  if (firstIndex === -1) {
    return { entries: [], preamble: body.trim(), postamble: "" };
  }
  return {
    entries,
    preamble: body.slice(0, firstIndex).trim(),
    postamble: body.slice(lastEnd).trim(),
  };
}

export function updateAgentsMdManagedSection(
  existingContent: string,
  slug: string,
  entryContent: string,
): string {
  const startIndex = existingContent.indexOf(MANAGED_SECTION_START);
  const endIndex =
    startIndex >= 0
      ? existingContent.indexOf(MANAGED_SECTION_END, startIndex + MANAGED_SECTION_START.length)
      : -1;

  if (startIndex < 0 && existingContent.includes(MANAGED_SECTION_END)) {
    throw new Error("AGENTS.md contains an unmatched agy-auto-skill managed section end marker");
  }
  if (startIndex >= 0 && endIndex < 0) {
    throw new Error("AGENTS.md contains an unmatched agy-auto-skill managed section start marker");
  }

  if (startIndex >= 0 && endIndex >= 0) {
    const body = existingContent.slice(
      startIndex + MANAGED_SECTION_START.length,
      endIndex,
    );
    const parsed = parseManagedEntries(body);
    const entries = [...parsed.entries];
    const index = entries.findIndex((entry) => entry.slug === slug);
    if (index >= 0) entries[index] = { slug, content: entryContent.trim() };
    else entries.push({ slug, content: entryContent.trim() });

    const rendered = entries.map((entry) => renderManagedEntry(entry.slug, entry.content));
    if (parsed.preamble) rendered.unshift(parsed.preamble);
    if (parsed.postamble) rendered.push(parsed.postamble);
    const block = `${MANAGED_SECTION_START}\n${rendered.join("\n\n")}\n${MANAGED_SECTION_END}`;
    const before = existingContent.slice(0, startIndex);
    const after = existingContent.slice(endIndex + MANAGED_SECTION_END.length);
    return `${before}${block}${after}`;
  }

  const block = `${MANAGED_SECTION_START}\n${renderManagedEntry(slug, entryContent)}\n${MANAGED_SECTION_END}`;
  if (!existingContent) return `${block}\n`;
  const separator = existingContent.endsWith("\n\n")
    ? ""
    : existingContent.endsWith("\n")
      ? "\n"
      : "\n\n";
  return `${existingContent}${separator}${block}\n`;
}

function readExistingTarget(target: ResolvedTarget): { exists: boolean; content: string } {
  try {
    const stats = lstatSync(target.absolutePath);
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing to write through symbolic link: ${target.absolutePath}`);
    }
    if (!stats.isFile()) {
      throw new Error(`Target path exists and is not a regular file: ${target.absolutePath}`);
    }
    return { exists: true, content: readFileSync(target.absolutePath, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, content: "" };
    }
    throw error;
  }
}

function buildNextContent(
  req: PromotionRequest,
  fields: SanitizedFields,
  slug: string,
  target: ResolvedTarget | null,
  existingContent: string,
): string {
  if (req.targetTier === "memory") {
    if (fields.markdownContent) return fields.markdownContent;
    return buildRuleDocument({
      title: fields.title,
      problem: fields.problem,
      errorSignature: fields.errorSignature,
      resolution: fields.resolution,
      tags: fields.tags,
    });
  }
  if (req.targetTier === "rule") {
    const ruleMode = req.ruleMode ?? "rule_file";
    const entryContent =
      fields.markdownContent ||
      buildRuleDocument({
        title: fields.title,
        problem: fields.problem,
        errorSignature: fields.errorSignature,
        resolution: fields.resolution,
        tags: fields.tags,
      });
    if (ruleMode === "agents_md_block") {
      return updateAgentsMdManagedSection(existingContent, slug, entryContent);
    }
    return entryContent;
  }
  if (req.targetTier === "skill") {
    if (fields.markdownContent) {
      return ensureSkillFrontmatter(fields.markdownContent, slug, fields.title);
    }
    return buildSkillDocument({
      title: fields.title,
      problem: fields.problem,
      errorSignature: fields.errorSignature,
      resolution: fields.resolution,
      tags: fields.tags,
      slug,
    });
  }
  if (!target) return fields.markdownContent;
  return fields.markdownContent;
}

function buildBudgetWarnings(
  budgetImpact: ReturnType<typeof simulateRuleWriteBudget>,
): string[] {
  const warnings: string[] = [];
  if (budgetImpact.exceedsFileLimit) {
    warnings.push(
      `Rule file exceeds the ${RULE_FILE_MAX_BYTES}-byte (24 KB) limit (${budgetImpact.nextFileBytes} bytes); move detailed steps into a Skill or Tier 3 memory.`,
    );
  } else if (
    budgetImpact.nextFileBytes >= Math.floor(RULE_FILE_MAX_BYTES * RULE_BUDGET_WARN_RATIO)
  ) {
    warnings.push(
      `Rule file is approaching the ${RULE_FILE_MAX_BYTES}-byte (24 KB) limit (${budgetImpact.nextFileBytes} bytes).`,
    );
  }
  if (budgetImpact.exceedsAggregateBudget) {
    warnings.push(
      `Total rule context would exceed the ${RULES_AGGREGATE_TOKEN_BUDGET}-token (20k) budget (${budgetImpact.nextTotalTokens} tokens, ${(budgetImpact.nextUsageRatio * 100).toFixed(1)}%); demote optional details to Skills or memory.`,
    );
  } else if (budgetImpact.nextUsageRatio >= RULE_BUDGET_WARN_RATIO) {
    warnings.push(
      `Total rule context would use ${(budgetImpact.nextUsageRatio * 100).toFixed(1)}% of the ${RULES_AGGREGATE_TOKEN_BUDGET}-token (20k) budget (warning threshold ${Math.round(RULE_BUDGET_WARN_RATIO * 100)}%).`,
    );
  }
  return warnings;
}

export function previewPromotion(req: PromotionRequest): PromotionPreview {
  if (
    req.targetTier !== "rule" &&
    req.targetTier !== "skill" &&
    req.targetTier !== "memory"
  ) {
    throw new Error(`Unsupported target tier: ${String(req.targetTier)}`);
  }

  const repoRoot = validateRepoRoot(req.repoRoot);
  const fields = sanitizeFields(req);
  const slug = resolveSlug(req, fields.title, req.targetTier !== "memory");
  const target = resolveTarget(req, fields, slug, repoRoot);

  if (target) {
    assertSafeTarget(repoRoot, target);
  }

  const existing = target ? readExistingTarget(target) : { exists: false, content: "" };
  const nextContent = buildNextContent(req, fields, slug, target, existing.content);
  const unifiedDiff = target
    ? createUnifiedDiff(existing.content, nextContent, {
        filePath: target.relativePath,
      })
    : "";

  const warnings: string[] = [];
  if (target && existing.exists) {
    warnings.push(
      `Target file already exists and will be backed up before overwrite: ${target.relativePath}`,
    );
  }

  let budgetBefore: RepoRulesBudgetReport | null = null;
  let budgetImpact: ReturnType<typeof simulateRuleWriteBudget> | null = null;
  if (req.targetTier === "rule" && target) {
    budgetBefore = scanRepoRulesBudget(repoRoot, { home: req.home });
    budgetImpact = simulateRuleWriteBudget(budgetBefore, target.absolutePath, nextContent);
    warnings.push(...buildBudgetWarnings(budgetImpact));
  }

  return {
    targetTier: req.targetTier,
    targetRelativePath: target ? target.relativePath : null,
    targetAbsolutePath: target ? target.absolutePath : null,
    exists: existing.exists,
    nextContent,
    unifiedDiff,
    budgetBefore,
    budgetImpact,
    warnings,
  };
}

export function applyPromotion(req: PromotionRequest, repo: AutoSkillRepository): PromotionResult {
  const preview = previewPromotion(req);
  const dataDirRaw = typeof req.dataDir === "string" ? req.dataDir.trim() : "";
  if (!dataDirRaw) {
    throw new Error("dataDir is required to apply a promotion");
  }
  const dataDir = resolve(dataDirRaw);
  const repoRoot = validateRepoRoot(req.repoRoot);
  const fields = sanitizeFields(req);
  const slug = resolveSlug(req, fields.title, req.targetTier !== "memory");
  const repoRecord = repo.upsertRepo({ rootPath: repoRoot });
  const repoId = repoRecord.repoId;

  let backupPath: string | null = null;
  if (preview.targetRelativePath !== null && preview.targetAbsolutePath !== null) {
    const target: ResolvedTarget = {
      relativePath: preview.targetRelativePath,
      absolutePath: preview.targetAbsolutePath,
    };
    // Re-run filesystem validation immediately before writing to narrow TOCTOU windows.
    assertSafeTarget(repoRoot, target);

    let targetExists = false;
    try {
      const stats = lstatSync(target.absolutePath);
      if (!stats.isFile()) {
        throw new Error(`Target path exists and is not a regular file: ${target.absolutePath}`);
      }
      targetExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (targetExists) {
      const backupDir = resolveBackupDir(dataDir, repoId);
      mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const suffix = randomBytes(4).toString("hex");
      backupPath = join(backupDir, `${basename(target.absolutePath)}.${stamp}.${suffix}.bak`);
      copyFileSync(target.absolutePath, backupPath);
    }

    mkdirSync(dirname(target.absolutePath), { recursive: true });
    assertNoSymlinkAlongPath(repoRoot, target.absolutePath);

    const tmpPath = join(
      dirname(target.absolutePath),
      `.${basename(target.absolutePath)}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
    );
    try {
      const fd = openSync(tmpPath, "wx", 0o644);
      try {
        writeFileSync(fd, preview.nextContent, "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmpPath, target.absolutePath);
    } catch (error) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failures so the original write error is preserved.
      }
      throw error;
    }
  }

  const lessonInput: LessonInput = {
    repoId,
    tier: req.targetTier,
    slug,
    title: fields.title,
    problem: fields.problem,
    errorSignature: fields.errorSignature,
    solution: fields.resolution,
    tags: fields.tags,
    targetPath: preview.targetRelativePath ?? "",
    sourceCandidateId: req.candidateId ?? "",
    status: "active",
  };
  const lesson = repo.insertLesson(lessonInput);

  if (req.candidateId) {
    const status: CandidateStatus =
      req.targetTier === "rule"
        ? "approved_rule"
        : req.targetTier === "skill"
          ? "approved_skill"
          : "approved_memory";
    repo.updateCandidateStatus(req.candidateId, status);
  }

  repo.insertAuditLog({
    repoId,
    action: `apply_${req.targetTier}`,
    targetPath: preview.targetAbsolutePath ?? "",
    backupPath: backupPath ?? "",
    detail: {
      tier: req.targetTier,
      slug,
      targetRelativePath: preview.targetRelativePath,
      ruleMode: req.targetTier === "rule" ? (req.ruleMode ?? "rule_file") : undefined,
      candidateId: req.candidateId,
      lessonId: lesson.id,
      bytes:
        preview.targetRelativePath !== null
          ? Buffer.byteLength(preview.nextContent, "utf8")
          : 0,
      budgetImpact: preview.budgetImpact,
      warnings: preview.warnings,
    },
  });

  return {
    ok: true,
    lesson,
    targetRelativePath: preview.targetRelativePath,
    backupPath,
    unifiedDiff: preview.unifiedDiff,
  };
}

function compareNormalizedPath(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function assertSafeBackupFile(dataDirRaw: string, rawBackupPath: string): string {
  const trimmedDataDir = typeof dataDirRaw === "string" ? dataDirRaw.trim() : "";
  if (!trimmedDataDir) {
    throw new Error("dataDir is required for rollback");
  }
  const trimmedBackup = typeof rawBackupPath === "string" ? rawBackupPath.trim() : "";
  if (!trimmedBackup) {
    throw new Error("Audit log has no backup file to roll back");
  }

  const dataDir = resolve(trimmedDataDir);
  const backupsRoot = resolve(dataDir, "backups");
  let backupsRootStats;
  try {
    backupsRootStats = lstatSync(backupsRoot);
  } catch {
    throw new Error(`Backups directory does not exist: ${backupsRoot}`);
  }
  if (backupsRootStats.isSymbolicLink() || !backupsRootStats.isDirectory()) {
    throw new Error(`Refusing to read backup from symbolic link or non-directory: ${backupsRoot}`);
  }
  try {
    const realDataDir = realpathSync.native(dataDir);
    const realBackupsRoot = realpathSync.native(backupsRoot);
    if (compareNormalizedPath(realBackupsRoot) !== compareNormalizedPath(join(realDataDir, "backups"))) {
      throw new Error(`Refusing to read backup through symbolic link: ${backupsRoot}`);
    }
  } catch (error) {
    if (error instanceof Error && /Refusing to read backup/i.test(error.message)) throw error;
    throw new Error(`Unable to verify backups directory realpath: ${backupsRoot}`);
  }

  const backupAbsolutePath = resolve(trimmedBackup);
  const rel = relative(backupsRoot, backupAbsolutePath);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing to read backup outside backups directory: ${backupAbsolutePath}`);
  }
  if (isForbiddenTargetPath(backupAbsolutePath)) {
    throw new Error(`Refusing to read forbidden backup path: ${backupAbsolutePath}`);
  }

  // Verify every segment from backupsRoot down to the backup file has no symlinks/junctions.
  assertNoSymlinkAlongPath(backupsRoot, backupAbsolutePath);

  if (!isPathWithinRoot(backupsRoot, backupAbsolutePath)) {
    throw new Error(`Refusing to read backup outside backups directory: ${backupAbsolutePath}`);
  }

  let backupStats;
  try {
    backupStats = lstatSync(backupAbsolutePath);
  } catch {
    throw new Error(`Backup file does not exist: ${backupAbsolutePath}`);
  }
  if (backupStats.isSymbolicLink()) {
    throw new Error(`Refusing to read backup symbolic link: ${backupAbsolutePath}`);
  }
  if (!backupStats.isFile()) {
    throw new Error(`Backup path is not a regular file: ${backupAbsolutePath}`);
  }
  return backupAbsolutePath;
}

function resolveRollbackContext(
  audit: AuditLogRecord,
  dataDirRaw: string,
  repo: AutoSkillRepository,
): {
  dataDir: string;
  repoRoot: string;
  target: ResolvedTarget;
  backupAbsolutePath: string;
} {
  if (!audit.targetPath || !audit.targetPath.trim()) {
    throw new Error(`Audit log #${audit.id} has no target file path`);
  }
  if (!audit.backupPath || !audit.backupPath.trim()) {
    throw new Error(`Audit log #${audit.id} has no backup file path`);
  }

  const repoRecord = repo.getRepo(audit.repoId);
  if (!repoRecord) {
    throw new Error(`Repository record not found for audit log #${audit.id}: ${audit.repoId}`);
  }
  const repoRoot = validateRepoRoot(repoRecord.rootPath);
  const backupAbsolutePath = assertSafeBackupFile(dataDirRaw, audit.backupPath);

  const targetAbsolutePath = resolve(audit.targetPath);
  const rel = relative(repoRoot, targetAbsolutePath);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing to roll back outside repository root: ${targetAbsolutePath}`);
  }
  const target: ResolvedTarget = {
    relativePath: rel.split(sep).join("/"),
    absolutePath: targetAbsolutePath,
  };
  assertSafeTarget(repoRoot, target);

  return {
    dataDir: resolve(dataDirRaw),
    repoRoot,
    target,
    backupAbsolutePath,
  };
}

function writeFileAtomically(targetAbsolutePath: string, content: string): void {
  const tmpPath = join(
    dirname(targetAbsolutePath),
    `.${basename(targetAbsolutePath)}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
  );
  try {
    const fd = openSync(tmpPath, "wx", 0o644);
    try {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, targetAbsolutePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures so the original write error is preserved.
    }
    throw error;
  }
}

export function isAuditLogRollbackable(audit: AuditLogRecord, opts: RollbackOptions): boolean {
  if (!audit || !audit.targetPath || !audit.backupPath) return false;
  try {
    resolveRollbackContext(audit, opts.dataDir, opts.repo);
    return true;
  } catch {
    return false;
  }
}

export function previewRollback(auditLogId: number, opts: RollbackOptions): RollbackPreview {
  const audit = opts.repo.getAuditLog(auditLogId);
  if (!audit) {
    throw new Error(`Audit log not found: ${auditLogId}`);
  }
  const ctx = resolveRollbackContext(audit, opts.dataDir, opts.repo);
  const backupContent = readFileSync(ctx.backupAbsolutePath, "utf8");
  const existing = readExistingTarget(ctx.target);
  const unifiedDiff = createUnifiedDiff(existing.content, backupContent, {
    filePath: ctx.target.relativePath,
  });

  const warnings: string[] = [];
  if (!existing.exists) {
    warnings.push(
      `Target file currently does not exist and will be recreated from backup: ${ctx.target.relativePath}`,
    );
  } else if (existing.content === backupContent) {
    warnings.push("Target file already matches the backup content.");
  }

  return {
    auditLogId: audit.id,
    repoId: audit.repoId,
    targetRelativePath: ctx.target.relativePath,
    targetAbsolutePath: ctx.target.absolutePath,
    backupPath: ctx.backupAbsolutePath,
    targetExists: existing.exists,
    nextContent: backupContent,
    unifiedDiff,
    warnings,
  };
}

export function applyRollback(auditLogId: number, opts: RollbackOptions): RollbackResult {
  const audit = opts.repo.getAuditLog(auditLogId);
  if (!audit) {
    throw new Error(`Audit log not found: ${auditLogId}`);
  }
  const ctx = resolveRollbackContext(audit, opts.dataDir, opts.repo);
  const backupContent = readFileSync(ctx.backupAbsolutePath, "utf8");
  const existing = readExistingTarget(ctx.target);
  const unifiedDiff = createUnifiedDiff(existing.content, backupContent, {
    filePath: ctx.target.relativePath,
  });

  // Re-validate immediately before filesystem mutation to narrow TOCTOU windows.
  assertSafeTarget(ctx.repoRoot, ctx.target);
  assertSafeBackupFile(ctx.dataDir, ctx.backupAbsolutePath);

  let safetyBackupPath: string | null = null;
  if (existing.exists) {
    const backupDir = resolveBackupDir(ctx.dataDir, audit.repoId);
    mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const suffix = randomBytes(4).toString("hex");
    safetyBackupPath = join(
      backupDir,
      `${basename(ctx.target.absolutePath)}.${stamp}.${suffix}.bak`,
    );
    assertNoSymlinkAlongPath(resolve(ctx.dataDir, "backups"), safetyBackupPath);
    copyFileSync(ctx.target.absolutePath, safetyBackupPath);
  }

  mkdirSync(dirname(ctx.target.absolutePath), { recursive: true });
  assertNoSymlinkAlongPath(ctx.repoRoot, ctx.target.absolutePath);
  writeFileAtomically(ctx.target.absolutePath, backupContent);

  const rollbackAuditLog = opts.repo.insertAuditLog({
    repoId: audit.repoId,
    action: "rollback",
    targetPath: ctx.target.absolutePath,
    backupPath: safetyBackupPath ?? "",
    detail: {
      sourceAuditLogId: audit.id,
      sourceAction: audit.action,
      restoredFromBackupPath: ctx.backupAbsolutePath,
      targetRelativePath: ctx.target.relativePath,
      bytes: Buffer.byteLength(backupContent, "utf8"),
    },
  });

  return {
    ok: true,
    auditLogId: audit.id,
    repoId: audit.repoId,
    targetRelativePath: ctx.target.relativePath,
    targetAbsolutePath: ctx.target.absolutePath,
    restoredFromBackupPath: ctx.backupAbsolutePath,
    safetyBackupPath,
    unifiedDiff,
    rollbackAuditLog,
  };
}
