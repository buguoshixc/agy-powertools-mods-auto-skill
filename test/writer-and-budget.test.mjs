import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { after, describe, test } from "node:test";

import {
  AutoSkillRepository,
  MANAGED_SECTION_END,
  MANAGED_SECTION_START,
  RULES_AGGREGATE_TOKEN_BUDGET,
  RULE_FILE_MAX_BYTES,
  computeRepoId,
  normalizeRepoPath,
  openAutoSkillDb,
  resolveBackupDir,
} from "../dist/index.js";
import {
  PromotionConflictError,
  applyDemotion,
  applyPromotion,
  applyRollback,
  isAuditLogRollbackable,
  previewDemotion,
  previewPromotion,
  previewRollback,
  removeAgentsMdManagedEntry,
} from "../dist/writer/applier.js";
import {
  estimateTokens,
  scanRepoRulesBudget,
  simulateRuleWriteBudget,
} from "../dist/writer/budget.js";
import { createUnifiedDiff } from "../dist/writer/diff.js";

const tempRoot = mkdtempSync(join(tmpdir(), "agy-auto-skill-writer-"));
after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

let sequence = 0;

function nextDir(prefix) {
  sequence += 1;
  return join(tempRoot, `${prefix}-${sequence}`);
}

function writeText(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

function createEmptyHome() {
  const home = nextDir("home");
  mkdirSync(home, { recursive: true });
  return home;
}

function byRelative(report) {
  return new Map(report.files.map((entry) => [entry.relativePath, entry]));
}

describe("writer/budget: estimateTokens", () => {
  test("estimates CJK-aware tokens with a minimum of 1 for non-empty text", () => {
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens("a"), 1);
    assert.equal(estimateTokens("abcd"), 1);
    assert.equal(estimateTokens("abcde"), 2);
    assert.equal(estimateTokens("   "), 1);
    assert.equal(estimateTokens("中"), 1);
    assert.equal(estimateTokens("中文中文中文"), 4);
    assert.equal(estimateTokens("中文abcde"), 3);
    assert.equal(estimateTokens("a".repeat(24_000)), 6_000);
    assert.equal(estimateTokens("中".repeat(3_000)), 2_000);
  });
});

