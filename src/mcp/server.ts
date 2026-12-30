import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GLOBAL_REPO_ID,
  PLUGIN_ID,
  PLUGIN_VERSION,
  RULE_BUDGET_WARN_RATIO,
  RULE_FILE_MAX_BYTES,
  RULES_AGGREGATE_TOKEN_BUDGET,
} from "../shared/constants.js";
import {
  computeRepoId,
  normalizeRepoPath,
  resolveDbPath,
  resolvePluginDataDir,
  slugify,
} from "../shared/paths.js";
import { redactSecrets } from "../shared/redact.js";
import type { CandidateInput, LessonTier } from "../shared/types.js";
import { openAutoSkillDb, type AutoSkillDbHandle } from "../storage/db.js";
import { AutoSkillRepository } from "../storage/repository.js";
import {
  buildRuleDocument,
  buildSkillDocument,
} from "../writer/applier.js";
import { scanRepoRulesBudget, type RepoRulesBudgetReport } from "../writer/budget.js";
import {
  McpStdioServer,
  type McpStdioServerOptions,
  type McpToolCallResult,
  type McpToolDefinition,
} from "./protocol.js";

export interface CreateAutoSkillMcpServerOptions {
  dataDir: string;
  defaultRepoPath?: string;
  home?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
}

export interface AutoSkillMcpServer extends McpStdioServer {
  readonly db: AutoSkillDbHandle;
  close(): void;
}

const SEARCH_LESSONS_TOOL: McpToolDefinition = {
  name: "search_lessons",
  description:
    "Search active Auto-Skill lessons (FTS5 + CJK substring fallback) across the current repository and global scope. Records a hit for each returned lesson.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        minLength: 1,
        description: "Keywords describing the error, task, or workflow to recall.",
      },
      repoPath: {
        type: "string",
        minLength: 1,
        description: "Repository root path; defaults to the configured repository.",
      },
      tier: {
        type: "string",
        enum: ["rule", "skill", "memory"],
        description: "Optional tier filter.",
      },
      includeGlobal: {
        type: "boolean",
        description: "Include global-scope lessons (default true).",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 50,
        description: "Maximum number of matches to return (default 10).",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

const RECORD_LESSON_TOOL: McpToolDefinition = {
  name: "record_lesson",
  description:
    "Record a reusable lesson. Tier 3 memory lessons are saved directly to SQLite; rule and skill requests become pending candidates that require human approval in the Auto-Skill Sidecar panel before any repository file is written.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", minLength: 1, description: "Short lesson title." },
      problem: { type: "string", minLength: 1, description: "Problem or pitfall summary." },
      solution: { type: "string", minLength: 1, description: "Resolution or workaround steps." },
      errorSignature: {
        type: "string",
        description: "Optional normalized error signature.",
      },
      tags: {
        type: "array",
        items: { type: "string", minLength: 1 },
        maxItems: 20,
        description: "Optional retrieval tags.",
      },
      repoPath: {
        type: "string",
        minLength: 1,
        description: "Repository root path; defaults to the configured repository.",
      },
      tier: {
        type: "string",
        enum: ["rule", "skill", "memory"],
        description:
          "Target tier. Omitted or 'memory' writes a Tier 3 lesson directly; 'rule' and 'skill' create pending candidates for Sidecar approval.",
      },
    },
    required: ["title", "problem", "solution"],
    additionalProperties: false,
  },
};

const GET_RULES_BUDGET_TOOL: McpToolDefinition = {
  name: "get_rules_budget",
  description:
    "Scan workspace and global rule files read-only and report byte sizes, estimated tokens, @[label](path) includes, budget warnings, and downgrade suggestions.",
  inputSchema: {
    type: "object",
    properties: {
      repoPath: {
        type: "string",
        minLength: 1,
        description: "Repository root path to scan.",
      },
      includeGlobal: {
        type: "boolean",
        description: "Include ~/.gemini/config rules (default true).",
      },
    },
    required: ["repoPath"],
    additionalProperties: false,
  },
};

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function textResult(payload: unknown): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function toolErrorResult(error: unknown): McpToolCallResult {
  const message = redactSecrets(error instanceof Error ? error.message : String(error));
  return {
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }, null, 2) }],
    isError: true,
  };
}