describe("writer/budget: scanRepoRulesBudget", () => {
  test("scans workspace and global rules, detects includes, deduplicates realpaths, and never mutates files", () => {
    const repo = nextDir("budget-repo");
    const home = nextDir("budget-home");
    const agentsContent =
      "# Agents\n\nSee @[Style](docs/style.md) and @[API](<docs/api spec.md> \"title\").\n" +
      "Duplicate ref: @[Again](docs/style.md).\n";
    const geminiContent = "# Gemini\n\n@[Rule A](.agents/rules/a.md)\n";
    const ruleAContent = "# Rule A\n\n@[Shared](docs/shared.md)\n";
    const ruleBContent = "# Rule B\n\nPlain rule.\n";
    const nestedContent = "# Nested Agents\n";
    const deepContent = "# Depth 3 Agents\n";
    const tooDeepContent = "# Depth 4 Agents (must be skipped)\n";
    const globalAgentsContent = "# Global Agents\n\n@[Global Ref](docs/global.md)\n";
    const globalGeminiContent = "# Global Gemini\n";
    const globalRuleContent = "# Global Rule\n";

    writeText(join(repo, "AGENTS.md"), agentsContent);
    writeText(join(repo, "GEMINI.md"), geminiContent);
    writeText(join(repo, ".agents", "rules", "a.md"), ruleAContent);
    writeText(join(repo, ".agent", "rules", "b.md"), ruleBContent);
    writeText(join(repo, ".agents", "rules", "notes.txt"), "not markdown");
    writeText(join(repo, "packages", "AGENTS.md"), "# Depth 1 Agents\n");
    writeText(join(repo, "packages", "app", "AGENTS.md"), nestedContent);
    writeText(join(repo, "packages", "app", "src", "GEMINI.md"), deepContent);
    writeText(join(repo, "packages", "app", "src", "deep", "AGENTS.md"), tooDeepContent);
    writeText(
      join(repo, "packages", "app", "src", "deep", "too-far", "AGENTS.md"),
      tooDeepContent,
    );
    writeText(join(repo, "node_modules", "pkg", "AGENTS.md"), "# skipped node_modules\n");
    writeText(join(repo, ".git", "AGENTS.md"), "# skipped git\n");
    writeText(join(repo, "dist", "AGENTS.md"), "# skipped dist\n");
    writeText(join(repo, ".venv", "AGENTS.md"), "# skipped venv\n");

    writeText(join(home, ".gemini", "config", "AGENTS.md"), globalAgentsContent);
    writeText(join(home, ".gemini", "config", "GEMINI.md"), globalGeminiContent);
    writeText(join(home, ".gemini", "config", "rules", "global-one.md"), globalRuleContent);
    writeText(join(home, ".gemini", "config", "rules", "ignore.txt"), "not markdown");

    let aliasCreated = false;
    try {
      symlinkSync(
        join(repo, "AGENTS.md"),
        join(repo, ".agents", "rules", "alias.md"),
        "file",
      );
      aliasCreated = true;
    } catch (error) {
      if (!error || (error.code !== "EPERM" && error.code !== "EACCES")) throw error;
    }

    const report = scanRepoRulesBudget(repo, { home });
    assert.equal(report.repoRoot, normalizeRepoPath(repo));
    assert.equal(report.perFileLimitBytes, RULE_FILE_MAX_BYTES);
    assert.equal(report.aggregateTokenBudget, RULES_AGGREGATE_TOKEN_BUDGET);
    assert.equal(report.warn, false);
    assert.equal(report.overBudget, false);
    assert.equal(report.recommendation, "ok");

    const entries = byRelative(report);
    const expectedWorkspace = [
      "AGENTS.md",
      "GEMINI.md",
      ".agents/rules/a.md",
      ".agent/rules/b.md",
      "packages/AGENTS.md",
      "packages/app/AGENTS.md",
      "packages/app/src/GEMINI.md",
    ];
    for (const relativePath of expectedWorkspace) {
      const entry = entries.get(relativePath);
      assert.ok(entry, `missing workspace entry ${relativePath}`);
      assert.equal(entry.scope, "workspace");
      assert.equal(entry.path, join(repo, ...relativePath.split("/")));
      assert.equal(entry.overFileLimit, false);
      assert.equal(entry.nearFileLimit, false);
    }
    assert.equal(entries.has("packages/app/src/deep/AGENTS.md"), false);
    assert.equal(entries.has("packages/app/src/deep/too-far/AGENTS.md"), false);
    assert.equal(entries.has("node_modules/pkg/AGENTS.md"), false);
    assert.equal(entries.has(".git/AGENTS.md"), false);
    assert.equal(entries.has("dist/AGENTS.md"), false);
    assert.equal(entries.has(".venv/AGENTS.md"), false);
    assert.equal(entries.has(".agents/rules/notes.txt"), false);
    if (aliasCreated) {
      assert.equal(entries.has(".agents/rules/alias.md"), false);
      assert.equal(
        report.files.filter((entry) => entry.relativePath === "AGENTS.md").length,
        1,
      );
    }

    assert.equal(entries.get("AGENTS.md").bytes, Buffer.byteLength(agentsContent, "utf8"));
    assert.equal(entries.get("AGENTS.md").estimatedTokens, estimateTokens(agentsContent));
    assert.deepEqual(entries.get("AGENTS.md").includeRefs, [
      "docs/style.md",
      "docs/api spec.md",
    ]);
    assert.deepEqual(entries.get("GEMINI.md").includeRefs, [".agents/rules/a.md"]);
    assert.deepEqual(entries.get(".agents/rules/a.md").includeRefs, ["docs/shared.md"]);

    const globalAgents = entries.get("~/.gemini/config/AGENTS.md");
    const globalGemini = entries.get("~/.gemini/config/GEMINI.md");
    const globalRule = entries.get("~/.gemini/config/rules/global-one.md");
    assert.ok(globalAgents && globalGemini && globalRule);
    assert.equal(globalAgents.scope, "global");
    assert.equal(globalRule.scope, "global");
    assert.deepEqual(globalAgents.includeRefs, ["docs/global.md"]);
    assert.equal(globalAgents.bytes, Buffer.byteLength(globalAgentsContent, "utf8"));
    assert.equal(entries.has("~/.gemini/config/rules/ignore.txt"), false);

    const expectedTotalBytes = report.files.reduce((sum, entry) => sum + entry.bytes, 0);
    const expectedTotalTokens = report.files.reduce(
      (sum, entry) => sum + entry.estimatedTokens,
      0,
    );
    assert.equal(report.totalBytes, expectedTotalBytes);
    assert.equal(report.totalEstimatedTokens, expectedTotalTokens);
    assert.equal(
      report.usageRatio,
      expectedTotalTokens / RULES_AGGREGATE_TOKEN_BUDGET,
    );

    const workspaceOnly = scanRepoRulesBudget(repo, { home, includeGlobal: false });
    assert.ok(workspaceOnly.files.every((entry) => entry.scope === "workspace"));
    assert.equal(workspaceOnly.files.some((entry) => entry.scope === "global"), false);
    assert.equal(
      workspaceOnly.files.length,
      report.files.length - 3,
    );
    assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8"), agentsContent);
    assert.equal(
      readFileSync(join(home, ".gemini", "config", "AGENTS.md"), "utf8"),
      globalAgentsContent,
    );

    assert.throws(() => scanRepoRulesBudget(join(tempRoot, "missing-repo"), { home }));
    const filePath = writeText(join(tempRoot, "not-a-repo.txt"), "x");
    assert.throws(() => scanRepoRulesBudget(filePath, { home }));
  });

  test("reports per-file and aggregate budget warnings and recommendations", () => {
    const home = createEmptyHome();

    const overFileRepo = nextDir("budget-over-file");
    writeText(join(overFileRepo, ".agents", "rules", "huge.md"), "a".repeat(24_001));
    const overFileReport = scanRepoRulesBudget(overFileRepo, { home });
    assert.equal(overFileReport.files.length, 1);
    assert.equal(overFileReport.files[0].overFileLimit, true);
    assert.equal(overFileReport.files[0].nearFileLimit, false);
    assert.equal(overFileReport.files[0].bytes, 24_001);
    assert.equal(overFileReport.warn, true);
    assert.equal(overFileReport.overBudget, true);
    assert.equal(overFileReport.recommendation, "over_budget_demote");

    const atLimitRepo = nextDir("budget-at-limit");
    writeText(join(atLimitRepo, ".agents", "rules", "exact.md"), "a".repeat(24_000));
    const atLimitReport = scanRepoRulesBudget(atLimitRepo, { home });
    assert.equal(atLimitReport.files[0].overFileLimit, false);
    assert.equal(atLimitReport.files[0].nearFileLimit, true);
    assert.equal(atLimitReport.warn, true);
    assert.equal(atLimitReport.overBudget, false);
    assert.equal(atLimitReport.recommendation, "warn_prefer_skill_or_memory");

    const nearRepo = nextDir("budget-near-file");
    writeText(join(nearRepo, ".agents", "rules", "near.md"), "a".repeat(19_200));
    const nearReport = scanRepoRulesBudget(nearRepo, { home });
    assert.equal(nearReport.files[0].nearFileLimit, true);
    assert.equal(nearReport.files[0].overFileLimit, false);
    assert.equal(nearReport.warn, true);
    assert.equal(nearReport.recommendation, "warn_prefer_skill_or_memory");

    const warnAggregateRepo = nextDir("budget-warn-aggregate");
    for (let index = 0; index < 5; index += 1) {
      writeText(
        join(warnAggregateRepo, ".agents", "rules", `r${index}.md`),
        "a".repeat(12_800),
      );
    }
    const warnAggregateReport = scanRepoRulesBudget(warnAggregateRepo, { home });
    assert.equal(warnAggregateReport.totalEstimatedTokens, 16_000);
    assert.equal(warnAggregateReport.usageRatio, 0.8);
    assert.ok(warnAggregateReport.files.every((entry) => !entry.overFileLimit));
    assert.ok(warnAggregateReport.files.every((entry) => !entry.nearFileLimit));
    assert.equal(warnAggregateReport.warn, true);
    assert.equal(warnAggregateReport.overBudget, false);
    assert.equal(warnAggregateReport.recommendation, "warn_prefer_skill_or_memory");

    const overAggregateRepo = nextDir("budget-over-aggregate");
    for (let index = 0; index < 5; index += 1) {
      writeText(
        join(overAggregateRepo, ".agents", "rules", `r${index}.md`),
        "a".repeat(16_000),
      );
    }
    const exactBudgetReport = scanRepoRulesBudget(overAggregateRepo, { home });
    assert.equal(exactBudgetReport.totalEstimatedTokens, 20_000);
    assert.equal(exactBudgetReport.usageRatio, 1);
    assert.equal(exactBudgetReport.warn, true);
    assert.equal(exactBudgetReport.overBudget, false);

    writeText(join(overAggregateRepo, ".agents", "rules", "extra.md"), "x");
    const overAggregateReport = scanRepoRulesBudget(overAggregateRepo, { home });
    assert.equal(overAggregateReport.totalEstimatedTokens, 20_001);
    assert.ok(overAggregateReport.usageRatio > 1);
    assert.ok(overAggregateReport.files.every((entry) => !entry.overFileLimit));
    assert.equal(overAggregateReport.warn, true);
    assert.equal(overAggregateReport.overBudget, true);
    assert.equal(overAggregateReport.recommendation, "over_budget_demote");
  });

  test("simulateRuleWriteBudget accounts for new and replaced files", () => {
    const home = createEmptyHome();
    const repo = nextDir("budget-simulate");
    writeText(join(repo, ".agents", "rules", "a.md"), "a".repeat(4_000));
    const report = scanRepoRulesBudget(repo, { home });
    assert.equal(report.totalEstimatedTokens, 1_000);

    const newTarget = join(repo, ".agents", "rules", "new.md");
    const addingOversized = simulateRuleWriteBudget(report, newTarget, "b".repeat(25_000));
    assert.equal(addingOversized.nextFileBytes, 25_000);
    assert.equal(addingOversized.nextTotalTokens, 7_250);
    assert.equal(addingOversized.nextUsageRatio, 7_250 / 20_000);
    assert.equal(addingOversized.exceedsFileLimit, true);
    assert.equal(addingOversized.exceedsAggregateBudget, false);
    assert.equal(addingOversized.warn, true);

    const existingTarget = join(repo, ".agents", "rules", "a.md");
    const replacing = simulateRuleWriteBudget(report, existingTarget, "c".repeat(8_000));
    assert.equal(replacing.nextFileBytes, 8_000);
    assert.equal(replacing.nextTotalTokens, 2_000);
    assert.equal(replacing.nextUsageRatio, 0.1);
    assert.equal(replacing.exceedsFileLimit, false);
    assert.equal(replacing.exceedsAggregateBudget, false);
    assert.equal(replacing.warn, false);

    const addingShorter = simulateRuleWriteBudget(report, existingTarget, "c".repeat(400));
    assert.equal(addingShorter.nextTotalTokens, 100);
    assert.equal(addingShorter.warn, false);

    const exceedsAggregate = simulateRuleWriteBudget(report, newTarget, "d".repeat(76_004));
    assert.equal(exceedsAggregate.nextTotalTokens, 20_001);
    assert.equal(exceedsAggregate.exceedsAggregateBudget, true);
    assert.equal(exceedsAggregate.exceedsFileLimit, true);
    assert.equal(exceedsAggregate.warn, true);
  });
});

describe("writer/diff: createUnifiedDiff", () => {
  test("returns empty string for identical text and line-equivalent CRLF text", () => {
    assert.equal(createUnifiedDiff("", ""), "");
    assert.equal(createUnifiedDiff("a\nb\n", "a\nb\n"), "");
    assert.equal(createUnifiedDiff("a\r\nb\r\n", "a\nb\n"), "");
  });

  test("renders new file creation with unified diff headers and hunk", () => {
    const diff = createUnifiedDiff("", "line1\nline2\n", {
      filePath: ".agents/rules/new.md",
    });
    assert.ok(
      diff.startsWith(
        "--- a/.agents/rules/new.md\n+++ b/.agents/rules/new.md\n",
      ),
    );
    assert.ok(diff.includes("@@ -0,0 +1,2 @@\n"));
    assert.ok(diff.includes("+line1\n+line2\n"));
    assert.equal(diff.includes("\n-line1"), false);
  });

  test("renders LCS-based modifications with context instead of replacing everything", () => {
    const oldText = "a\nb\nc\nd\ne\n";
    const newText = "a\nB\nc\nD\ne\n";
    const diff = createUnifiedDiff(oldText, newText, { filePath: "AGENTS.md" });
    assert.ok(diff.startsWith("--- a/AGENTS.md\n+++ b/AGENTS.md\n"));
    assert.ok(diff.includes("@@ -1,5 +1,5 @@\n"));
    assert.ok(diff.includes("-b\n"));
    assert.ok(diff.includes("+B\n"));
    assert.ok(diff.includes("-d\n"));
    assert.ok(diff.includes("+D\n"));
    assert.ok(diff.includes(" a\n"));
    assert.ok(diff.includes(" c\n"));
    assert.ok(diff.includes(" e\n"));
    assert.equal(diff.includes("-c\n"), false);
    assert.equal(diff.includes("+a\n"), false);
  });

  test("aligns insertions and deletions with LCS and supports deletions to empty", () => {
    const oldText = "l1\nl2\nl3\nl4\nl5\n";
    const newText = "l1\nl2\nnew\nl3\nl5\n";
    const diff = createUnifiedDiff(oldText, newText, { filePath: "rules.md" });
    assert.ok(diff.includes(" l2\n+new\n l3\n-l4\n l5\n"));
    assert.equal(diff.includes("-l3"), false);
    assert.equal(diff.includes("+l2"), false);

    const deletion = createUnifiedDiff("a\nb\n", "", { filePath: "old.md" });
    assert.ok(deletion.startsWith("--- a/old.md\n+++ b/old.md\n"));
    assert.ok(deletion.includes("@@ -1,2 +0,0 @@\n"));
    assert.ok(deletion.includes("-a\n-b\n"));
    assert.equal(deletion.includes("\n+a"), false);
  });

  test("splits hunks with contextLines and uses \\n normalized paths", () => {
    const oldLines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
    const newLines = [...oldLines];
    newLines[1] = "changed 2";
    newLines[9] = "changed 10";
    const diff = createUnifiedDiff(`${oldLines.join("\n")}\n`, `${newLines.join("\n")}\n`, {
      filePath: "sub\\AGENTS.md",
      contextLines: 1,
    });
    assert.ok(diff.startsWith("--- a/sub/AGENTS.md\n+++ b/sub/AGENTS.md\n"));
    assert.equal(diff.match(/^@@ /gm).length, 2);
    assert.ok(diff.includes("@@ -1,3 +1,3 @@\n"));
    assert.ok(diff.includes("@@ -9,2 +9,2 @@\n"));
    assert.ok(diff.includes("-line 2\n+changed 2\n"));
    assert.ok(diff.includes("-line 10\n+changed 10\n"));
  });
});

function setupPromotionEnv(t, prefix = "promo") {
  const root = nextDir(prefix);
  const repoDir = join(root, "repo");
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const dbHandle = openAutoSkillDb(join(dataDir, "auto-skill.db"));
  t.after(() => dbHandle.close());
  const repository = new AutoSkillRepository(dbHandle.db);
  const normalizedRepo = normalizeRepoPath(repoDir);
  const repoId = computeRepoId(normalizedRepo);
  repository.upsertRepo({ rootPath: normalizedRepo });
  return { root, repoDir: normalizedRepo, dataDir, homeDir, dbHandle, repository, repoId };
}

function baseRequest(env, overrides = {}) {
  return {
    repoRoot: env.repoDir,
    dataDir: env.dataDir,
    targetTier: "rule",
    title: "Fix Docker build cache permission",
    problemSummary: "Docker build fails with EACCES on the buildkit cache directory.",
    errorSignature: "EACCES permission denied buildkit cache",
    resolutionSummary: "Reset buildkit cache ownership with chown and rebuild.",
    tags: ["docker", "permissions"],
    home: env.homeDir,
    ...overrides,
  };
}