function buildBudgetSuggestions(report: RepoRulesBudgetReport): string[] {
  const suggestions: string[] = [];
  const overFiles = report.files.filter((file) => file.overFileLimit);
  const nearFiles = report.files.filter((file) => file.nearFileLimit);
  if (overFiles.length > 0) {
    suggestions.push(
      `Move detailed procedures out of oversized rule files (> ${RULE_FILE_MAX_BYTES} bytes) into a Skill or Tier 3 memory: ${overFiles.map((file) => file.relativePath).join(", ")}.`,
    );
  }
  if (nearFiles.length > 0) {
    suggestions.push(
      `Trim rule files nearing the ${RULE_FILE_MAX_BYTES}-byte limit: ${nearFiles.map((file) => file.relativePath).join(", ")}.`,
    );
  }
  if (report.overBudget) {
    suggestions.push(
      `Rule context is over budget (${report.totalEstimatedTokens}/${report.aggregateTokenBudget} tokens). Demote optional guidance into Skills or memory (recommendation: ${report.recommendation}).`,
    );
  } else if (report.warn) {
    suggestions.push(
      `Rule context uses ${(report.usageRatio * 100).toFixed(1)}% of the ${report.aggregateTokenBudget}-token budget (warning threshold ${Math.round(RULE_BUDGET_WARN_RATIO * 100)}%). Prefer new Skills or memory lessons over growing rule files (recommendation: ${report.recommendation}).`,
    );
  }
  if (suggestions.length === 0) {
    suggestions.push("Rule context budget is healthy; no downgrade needed.");
  }
  return suggestions;
}

class AutoSkillMcpServerImpl extends McpStdioServer implements AutoSkillMcpServer {
  readonly db: AutoSkillDbHandle;
  private readonly closeDatabase: () => void;

  constructor(
    serverOptions: McpStdioServerOptions,
    db: AutoSkillDbHandle,
    closeDatabase: () => void,
  ) {
    super(serverOptions);
    this.db = db;
    this.closeDatabase = closeDatabase;
  }

  close(): void {
    this.stop();
    this.closeDatabase();
  }
}