function createCandidate(env, overrides = {}) {
  return env.repository.upsertCandidate({
    repoId: env.repoId,
    conversationId: "conv-writer-test",
    signalType: "error_fix_loop",
    recommendedTier: "rule",
    confidence: 0.9,
    fingerprint: `fp-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    title: "Candidate title",
    problemSummary: "Candidate problem",
    errorSignature: "EACCES permission denied",
    resolutionSummary: "Candidate resolution",
    draftMarkdown: "# Candidate draft",
    ...overrides,
  }).candidate;
}

describe("writer/applier: rule_file promotion", () => {
  test("preview is read-only and apply writes atomically, redacts secrets, backs up, and records state", (t) => {
    const env = setupPromotionEnv(t, "rule-file");
    const candidate = createCandidate(env, { recommendedTier: "rule" });
    const secretKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
    const req = baseRequest(env, {
      slug: "docker-build-cache",
      candidateId: candidate.id,
      problemSummary:
        "Docker build fails with EACCES on the cache directory using token=super-secret-token-value.",
      resolutionSummary: `Run ownership fix with OPENAI_API_KEY=${secretKey} and password=hunter2, then rebuild.`,
      tags: ["docker", "permissions", "token=tag-secret-value"],
    });

    const preview = previewPromotion(req);
    const expectedRelative = ".agents/rules/auto-skill-docker-build-cache.md";
    const expectedAbsolute = join(
      env.repoDir,
      ".agents",
      "rules",
      "auto-skill-docker-build-cache.md",
    );
    assert.equal(preview.targetTier, "rule");
    assert.equal(preview.targetRelativePath, expectedRelative);
    assert.equal(preview.targetAbsolutePath, expectedAbsolute);
    assert.equal(preview.exists, false);
    assert.equal(
      preview.unifiedDiff.startsWith(
        `--- a/${expectedRelative}\n+++ b/${expectedRelative}\n`,
      ),
      true,
    );
    assert.ok(preview.nextContent.includes("# Fix Docker build cache permission"));
    assert.ok(preview.nextContent.includes("## Problem"));
    assert.ok(preview.nextContent.includes("## Resolution"));
    assert.ok(preview.nextContent.includes("[REDACTED]"));
    for (const leaked of [secretKey, "super-secret-token-value", "hunter2", "tag-secret-value"]) {
      assert.equal(preview.nextContent.includes(leaked), false, `secret leaked: ${leaked}`);
    }
    assert.ok(preview.budgetBefore);
    assert.equal(preview.budgetBefore.files.length, 0);
    assert.ok(preview.budgetImpact);
    assert.equal(
      preview.budgetImpact.nextFileBytes,
      Buffer.byteLength(preview.nextContent, "utf8"),
    );
    assert.equal(preview.budgetImpact.exceedsFileLimit, false);
    assert.deepEqual(preview.warnings, []);
    assert.equal(existsSync(join(env.repoDir, ".agents")), false);

    const result = applyPromotion(req, env.repository);
    assert.equal(result.ok, true);
    assert.equal(result.targetRelativePath, expectedRelative);
    assert.equal(result.backupPath, null);
    assert.equal(result.unifiedDiff, preview.unifiedDiff);
    assert.equal(result.lesson.tier, "rule");
    assert.equal(result.lesson.repoId, env.repoId);
    assert.equal(result.lesson.slug, "docker-build-cache");
    assert.equal(result.lesson.status, "active");
    assert.equal(result.lesson.targetPath, expectedRelative);
    assert.equal(result.lesson.sourceCandidateId, candidate.id);
    assert.deepEqual(result.lesson.tags, ["docker", "permissions", "token=[REDACTED]"]);
    assert.ok(result.lesson.problem.includes("[REDACTED]"));
    assert.ok(result.lesson.solution.includes("[REDACTED]"));
    assert.equal(result.lesson.problem.includes("super-secret-token-value"), false);
    assert.equal(result.lesson.solution.includes(secretKey), false);
    assert.equal(result.lesson.solution.includes("hunter2"), false);

    const written = readFileSync(expectedAbsolute, "utf8");
    assert.equal(written, preview.nextContent);
    assert.equal(written.includes(secretKey), false);
    assert.equal(env.repository.getCandidate(candidate.id).status, "approved_rule");
    assert.equal(env.repository.getLesson(result.lesson.id).targetPath, expectedRelative);
    assert.deepEqual(readdirSync(join(env.repoDir, ".agents", "rules")), [
      "auto-skill-docker-build-cache.md",
    ]);

    const audits = env.repository.listAuditLogs({
      repoId: env.repoId,
      action: "apply_rule",
    });
    assert.equal(audits.length, 1);
    assert.equal(audits[0].targetPath, expectedAbsolute);
    assert.equal(audits[0].backupPath, "");
    assert.equal(audits[0].detail.lessonId, result.lesson.id);
    assert.equal(audits[0].detail.slug, "docker-build-cache");
    assert.equal(audits[0].detail.targetRelativePath, expectedRelative);

    const updateReq = baseRequest(env, {
      slug: "docker-build-cache",
      title: "Fix Docker build cache permission v2",
      resolutionSummary: "Updated resolution: prune the build cache and rebuild.",
    });
    const updatePreview = previewPromotion(updateReq);
    assert.equal(updatePreview.exists, true);
    assert.ok(updatePreview.unifiedDiff.includes("-# Fix Docker build cache permission\n"));
    assert.ok(updatePreview.unifiedDiff.includes("+# Fix Docker build cache permission v2\n"));
    assert.ok(
      updatePreview.warnings.some((warning) => /already exists/i.test(warning)),
    );
    assert.equal(updatePreview.budgetBefore.files.length, 1);
    assert.equal(updatePreview.budgetBefore.files[0].relativePath, expectedRelative);
    assert.equal(
      updatePreview.budgetImpact.nextTotalTokens,
      estimateTokens(updatePreview.nextContent),
    );

    const updated = applyPromotion(updateReq, env.repository);
    assert.equal(updated.ok, true);
    assert.ok(updated.backupPath);
    const backupDir = resolve(resolveBackupDir(env.dataDir, env.repoId));
    assert.ok(updated.backupPath.startsWith(`${backupDir}${sep}`));
    assert.equal(existsSync(updated.backupPath), true);
    assert.equal(readFileSync(updated.backupPath, "utf8"), written);
    assert.equal(readFileSync(expectedAbsolute, "utf8"), updatePreview.nextContent);
    assert.equal(env.repository.listAuditLogs({ repoId: env.repoId, action: "apply_rule" }).length, 2);
    const latestAudit = env.repository.listAuditLogs({
      repoId: env.repoId,
      action: "apply_rule",
    })[0];
    assert.equal(latestAudit.backupPath, updated.backupPath);
    assert.equal(latestAudit.detail.lessonId, updated.lesson.id);
    assert.deepEqual(readdirSync(join(env.repoDir, ".agents", "rules")), [
      "auto-skill-docker-build-cache.md",
    ]);
  });
});

describe("writer/applier: AGENTS.md managed block promotion", () => {
  test("appends and idempotently updates entries without altering user text outside markers", (t) => {
    const env = setupPromotionEnv(t, "agents-block");
    const initial =
      "# Team Agents\n\n" +
      "Keep this user introduction intact.\n\n" +
      `${MANAGED_SECTION_START}\n` +
      "Old generated rule text\n" +
      `${MANAGED_SECTION_END}\n\n` +
      "Keep this footer intact.\n";
    writeText(join(env.repoDir, "AGENTS.md"), initial);
    const prefix = initial.slice(0, initial.indexOf(MANAGED_SECTION_START));
    const suffix = initial.slice(initial.indexOf(MANAGED_SECTION_END) + MANAGED_SECTION_END.length);

    const reqA = baseRequest(env, {
      ruleMode: "agents_md_block",
      slug: "managed-rule-a",
      title: "Managed Rule A",
      resolutionSummary: "Apply managed resolution A.",
    });
    const previewA = previewPromotion(reqA);
    assert.equal(previewA.targetTier, "rule");
    assert.equal(previewA.targetRelativePath, "AGENTS.md");
    assert.equal(previewA.targetAbsolutePath, join(env.repoDir, "AGENTS.md"));
    assert.equal(previewA.exists, true);
    assert.ok(previewA.budgetBefore);
    assert.equal(previewA.budgetBefore.files[0].relativePath, "AGENTS.md");
    assert.ok(previewA.budgetImpact);
    assert.ok(
      previewA.budgetImpact.nextTotalTokens === estimateTokens(previewA.nextContent),
    );
    assert.ok(previewA.nextContent.startsWith(prefix));
    assert.ok(previewA.nextContent.endsWith(suffix));
    assert.ok(previewA.nextContent.includes(MANAGED_SECTION_START));
    assert.ok(previewA.nextContent.includes(MANAGED_SECTION_END));
    assert.ok(previewA.nextContent.includes("## Resolution"));
    assert.ok(previewA.nextContent.includes("Apply managed resolution A."));
    assert.ok(previewA.nextContent.includes("Old generated rule text"));
    assert.equal(previewA.nextContent.includes("agy-auto-skill:entry:old-entry:start"), false);
    assert.ok(previewA.nextContent.includes("agy-auto-skill:entry:managed-rule-a:start"));
    assert.ok(previewA.unifiedDiff.startsWith("--- a/AGENTS.md\n+++ b/AGENTS.md\n"));
    assert.equal(readFileSync(join(env.repoDir, "AGENTS.md"), "utf8"), initial);

    const appliedA = applyPromotion(reqA, env.repository);
    assert.equal(appliedA.ok, true);
    assert.equal(appliedA.targetRelativePath, "AGENTS.md");
    assert.ok(appliedA.backupPath);
    assert.equal(readFileSync(appliedA.backupPath, "utf8"), initial);
    assert.equal(readFileSync(join(env.repoDir, "AGENTS.md"), "utf8"), previewA.nextContent);
    assert.equal(appliedA.lesson.tier, "rule");
    assert.equal(appliedA.lesson.targetPath, "AGENTS.md");

    const repeatPreview = previewPromotion(reqA);
    assert.equal(repeatPreview.exists, true);
    assert.equal(repeatPreview.nextContent, previewA.nextContent);
    assert.equal(repeatPreview.unifiedDiff, "");
    const repeatApply = applyPromotion(reqA, env.repository);
    assert.equal(repeatApply.ok, true);
    assert.ok(repeatApply.backupPath);
    assert.equal(readFileSync(join(env.repoDir, "AGENTS.md"), "utf8"), previewA.nextContent);
    let current = readFileSync(join(env.repoDir, "AGENTS.md"), "utf8");
    assert.ok(current.startsWith(prefix));
    assert.ok(current.endsWith(suffix));
    assert.equal(
      current.split("<!-- agy-auto-skill:entry:managed-rule-a:start -->").length - 1,
      1,
    );

    const reqB = baseRequest(env, {
      ruleMode: "agents_md_block",
      slug: "managed-rule-b",
      title: "Managed Rule B",
      resolutionSummary: "Apply managed resolution B.",
    });
    const appliedB = applyPromotion(reqB, env.repository);
    assert.equal(appliedB.ok, true);
    current = readFileSync(join(env.repoDir, "AGENTS.md"), "utf8");
    assert.ok(current.startsWith(prefix));
    assert.ok(current.endsWith(suffix));
    assert.ok(current.includes("agy-auto-skill:entry:managed-rule-a:start"));
    assert.ok(current.includes("agy-auto-skill:entry:managed-rule-b:start"));
    assert.ok(current.includes("Apply managed resolution B."));
    const blockBStart = current.indexOf("agy-auto-skill:entry:managed-rule-b:start");
    const blockBEnd = current.indexOf("agy-auto-skill:entry:managed-rule-b:end");
    const entryBText = current.slice(blockBStart, blockBEnd);

    const updatedAReq = baseRequest(env, {
      ruleMode: "agents_md_block",
      slug: "managed-rule-a",
      title: "Managed Rule A Updated",
      resolutionSummary: "Apply updated managed resolution A.",
    });
    const updatedAPreview = previewPromotion(updatedAReq);
    assert.ok(updatedAPreview.nextContent.startsWith(prefix));
    assert.ok(updatedAPreview.nextContent.endsWith(suffix));
    assert.ok(updatedAPreview.nextContent.includes("Apply updated managed resolution A."));
    assert.equal(updatedAPreview.nextContent.includes("Apply managed resolution A."), false);
    const updatedA = applyPromotion(updatedAReq, env.repository);
    assert.equal(updatedA.ok, true);
    current = readFileSync(join(env.repoDir, "AGENTS.md"), "utf8");
    assert.equal(current, updatedAPreview.nextContent);
    assert.equal(
      current.split("<!-- agy-auto-skill:entry:managed-rule-a:start -->").length - 1,
      1,
    );
    const updatedBStart = current.indexOf("agy-auto-skill:entry:managed-rule-b:start");
    const updatedBEnd = current.indexOf("agy-auto-skill:entry:managed-rule-b:end");
    assert.equal(current.slice(updatedBStart, updatedBEnd), entryBText);
  });

  test("creates AGENTS.md with a managed block when missing and rejects malformed markers", (t) => {
    const env = setupPromotionEnv(t, "agents-append");
    const req = baseRequest(env, {
      ruleMode: "agents_md_block",
      slug: "first-rule",
      title: "First Managed Rule",
    });
    const preview = previewPromotion(req);
    assert.equal(preview.exists, false);
    assert.equal(preview.targetRelativePath, "AGENTS.md");
    assert.ok(preview.nextContent.startsWith(`${MANAGED_SECTION_START}\n`));
    assert.ok(preview.nextContent.endsWith(`${MANAGED_SECTION_END}\n`));
    assert.equal(existsSync(join(env.repoDir, "AGENTS.md")), false);
    const result = applyPromotion(req, env.repository);
    assert.equal(result.backupPath, null);
    assert.equal(readFileSync(join(env.repoDir, "AGENTS.md"), "utf8"), preview.nextContent);

    const malformedEnv = setupPromotionEnv(t, "agents-malformed");
    writeText(
      join(malformedEnv.repoDir, "AGENTS.md"),
      `# Broken\n\n${MANAGED_SECTION_START}\nno end marker\n`,
    );
    const malformedReq = baseRequest(malformedEnv, {
      ruleMode: "agents_md_block",
      slug: "broken-rule",
    });
    assert.throws(() => previewPromotion(malformedReq), /unmatched/i);
    assert.throws(() => applyPromotion(malformedReq, malformedEnv.repository), /unmatched/i);
  });
});

describe("writer/applier: skill promotion and frontmatter", () => {
  test("writes .agents/skills/<slug>/SKILL.md with frontmatter and approves the candidate", (t) => {
    const env = setupPromotionEnv(t, "skill");
    const candidate = createCandidate(env, {
      recommendedTier: "skill",
      fingerprint: "fp-skill-1",
    });
    const req = baseRequest(env, {
      targetTier: "skill",
      slug: "docker-cache-skill",
      candidateId: candidate.id,
      title: "Docker Cache Skill",
      resolutionSummary: "Step 1: inspect cache. Step 2: rebuild.",
    });
    const preview = previewPromotion(req);
    assert.equal(preview.targetTier, "skill");
    assert.equal(preview.targetRelativePath, ".agents/skills/docker-cache-skill/SKILL.md");
    assert.equal(
      preview.targetAbsolutePath,
      join(env.repoDir, ".agents", "skills", "docker-cache-skill", "SKILL.md"),
    );
    assert.equal(preview.exists, false);
    assert.equal(preview.budgetBefore, null);
    assert.equal(preview.budgetImpact, null);
    assert.deepEqual(preview.warnings, []);
    assert.ok(preview.nextContent.startsWith("---\n"));
    const frontmatter = preview.nextContent.slice(4, preview.nextContent.indexOf("\n---\n"));
    assert.match(frontmatter, /^name:\s*docker-cache-skill$/m);
    assert.match(frontmatter, /^description:\s*.+/m);
    assert.ok(preview.nextContent.includes("Step 1: inspect cache. Step 2: rebuild."));
    assert.ok(
      preview.unifiedDiff.startsWith(
        "--- a/.agents/skills/docker-cache-skill/SKILL.md\n+++ b/.agents/skills/docker-cache-skill/SKILL.md\n",
      ),
    );
    assert.equal(existsSync(join(env.repoDir, ".agents")), false);

    const result = applyPromotion(req, env.repository);
    assert.equal(result.ok, true);
    assert.equal(result.lesson.tier, "skill");
    assert.equal(result.lesson.targetPath, ".agents/skills/docker-cache-skill/SKILL.md");
    assert.equal(result.backupPath, null);
    assert.equal(
      readFileSync(
        join(env.repoDir, ".agents", "skills", "docker-cache-skill", "SKILL.md"),
        "utf8",
      ),
      preview.nextContent,
    );
    assert.equal(env.repository.getCandidate(candidate.id).status, "approved_skill");
    assert.equal(
      env.repository.listAuditLogs({ repoId: env.repoId, action: "apply_skill" }).length,
      1,
    );
  });

  test("ensures frontmatter for custom skill markdown and redacts secrets", (t) => {
    const env = setupPromotionEnv(t, "skill-custom");
    const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";
    const reqPlain = baseRequest(env, {
      targetTier: "skill",
      slug: "custom-skill",
      title: "Custom Skill With Steps",
      markdownContent: `# Custom Workflow\n\nUse key ${secret} carefully.\n\n## Steps\n\n1. Do it.\n`,
    });
    const previewPlain = previewPromotion(reqPlain);
    assert.ok(previewPlain.nextContent.startsWith("---\n"));
    const fmPlain = previewPlain.nextContent.slice(
      4,
      previewPlain.nextContent.indexOf("\n---\n"),
    );
    assert.match(fmPlain, /^name:\s*custom-skill$/m);
    assert.match(fmPlain, /^description:\s*.+/m);
    assert.ok(previewPlain.nextContent.includes("# Custom Workflow"));
    assert.ok(previewPlain.nextContent.includes("[REDACTED]"));
    assert.equal(previewPlain.nextContent.includes(secret), false);
    const appliedPlain = applyPromotion(reqPlain, env.repository);
    assert.equal(appliedPlain.ok, true);
    assert.equal(
      readFileSync(
        join(env.repoDir, ".agents", "skills", "custom-skill", "SKILL.md"),
        "utf8",
      ),
      previewPlain.nextContent,
    );

    const reqExisting = baseRequest(env, {
      targetTier: "skill",
      slug: "existing-frontmatter",
      title: "Fallback Description",
      markdownContent:
        "---\nname: keep-my-name\ntitle: Extra\n---\n\n# Body\n\nKeep this body.\n",
    });
    const previewExisting = previewPromotion(reqExisting);
    const fmExisting = previewExisting.nextContent.slice(
      4,
      previewExisting.nextContent.indexOf("\n---\n"),
    );
    assert.match(fmExisting, /^name:\s*keep-my-name$/m);
    assert.match(fmExisting, /^description:\s*.+/m);
    assert.ok(fmExisting.includes("title: Extra"));
    assert.ok(previewExisting.nextContent.includes("# Body\n\nKeep this body.\n"));
    const appliedExisting = applyPromotion(reqExisting, env.repository);
    assert.equal(appliedExisting.ok, true);
    const repeatPreview = previewPromotion(reqExisting);
    assert.equal(repeatPreview.unifiedDiff, "");
    assert.equal(repeatPreview.nextContent, previewExisting.nextContent);
  });
});