export function createAutoSkillMcpServer(
  opts: CreateAutoSkillMcpServerOptions,
): AutoSkillMcpServer {
  const dataDirRaw = optionalString(opts.dataDir);
  if (!dataDirRaw) {
    throw new Error("dataDir is required");
  }
  const dataDir = resolve(dataDirRaw);
  const dbHandle = openAutoSkillDb(resolveDbPath(dataDir));
  const repo = new AutoSkillRepository(dbHandle.db);
  let dbClosed = false;
  const closeDatabase = (): void => {
    if (dbClosed) return;
    dbClosed = true;
    dbHandle.close();
  };

  const server = new AutoSkillMcpServerImpl(
    {
      input: opts.input,
      output: opts.output,
      errorOutput: opts.errorOutput,
      serverInfo: { name: PLUGIN_ID, version: PLUGIN_VERSION },
      instructions:
        "Auto-Skill lesson server. Use search_lessons before starting tasks, record_lesson for reusable pitfalls (rule/skill entries are queued for Sidecar approval and never written silently), and get_rules_budget to inspect rule context usage.",
      onClose: closeDatabase,
    },
    dbHandle,
    closeDatabase,
  );

  server.registerTool(SEARCH_LESSONS_TOOL, async (args) => {
    try {
      const query = typeof args.query === "string" ? args.query : "";
      const argRepoPath = optionalString(args.repoPath);
      const scopePath = argRepoPath ?? optionalString(opts.defaultRepoPath);
      const rootPath = scopePath ? normalizeRepoPath(scopePath) : null;
      const repoId = rootPath ? computeRepoId(rootPath) : undefined;
      const tier: LessonTier | undefined =
        args.tier === "rule" || args.tier === "skill" || args.tier === "memory"
          ? args.tier
          : undefined;
      const includeGlobal = typeof args.includeGlobal === "boolean" ? args.includeGlobal : true;
      const limit = typeof args.limit === "number" ? args.limit : undefined;

      const results = repo.searchLessons(query, {
        repoId,
        tier,
        includeGlobal,
        limit,
        recordHits: true,
      });
      const matches = results.map((lesson) => ({
        ...lesson,
        score: lesson.score,
        hitCount: lesson.hitCount,
        matchType: lesson.matchType,
      }));
      return textResult({
        query,
        repoPath: rootPath,
        repoId: repoId ?? null,
        tier: tier ?? null,
        includeGlobal,
        count: matches.length,
        hitCount: matches.length,
        matches,
      });
    } catch (error) {
      return toolErrorResult(error);
    }
  });

  server.registerTool(RECORD_LESSON_TOOL, async (args) => {
    try {
      const title = redactSecrets(typeof args.title === "string" ? args.title : "").trim();
      const problem = redactSecrets(typeof args.problem === "string" ? args.problem : "").trim();
      const solution = redactSecrets(typeof args.solution === "string" ? args.solution : "").trim();
      if (!title || !problem || !solution) {
        return toolErrorResult(new Error("title, problem, and solution must be non-empty"));
      }
      const errorSignature =
        typeof args.errorSignature === "string"
          ? redactSecrets(args.errorSignature).trim()
          : "";
      const tags: string[] = [];
      if (Array.isArray(args.tags)) {
        for (const rawTag of args.tags) {
          if (typeof rawTag !== "string") continue;
          const clean = redactSecrets(rawTag).trim();
          if (clean && !tags.includes(clean)) tags.push(clean);
        }
      }
      const tier: LessonTier =
        args.tier === "rule" || args.tier === "skill" || args.tier === "memory"
          ? args.tier
          : "memory";

      const argRepoPath = optionalString(args.repoPath);
      const scopePath = argRepoPath ?? optionalString(opts.defaultRepoPath);
      const rootPath = scopePath ? normalizeRepoPath(scopePath) : null;
      const repoRecord = rootPath ? repo.upsertRepo({ rootPath }) : null;
      const repoId = repoRecord?.repoId ?? GLOBAL_REPO_ID;
      const slug = slugify(title);

      const similarLessons = repo
        .findSimilarLessons(
          { title, problem, solution, errorSignature, tags },
          { repoId, includeGlobal: true, minSimilarity: 0.35, limit: 3 },
        )
        .map((item) => ({
          id: item.lesson.id,
          slug: item.lesson.slug,
          tier: item.lesson.tier,
          title: item.lesson.title,
          similarity: item.similarity,
          reason: item.reason,
        }));

      if (tier === "memory") {
        const lesson = repo.insertLesson({
          repoId,
          tier: "memory",
          slug,
          title,
          problem,
          errorSignature,
          solution,
          tags,
          targetPath: "",
          status: "active",
        });
        return textResult({
          ok: true,
          action: "record_lesson",
          tier: "memory",
          status: "recorded",
          recorded: true,
          writtenToDisk: false,
          repoId,
          lessonId: lesson.id,
          lesson,
          similarLessons,
          message:
            "Recorded directly as an active Tier 3 memory lesson in SQLite. No repository file was modified.",
        });
      }

      const documentInput = {
        title,
        problem,
        errorSignature,
        resolution: solution,
        tags,
        slug,
      };
      const draftMarkdown =
        tier === "skill"
          ? buildSkillDocument(documentInput)
          : buildRuleDocument(documentInput);
      const fingerprint = createHash("sha256")
        .update(JSON.stringify([repoId, tier, title, problem, errorSignature]), "utf8")
        .digest("hex")
        .slice(0, 32);
      const candidateInput: CandidateInput = {
        repoId,
        conversationId: "mcp",
        signalType: "user_correction",
        recommendedTier: tier,
        confidence: 0.8,
        fingerprint,
        title,
        problemSummary: problem,
        errorSignature,
        resolutionSummary: solution,
        draftMarkdown,
        evidence: {
          source: "mcp",
          tool: "record_lesson",
          tags,
          repoPath: rootPath,
        },
      };
      const upserted = repo.upsertCandidate(candidateInput);
      const candidate = upserted.candidate;
      const pendingApproval = candidate.status === "pending";
      const message = pendingApproval
        ? `Saved as a pending ${tier} candidate (${candidate.id}). No rule or skill file was written to the repository. Review and apply it in the Auto-Skill Sidecar panel.`
        : `A candidate for this lesson already exists with status "${candidate.status}" (${candidate.id}). No rule or skill file was written to the repository. Review it in the Auto-Skill Sidecar panel.`;
      return textResult({
        ok: true,
        action: "record_lesson",
        tier,
        status: candidate.status,
        candidateStatus: candidate.status,
        pendingApproval,
        recorded: false,
        writtenToDisk: false,
        repoId,
        candidateId: candidate.id,
        candidate,
        similarLessons,
        created: upserted.created,
        suppressed: upserted.suppressed,
        message,
      });
    } catch (error) {
      return toolErrorResult(error);
    }
  });

  server.registerTool(GET_RULES_BUDGET_TOOL, async (args) => {
    try {
      const repoPath = typeof args.repoPath === "string" ? args.repoPath : "";
      const includeGlobal = typeof args.includeGlobal === "boolean" ? args.includeGlobal : true;
      const report = scanRepoRulesBudget(repoPath, {
        home: opts.home,
        includeGlobal,
      });
      const suggestions = buildBudgetSuggestions(report);
      const repoId = computeRepoId(report.repoRoot);
      const analytics = repo.getAnalytics(repoId);
      const staleRuleLessons = analytics.staleRuleLessons.map((lesson) => ({
        id: lesson.id,
        slug: lesson.slug,
        title: lesson.title,
        targetPath: lesson.targetPath,
        hitCount: lesson.hitCount,
        updatedAt: lesson.updatedAt,
      }));
      if (staleRuleLessons.length > 0) {
        suggestions.push(
          `Consider demoting ${staleRuleLessons.length} stale zero-hit rule lesson(s) into Skills or Tier 3 memory: ${staleRuleLessons.map((item) => item.slug).join(", ")}.`,
        );
      }
      return textResult({
        ...report,
        includeGlobal,
        suggestions,
        downgradeSuggestions: suggestions,
        staleRuleLessons,
      });
    } catch (error) {
      return toolErrorResult(error);
    }
  });

  server.start();
  return server;
}

function findFlagValue(argv: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1).trim();
      if (value) return value;
    } else if (arg === flag) {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--") && next.trim()) {
        return next.trim();
      }
    }
  }
  return undefined;
}

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const modulePath = realpathSync.native(fileURLToPath(import.meta.url));
    const entryPath = realpathSync.native(resolve(entry));
    return process.platform === "win32"
      ? modulePath.toLowerCase() === entryPath.toLowerCase()
      : modulePath === entryPath;
  } catch {
    return false;
  }
}

function runCli(): void {
  const argv = process.argv.slice(2);
  const dataDir = resolvePluginDataDir({ argv, env: process.env });
  const defaultRepoPath =
    findFlagValue(argv, "--repo") ??
    findFlagValue(argv, "--repo-path") ??
    findFlagValue(argv, "--cwd");
  const server = createAutoSkillMcpServer({
    dataDir,
    defaultRepoPath,
    input: process.stdin,
    output: process.stdout,
  });
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      server.close();
    } catch {
      // Ignore close errors during shutdown.
    }
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (isDirectCliInvocation()) {
  runCli();
}