describe("writer/applier: validation and safety", () => {
  test("rejects invalid slugs and traversal attempts without creating files", (t) => {
    const env = setupPromotionEnv(t, "validation-slugs");
    for (const slug of ["../escape", "..", "Bad_Slug", "a", "foo/bar", "UPPER-CASE"]) {
      for (const targetTier of ["rule", "skill"]) {
        const req = baseRequest(env, { targetTier, slug });
        assert.throws(() => previewPromotion(req), /Invalid slug/i, `${targetTier}:${slug}`);
        assert.throws(() => applyPromotion(req, env.repository), /Invalid slug/i);
      }
      const blockReq = baseRequest(env, {
        ruleMode: "agents_md_block",
        slug,
      });
      assert.throws(() => previewPromotion(blockReq), /Invalid slug/i);
    }
    assert.equal(existsSync(join(env.repoDir, ".agents")), false);
    assert.equal(existsSync(join(env.repoDir, "AGENTS.md")), false);
    assert.equal(existsSync(join(env.root, "escape.md")), false);
    assert.equal(existsSync(join(env.root, "outside")), false);
  });

  test("rejects missing repository roots and forbidden agy-powertools targets", (t) => {
    const env = setupPromotionEnv(t, "validation-forbidden");
    const missingRoot = join(tempRoot, "missing-root");
    assert.throws(
      () => previewPromotion(baseRequest(env, { repoRoot: missingRoot })),
      /does not exist/i,
    );
    const fileRoot = writeText(join(tempRoot, "repo-file-root.txt"), "not a directory");
    assert.throws(
      () => previewPromotion(baseRequest(env, { repoRoot: fileRoot })),
      /not a directory/i,
    );

    const forbiddenRoot = join(tempRoot, "agy-powertools", "demo-repo");
    mkdirSync(forbiddenRoot, { recursive: true });
    const forbiddenEnv = { ...env, repoDir: forbiddenRoot, homeDir: env.homeDir };
    for (const req of [
      baseRequest(forbiddenEnv, { slug: "forbidden-rule" }),
      baseRequest(forbiddenEnv, {
        ruleMode: "agents_md_block",
        slug: "forbidden-block",
      }),
      baseRequest(forbiddenEnv, { targetTier: "skill", slug: "forbidden-skill" }),
    ]) {
      assert.throws(() => previewPromotion(req), /forbidden/i);
      assert.throws(() => applyPromotion(req, env.repository), /forbidden/i);
    }
    assert.deepEqual(readdirSync(forbiddenRoot), []);
  });

  test("rejects symlinked parent directories and symlinked targets", (t) => {
    const root = nextDir("validation-symlink");
    const outsideDir = join(root, "outside");
    const repoDir = join(root, "repo");
    const homeDir = join(root, "home");
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    const dbHandle = openAutoSkillDb(join(root, "data", "auto-skill.db"));
    t.after(() => dbHandle.close());
    const repository = new AutoSkillRepository(dbHandle.db);
    const env = {
      root,
      repoDir: normalizeRepoPath(repoDir),
      dataDir: join(root, "data"),
      homeDir,
      repository,
      repoId: computeRepoId(normalizeRepoPath(repoDir)),
    };

    try {
      symlinkSync(
        outsideDir,
        join(repoDir, ".agents"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      if (error && (error.code === "EPERM" || error.code === "EACCES")) {
        t.skip(`symlink creation is not permitted on this platform: ${error.code}`);
        return;
      }
      throw error;
    }

    const req = baseRequest(env, { slug: "symlink-escape" });
    assert.throws(() => previewPromotion(req), /outside repository root|symbolic link/i);
    assert.throws(() => applyPromotion(req, repository), /outside repository root|symbolic link/i);
    assert.deepEqual(readdirSync(outsideDir), []);

    const insideRepo = join(root, "repo-inside-link");
    const insideReal = join(insideRepo, "real-agents");
    mkdirSync(insideReal, { recursive: true });
    try {
      symlinkSync(
        insideReal,
        join(insideRepo, ".agents"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      if (!error || (error.code !== "EPERM" && error.code !== "EACCES")) throw error;
    }
    if (existsSync(join(insideRepo, ".agents"))) {
      const insideEnv = { ...env, repoDir: normalizeRepoPath(insideRepo) };
      assert.throws(
        () => previewPromotion(baseRequest(insideEnv, { slug: "inside-link" })),
        /symbolic link/i,
      );
    }

    const targetLinkRepo = join(root, "repo-target-link");
    const targetLinkRealDir = join(targetLinkRepo, ".agents", "rules");
    mkdirSync(targetLinkRealDir, { recursive: true });
    const outsideFile = writeText(join(outsideDir, "outside-target.md"), "outside contents");
    let targetLinkCreated = false;
    try {
      symlinkSync(
        outsideFile,
        join(targetLinkRealDir, "auto-skill-target-link.md"),
        "file",
      );
      targetLinkCreated = true;
    } catch (error) {
      if (!error || (error.code !== "EPERM" && error.code !== "EACCES")) throw error;
    }
    if (targetLinkCreated) {
      const targetEnv = { ...env, repoDir: normalizeRepoPath(targetLinkRepo) };
      const targetReq = baseRequest(targetEnv, { slug: "target-link" });
      assert.throws(() => previewPromotion(targetReq), /symbolic link/i);
      assert.throws(() => applyPromotion(targetReq, repository), /symbolic link/i);
      assert.equal(readFileSync(outsideFile, "utf8"), "outside contents");
    }
  });
});

describe("writer/applier: memory promotion", () => {
  test("memory preview writes no repo file and apply records lesson, candidate, and audit", (t) => {
    const env = setupPromotionEnv(t, "memory");
    const candidate = createCandidate(env, {
      recommendedTier: "memory",
      fingerprint: "fp-memory-1",
    });
    const req = baseRequest(env, {
      targetTier: "memory",
      slug: "docker-memory",
      candidateId: candidate.id,
      problemSummary: "Memory problem with password=memory-secret-value.",
      resolutionSummary: "Memory resolution.",
    });
    const preview = previewPromotion(req);
    assert.equal(preview.targetTier, "memory");
    assert.equal(preview.targetRelativePath, null);
    assert.equal(preview.targetAbsolutePath, null);
    assert.equal(preview.exists, false);
    assert.equal(preview.unifiedDiff, "");
    assert.equal(preview.budgetBefore, null);
    assert.equal(preview.budgetImpact, null);
    assert.deepEqual(preview.warnings, []);
    assert.ok(preview.nextContent.includes("[REDACTED]"));
    assert.equal(preview.nextContent.includes("memory-secret-value"), false);

    const result = applyPromotion(req, env.repository);
    assert.equal(result.ok, true);
    assert.equal(result.targetRelativePath, null);
    assert.equal(result.backupPath, null);
    assert.equal(result.unifiedDiff, "");
    assert.equal(result.lesson.tier, "memory");
    assert.equal(result.lesson.targetPath, "");
    assert.equal(result.lesson.repoId, env.repoId);
    assert.ok(result.lesson.problem.includes("[REDACTED]"));
    assert.equal(result.lesson.problem.includes("memory-secret-value"), false);
    assert.equal(env.repository.getCandidate(candidate.id).status, "approved_memory");
    assert.deepEqual(readdirSync(env.repoDir), []);
    const audits = env.repository.listAuditLogs({
      repoId: env.repoId,
      action: "apply_memory",
    });
    assert.equal(audits.length, 1);
    assert.equal(audits[0].targetPath, "");
    assert.equal(audits[0].backupPath, "");
    assert.equal(audits[0].detail.tier, "memory");
    assert.equal(audits[0].detail.lessonId, result.lesson.id);
  });
});

describe("writer/applier: safe backup rollback", () => {
  test("previews read-only diff, applies rollback with safety backup, and supports rolling back a rollback", (t) => {
    const env = setupPromotionEnv(t, "rollback-ok");
    const slug = "rollback-demo";
    const targetAbsolute = join(env.repoDir, ".agents", "rules", `auto-skill-${slug}.md`);

    const v1 = applyPromotion(
      baseRequest(env, {
        slug,
        title: "Version 1 rule",
        resolutionSummary: "Use pnpm test in v1.",
      }),
      env.repository,
    );
    assert.equal(v1.backupPath, null);
    const contentV1 = readFileSync(targetAbsolute, "utf8");

    const v2 = applyPromotion(
      baseRequest(env, {
        slug,
        title: "Version 2 rule",
        resolutionSummary: "Use pnpm test --filter api in v2.",
      }),
      env.repository,
    );
    assert.ok(v2.backupPath);
    const contentV2 = readFileSync(targetAbsolute, "utf8");
    assert.notEqual(contentV1, contentV2);

    const audits = env.repository.listAuditLogs({ repoId: env.repoId, action: "apply_rule" });
    const v2Audit = audits[0];
    const v1Audit = audits[1];
    assert.equal(
      isAuditLogRollbackable(v1Audit, { dataDir: env.dataDir, repo: env.repository }),
      false,
    );
    assert.equal(
      isAuditLogRollbackable(v2Audit, { dataDir: env.dataDir, repo: env.repository }),
      true,
    );

    const preview = previewRollback(v2Audit.id, { dataDir: env.dataDir, repo: env.repository });
    assert.equal(preview.auditLogId, v2Audit.id);
    assert.equal(preview.targetRelativePath, `.agents/rules/auto-skill-${slug}.md`);
    assert.equal(preview.targetExists, true);
    assert.equal(preview.nextContent, contentV1);
    assert.ok(preview.unifiedDiff.includes("-# Version 2 rule\n"));
    assert.ok(preview.unifiedDiff.includes("+# Version 1 rule\n"));
    assert.equal(readFileSync(targetAbsolute, "utf8"), contentV2, "preview must be read-only");

    const applied = applyRollback(v2Audit.id, { dataDir: env.dataDir, repo: env.repository });
    assert.equal(applied.ok, true);
    assert.equal(applied.targetRelativePath, `.agents/rules/auto-skill-${slug}.md`);
    assert.equal(applied.restoredFromBackupPath, v2Audit.backupPath);
    assert.ok(applied.safetyBackupPath);
    assert.equal(readFileSync(applied.safetyBackupPath, "utf8"), contentV2);
    assert.equal(readFileSync(targetAbsolute, "utf8"), contentV1);
    assert.equal(applied.rollbackAuditLog.action, "rollback");
    assert.equal(applied.rollbackAuditLog.backupPath, applied.safetyBackupPath);
    assert.equal(applied.rollbackAuditLog.detail.sourceAuditLogId, v2Audit.id);

    // Rolling back the rollback audit log restores v2 cleanly.
    assert.equal(
      isAuditLogRollbackable(applied.rollbackAuditLog, {
        dataDir: env.dataDir,
        repo: env.repository,
      }),
      true,
    );
    const redo = applyRollback(applied.rollbackAuditLog.id, {
      dataDir: env.dataDir,
      repo: env.repository,
    });
    assert.equal(redo.ok, true);
    assert.equal(readFileSync(targetAbsolute, "utf8"), contentV2);
  });

  test("rejects out-of-bounds backups, symlinked backups, and unsafe target paths", (t) => {
    const env = setupPromotionEnv(t, "rollback-guard");
    const targetAbsolute = join(env.repoDir, ".agents", "rules", "auto-skill-guard.md");
    writeText(targetAbsolute, "# Current\n");

    // 1. Backup outside <dataDir>/backups/
    const outsideBackup = writeText(join(env.root, "outside.bak"), "# Evil backup\n");
    const outsideBackupAudit = env.repository.insertAuditLog({
      repoId: env.repoId,
      action: "apply_rule",
      targetPath: targetAbsolute,
      backupPath: outsideBackup,
    });
    assert.equal(
      isAuditLogRollbackable(outsideBackupAudit, { dataDir: env.dataDir, repo: env.repository }),
      false,
    );
    assert.throws(
      () => previewRollback(outsideBackupAudit.id, { dataDir: env.dataDir, repo: env.repository }),
      /outside backups|Backups directory/i,
    );
    assert.throws(
      () => applyRollback(outsideBackupAudit.id, { dataDir: env.dataDir, repo: env.repository }),
      /outside backups|Backups directory/i,
    );

    // Create legitimate backups root and backup file for subsequent checks.
    const backupDir = resolveBackupDir(env.dataDir, env.repoId);
    const validBackup = writeText(join(backupDir, "valid.bak"), "# Restored\n");

    // 2. Backup inside a symlink/junction directory under <dataDir>/backups/
    const outsideBackupDir = join(env.root, "outside-bak-dir");
    writeText(join(outsideBackupDir, "linked.bak"), "# Linked backup\n");
    const linkedBackupSubdir = join(env.dataDir, "backups", "linked-sub");
    try {
      symlinkSync(
        outsideBackupDir,
        linkedBackupSubdir,
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      if (!error || (error.code !== "EPERM" && error.code !== "EACCES")) throw error;
    }
    if (existsSync(linkedBackupSubdir)) {
      const linkedDirAudit = env.repository.insertAuditLog({
        repoId: env.repoId,
        action: "apply_rule",
        targetPath: targetAbsolute,
        backupPath: join(linkedBackupSubdir, "linked.bak"),
      });
      assert.equal(
        isAuditLogRollbackable(linkedDirAudit, { dataDir: env.dataDir, repo: env.repository }),
        false,
      );
      assert.throws(
        () => previewRollback(linkedDirAudit.id, { dataDir: env.dataDir, repo: env.repository }),
        /symbolic link|outside backups/i,
      );
      assert.throws(
        () => applyRollback(linkedDirAudit.id, { dataDir: env.dataDir, repo: env.repository }),
        /symbolic link|outside backups/i,
      );
    }

    // 3. Symlinked backup file inside backupDir (when OS allows file symlinks)
    const symlinkBackupFile = join(backupDir, "symlink.bak");
    let fileSymlinkCreated = false;
    try {
      symlinkSync(outsideBackup, symlinkBackupFile, "file");
      fileSymlinkCreated = true;
    } catch (error) {
      if (!error || (error.code !== "EPERM" && error.code !== "EACCES")) throw error;
    }
    if (fileSymlinkCreated) {
      const symlinkFileAudit = env.repository.insertAuditLog({
        repoId: env.repoId,
        action: "apply_rule",
        targetPath: targetAbsolute,
        backupPath: symlinkBackupFile,
      });
      assert.equal(
        isAuditLogRollbackable(symlinkFileAudit, { dataDir: env.dataDir, repo: env.repository }),
        false,
      );
      assert.throws(
        () => previewRollback(symlinkFileAudit.id, { dataDir: env.dataDir, repo: env.repository }),
        /symbolic link/i,
      );
    }

    // 4. Target outside repoRoot
    const outsideTarget = writeText(join(env.root, "outside-target.md"), "# Keep me\n");
    const outsideTargetAudit = env.repository.insertAuditLog({
      repoId: env.repoId,
      action: "apply_rule",
      targetPath: outsideTarget,
      backupPath: validBackup,
    });
    assert.equal(
      isAuditLogRollbackable(outsideTargetAudit, { dataDir: env.dataDir, repo: env.repository }),
      false,
    );
    assert.throws(
      () => applyRollback(outsideTargetAudit.id, { dataDir: env.dataDir, repo: env.repository }),
      /outside repository root/i,
    );
    assert.equal(readFileSync(outsideTarget, "utf8"), "# Keep me\n");

    // 5. Forbidden target path (agy-powertools inside repo)
    const forbiddenTarget = join(env.repoDir, "agy-powertools", "ai-providers.json");
    const forbiddenAudit = env.repository.insertAuditLog({
      repoId: env.repoId,
      action: "apply_rule",
      targetPath: forbiddenTarget,
      backupPath: validBackup,
    });
    assert.equal(
      isAuditLogRollbackable(forbiddenAudit, { dataDir: env.dataDir, repo: env.repository }),
      false,
    );
    assert.throws(
      () => applyRollback(forbiddenAudit.id, { dataDir: env.dataDir, repo: env.repository }),
      /forbidden/i,
    );

    // 6. Symlinked target parent directory inside repo
    const linkTargetParent = join(env.repoDir, "linked-rules");
    const outsideTargetDir = join(env.root, "outside-target-dir");
    mkdirSync(outsideTargetDir, { recursive: true });
    try {
      symlinkSync(
        outsideTargetDir,
        linkTargetParent,
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      if (!error || (error.code !== "EPERM" && error.code !== "EACCES")) throw error;
    }
    if (existsSync(linkTargetParent)) {
      const symlinkTargetAudit = env.repository.insertAuditLog({
        repoId: env.repoId,
        action: "apply_rule",
        targetPath: join(linkTargetParent, "escape.md"),
        backupPath: validBackup,
      });
      assert.equal(
        isAuditLogRollbackable(symlinkTargetAudit, { dataDir: env.dataDir, repo: env.repository }),
        false,
      );
      assert.throws(
        () => applyRollback(symlinkTargetAudit.id, { dataDir: env.dataDir, repo: env.repository }),
        /symbolic link|outside repository/i,
      );
    }

    assert.equal(readFileSync(targetAbsolute, "utf8"), "# Current\n");
  });
});

describe("writer/applier: supersession lineage, conflict-safe merge, and demotion", () => {
  test("auto-supersedes prior active rule/skill with the same slug and tracks version chain", (t) => {
    const env = setupPromotionEnv(t, "supersession");
    const first = applyPromotion(
      baseRequest(env, {
        slug: "pnpm-lockfile",
        title: "Use pnpm v1",
        resolutionSummary: "Use pnpm install.",
      }),
      env.repository,
    );
    assert.equal(first.lesson.version, 1);
    assert.deepEqual(first.supersededLessonIds, []);

    const second = applyPromotion(
      baseRequest(env, {
        slug: "pnpm-lockfile",
        title: "Use pnpm v2",
        resolutionSummary: "Use pnpm install --frozen-lockfile.",
      }),
      env.repository,
    );
    assert.equal(second.lesson.version, 2);
    assert.deepEqual(second.supersededLessonIds, [first.lesson.id]);
    const oldReloaded = env.repository.getLesson(first.lesson.id);
    assert.equal(oldReloaded.status, "superseded");
    assert.equal(oldReloaded.supersededBy, second.lesson.id);

    const history = env.repository.getLessonHistory(second.lesson.id);
    assert.deepEqual(
      history.map((item) => [item.id, item.version, item.status]),
      [
        [first.lesson.id, 1, "superseded"],
        [second.lesson.id, 2, "active"],
      ],
    );
  });

  test("detects external file conflicts and safely merges non-conflicting AGENTS.md edits", (t) => {
    const env = setupPromotionEnv(t, "conflict-safe");
    const ruleReq = baseRequest(env, {
      slug: "conflict-rule",
      title: "Conflict Rule",
      resolutionSummary: "Initial resolution.",
    });
    applyPromotion(ruleReq, env.repository);

    const updateReq = baseRequest(env, {
      slug: "conflict-rule",
      title: "Conflict Rule v2",
      resolutionSummary: "Updated resolution.",
    });
    const preview = previewPromotion(updateReq);
    assert.ok(preview.baseContentHash);

    const ruleAbs = join(env.repoDir, ".agents", "rules", "auto-skill-conflict-rule.md");
    writeText(ruleAbs, "# Externally edited rule\n");

    assert.throws(
      () =>
        applyPromotion(
          { ...updateReq, expectedBaseHash: preview.baseContentHash },
          env.repository,
        ),
      (error) => {
        assert.ok(error instanceof PromotionConflictError);
        assert.equal(error.code, "PROMOTION_CONFLICT");
        assert.equal(error.targetRelativePath, ".agents/rules/auto-skill-conflict-rule.md");
        assert.notEqual(error.currentBaseHash, error.expectedBaseHash);
        assert.ok(error.latestPreview.unifiedDiff.includes("-# Externally edited rule"));
        return true;
      },
    );

    const agentsPath = join(env.repoDir, "AGENTS.md");
    writeText(agentsPath, "# Team Guide\n\nOriginal intro.\n");
    const blockReq = baseRequest(env, {
      ruleMode: "agents_md_block",
      slug: "safe-merge-rule",
      title: "Safe Merge Rule",
      resolutionSummary: "Keep managed block intact.",
    });
    const blockPreview = previewPromotion(blockReq);
    assert.ok(blockPreview.baseContentHash);
    assert.equal(blockPreview.managedEntryHash, null);

    writeText(agentsPath, "# Team Guide\n\nUpdated intro by teammate.\n");
    const merged = applyPromotion(
      {
        ...blockReq,
        expectedBaseHash: blockPreview.baseContentHash,
        expectedManagedEntryHash: blockPreview.managedEntryHash,
      },
      env.repository,
    );
    assert.equal(merged.ok, true);
    assert.equal(merged.mergedWithExternalChanges, true);
    const finalAgents = readFileSync(agentsPath, "utf8");
    assert.ok(finalAgents.includes("Updated intro by teammate."));
    assert.ok(finalAgents.includes("agy-auto-skill:entry:safe-merge-rule:start"));

    const editAgainReq = baseRequest(env, {
      ruleMode: "agents_md_block",
      slug: "safe-merge-rule",
      title: "Safe Merge Rule v2",
      resolutionSummary: "My v2 change.",
    });
    const editAgainPreview = previewPromotion(editAgainReq);
    assert.ok(editAgainPreview.managedEntryHash);

    writeText(
      agentsPath,
      finalAgents.replace("Keep managed block intact.", "Teammate edited this exact rule."),
    );
    assert.throws(
      () =>
        applyPromotion(
          {
            ...editAgainReq,
            expectedBaseHash: editAgainPreview.baseContentHash,
            expectedManagedEntryHash: editAgainPreview.managedEntryHash,
          },
          env.repository,
        ),
      (error) => error instanceof PromotionConflictError,
    );
  });

  test("demotes active rule to skill/memory and safely cleans up AGENTS.md managed entry", (t) => {
    const env = setupPromotionEnv(t, "demotion");
    const agentsPath = join(env.repoDir, "AGENTS.md");
    writeText(agentsPath, "# Repo Rules\n\nKeep me.\n");

    const promoted = applyPromotion(
      baseRequest(env, {
        ruleMode: "agents_md_block",
        slug: "verbose-rule",
        title: "Verbose Deployment Checklist",
        problemSummary: "Deployment misses build steps.",
        resolutionSummary: "Run typecheck, build, test, pack.",
        tags: ["deploy", "release"],
      }),
      env.repository,
    );
    assert.ok(readFileSync(agentsPath, "utf8").includes("agy-auto-skill:entry:verbose-rule:start"));

    const demotePreview = previewDemotion(
      {
        lessonId: promoted.lesson.id,
        dataDir: env.dataDir,
        targetTier: "skill",
        removeSourceEntry: true,
        home: env.homeDir,
      },
      env.repository,
    );
    assert.equal(demotePreview.targetTier, "skill");
    assert.equal(
      demotePreview.promotionPreview.targetRelativePath,
      ".agents/skills/verbose-rule/SKILL.md",
    );
    assert.equal(demotePreview.sourceCleanupRelativePath, "AGENTS.md");
    assert.ok(demotePreview.sourceCleanupDiff.includes("-<!-- agy-auto-skill:entry:verbose-rule:start -->"));
    assert.equal(existsSync(join(env.repoDir, ".agents", "skills", "verbose-rule", "SKILL.md")), false);

    const demoted = applyDemotion(
      {
        lessonId: promoted.lesson.id,
        dataDir: env.dataDir,
        targetTier: "skill",
        removeSourceEntry: true,
        home: env.homeDir,
      },
      env.repository,
    );
    assert.equal(demoted.ok, true);
    assert.equal(demoted.sourceLesson.status, "superseded");
    assert.equal(demoted.sourceLesson.supersededBy, demoted.newLesson.id);
    assert.equal(demoted.newLesson.tier, "skill");
    assert.equal(demoted.newLesson.version, 2);
    assert.equal(existsSync(join(env.repoDir, ".agents", "skills", "verbose-rule", "SKILL.md")), true);
    assert.ok(demoted.sourceCleanupBackupPath);
    const cleanedAgents = readFileSync(agentsPath, "utf8");
    assert.ok(cleanedAgents.includes("# Repo Rules"));
    assert.ok(cleanedAgents.includes("Keep me."));
    assert.equal(cleanedAgents.includes("agy-auto-skill:entry:verbose-rule:start"), false);
    assert.equal(cleanedAgents.includes(MANAGED_SECTION_START), false);

    const toMemory = applyDemotion(
      {
        lessonId: demoted.newLesson.id,
        dataDir: env.dataDir,
        targetTier: "memory",
        home: env.homeDir,
      },
      env.repository,
    );
    assert.equal(toMemory.newLesson.tier, "memory");
    assert.equal(toMemory.newLesson.version, 3);
    assert.equal(toMemory.sourceLesson.status, "superseded");

    const chain = env.repository.getLessonHistory(toMemory.newLesson.id);
    assert.deepEqual(
      chain.map((item) => [item.tier, item.version, item.status]),
      [
        ["rule", 1, "superseded"],
        ["skill", 2, "superseded"],
        ["memory", 3, "active"],
      ],
    );

    assert.throws(
      () =>
        previewDemotion(
          { lessonId: toMemory.newLesson.id, dataDir: env.dataDir, targetTier: "memory" },
          env.repository,
        ),
      /cannot be demoted/i,
    );

    const multi =
      `# Top\n\n${MANAGED_SECTION_START}\n` +
      `<!-- agy-auto-skill:entry:keep-a:start -->\nA\n<!-- agy-auto-skill:entry:keep-a:end -->\n\n` +
      `<!-- agy-auto-skill:entry:drop-b:start -->\nB\n<!-- agy-auto-skill:entry:drop-b:end -->\n` +
      `${MANAGED_SECTION_END}\n`;
    const removedOne = removeAgentsMdManagedEntry(multi, "drop-b");
    assert.equal(removedOne.removed, true);
    assert.ok(removedOne.nextContent.includes("agy-auto-skill:entry:keep-a:start"));
    assert.equal(removedOne.nextContent.includes("drop-b"), false);
  });
});
