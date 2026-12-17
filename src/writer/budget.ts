import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  RULE_BUDGET_WARN_RATIO,
  RULE_FILE_MAX_BYTES,
  RULES_AGGREGATE_TOKEN_BUDGET,
} from "../shared/constants.js";
import { normalizeRepoPath, resolveHomeDir } from "../shared/paths.js";

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
const INCLUDE_REF_RE = /@\[[^\]]*\]\(([^)]+)\)/g;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".venv"]);
const MAX_SUBDIR_DEPTH = 3;
const NEAR_FILE_LIMIT_BYTES = Math.floor(RULE_FILE_MAX_BYTES * RULE_BUDGET_WARN_RATIO);

export interface RuleFileBudgetEntry {
  path: string;
  relativePath: string;
  scope: "workspace" | "global";
  bytes: number;
  estimatedTokens: number;
  overFileLimit: boolean;
  nearFileLimit: boolean;
  includeRefs: string[];
}

export interface RepoRulesBudgetReport {
  repoRoot: string;
  files: RuleFileBudgetEntry[];
  totalBytes: number;
  totalEstimatedTokens: number;
  perFileLimitBytes: number;
  aggregateTokenBudget: number;
  usageRatio: number;
  warn: boolean;
  overBudget: boolean;
  recommendation: "ok" | "warn_prefer_skill_or_memory" | "over_budget_demote";
}

export interface RepoRulesBudgetScanOptions {
  home?: string;
  includeGlobal?: boolean;
}

export interface RuleWriteBudgetImpact {
  nextFileBytes: number;
  nextTotalTokens: number;
  nextUsageRatio: number;
  exceedsFileLimit: boolean;
  exceedsAggregateBudget: boolean;
  warn: boolean;
}

/**
 * CJK-aware heuristic token estimate: roughly 1 token per 1.5 CJK characters and
 * 1 token per 4 non-CJK characters, with a floor of 1 token for non-empty text.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = text.length - cjkCount;
  const estimate = cjkCount / 1.5 + nonCjkCount / 4;
  return Math.max(1, Math.ceil(estimate));
}

function compareNames(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function toPosixPath(value: string): string {
  return value.split(sep).join("/");
}

function pathKey(targetPath: string): string {
  const resolved = resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isCanonicalDirectory(
  directory: string,
  canonicalRoot: string,
  relativeFromRoot: string,
): boolean {
  let real: string;
  try {
    real = realpathSync.native(directory);
  } catch {
    return false;
  }
  const expected = relativeFromRoot ? join(canonicalRoot, relativeFromRoot) : canonicalRoot;
  return pathKey(real) === pathKey(expected);
}

function extractIncludeRefs(text: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(INCLUDE_REF_RE)) {
    const raw = (match[1] ?? "").trim();
    if (!raw) continue;
    let target = raw;
    if (target.startsWith("<")) {
      const close = target.indexOf(">");
      if (close > 0) target = target.slice(1, close);
    } else if (target.startsWith('"') || target.startsWith("'")) {
      const quote = target[0]!;
      const close = target.indexOf(quote, 1);
      if (close > 0) target = target.slice(1, close);
    } else {
      const whitespace = target.search(/\s/);
      if (whitespace > 0) target = target.slice(0, whitespace);
    }
    target = target.trim();
    if (!target || seen.has(target)) continue;
    seen.add(target);
    refs.push(target);
  }
  return refs;
}

function assertRepoDirectory(repoRoot: string): void {
  let stats;
  try {
    stats = statSync(repoRoot);
  } catch {
    throw new Error(`Repository path does not exist: ${repoRoot}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Repository path is not a directory: ${repoRoot}`);
  }
}

function buildRecommendation(
  overBudget: boolean,
  warn: boolean,
): RepoRulesBudgetReport["recommendation"] {
  if (overBudget) return "over_budget_demote";
  if (warn) return "warn_prefer_skill_or_memory";
  return "ok";
}

export function scanRepoRulesBudget(
  repoPath: string,
  opts: RepoRulesBudgetScanOptions = {},
): RepoRulesBudgetReport {
  const repoRoot = normalizeRepoPath(repoPath);
  assertRepoDirectory(repoRoot);
  let realRepoRoot: string;
  try {
    realRepoRoot = realpathSync.native(repoRoot);
  } catch {
    realRepoRoot = repoRoot;
  }

  const entries: RuleFileBudgetEntry[] = [];
  const seenRealPaths = new Set<string>();

  const addFile = (absolutePath: string, scope: "workspace" | "global", relativePath: string): void => {
    let realPath: string;
    try {
      realPath = realpathSync.native(absolutePath);
    } catch {
      return;
    }
    let stats;
    try {
      stats = statSync(realPath);
    } catch {
      return;
    }
    if (!stats.isFile()) return;
    const key = process.platform === "win32" ? realPath.toLowerCase() : realPath;
    if (seenRealPaths.has(key)) return;
    let buffer: Buffer;
    try {
      buffer = readFileSync(realPath);
    } catch {
      return;
    }
    seenRealPaths.add(key);
    const text = buffer.toString("utf8");
    const bytes = buffer.length;
    entries.push({
      path: absolutePath,
      relativePath,
      scope,
      bytes,
      estimatedTokens: estimateTokens(text),
      overFileLimit: bytes > RULE_FILE_MAX_BYTES,
      nearFileLimit: bytes >= NEAR_FILE_LIMIT_BYTES && bytes <= RULE_FILE_MAX_BYTES,
      includeRefs: extractIncludeRefs(text),
    });
  };

  const addWorkspaceFile = (absolutePath: string): void => {
    addFile(absolutePath, "workspace", toPosixPath(relative(repoRoot, absolutePath)));
  };

  const addRulesDirectory = (
    directory: string,
    scope: "workspace" | "global",
    relativePrefix: string,
  ): void => {
    let dirents;
    try {
      dirents = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    const names = dirents
      .map((dirent) => dirent.name)
      .filter((name) => /\.md$/i.test(name))
      .sort(compareNames);
    for (const name of names) {
      const absolutePath = join(directory, name);
      addFile(absolutePath, scope, `${relativePrefix}/${name}`);
    }
  };

  // Root workspace rule files.
  addWorkspaceFile(join(repoRoot, "AGENTS.md"));
  addWorkspaceFile(join(repoRoot, "GEMINI.md"));
  for (const rulesRelative of [".agents/rules", ".agent/rules"]) {
    const rulesDirectory = join(repoRoot, ...rulesRelative.split("/"));
    if (isCanonicalDirectory(rulesDirectory, realRepoRoot, rulesRelative)) {
      addRulesDirectory(rulesDirectory, "workspace", rulesRelative);
    }
  }

  // Nested AGENTS.md / GEMINI.md up to depth 3, never following directory symlinks.
  const queue: Array<{ dir: string; depth: number; relativeDir: string }> = [
    { dir: repoRoot, depth: 0, relativeDir: "" },
  ];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= MAX_SUBDIR_DEPTH) continue;
    let dirents;
    try {
      dirents = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const dirs = dirents
      .filter((dirent) => dirent.isDirectory() && !SKIP_DIRS.has(dirent.name))
      .map((dirent) => dirent.name)
      .sort(compareNames);
    for (const name of dirs) {
      const childDir = join(current.dir, name);
      const childDepth = current.depth + 1;
      const childRelative = current.relativeDir ? `${current.relativeDir}/${name}` : name;
      if (!isCanonicalDirectory(childDir, realRepoRoot, childRelative)) continue;
      addWorkspaceFile(join(childDir, "AGENTS.md"));
      addWorkspaceFile(join(childDir, "GEMINI.md"));
      if (childDepth < MAX_SUBDIR_DEPTH) {
        queue.push({ dir: childDir, depth: childDepth, relativeDir: childRelative });
      }
    }
  }

  if (opts.includeGlobal !== false) {
    const homeDir = resolveHomeDir(opts.home);
    let realHomeDir: string;
    try {
      realHomeDir = realpathSync.native(homeDir);
    } catch {
      realHomeDir = homeDir;
    }
    const configDir = join(homeDir, ".gemini", "config");
    const globalRelative = (absolutePath: string): string =>
      `~/${toPosixPath(relative(homeDir, absolutePath))}`;
    addFile(join(configDir, "AGENTS.md"), "global", globalRelative(join(configDir, "AGENTS.md")));
    addFile(join(configDir, "GEMINI.md"), "global", globalRelative(join(configDir, "GEMINI.md")));
    const globalRulesDir = join(configDir, "rules");
    if (isCanonicalDirectory(globalRulesDir, realHomeDir, ".gemini/config/rules")) {
      addRulesDirectory(globalRulesDir, "global", "~/.gemini/config/rules");
    }
  }

  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const totalEstimatedTokens = entries.reduce((sum, entry) => sum + entry.estimatedTokens, 0);
  const usageRatio =
    RULES_AGGREGATE_TOKEN_BUDGET > 0 ? totalEstimatedTokens / RULES_AGGREGATE_TOKEN_BUDGET : 0;
  const anyOverFileLimit = entries.some((entry) => entry.overFileLimit);
  const anyFileAlert = entries.some((entry) => entry.overFileLimit || entry.nearFileLimit);
  const overBudget = totalEstimatedTokens > RULES_AGGREGATE_TOKEN_BUDGET || anyOverFileLimit;
  const warn = overBudget || anyFileAlert || usageRatio >= RULE_BUDGET_WARN_RATIO;
  const recommendation = buildRecommendation(overBudget, warn);

  return {
    repoRoot,
    files: entries,
    totalBytes,
    totalEstimatedTokens,
    perFileLimitBytes: RULE_FILE_MAX_BYTES,
    aggregateTokenBudget: RULES_AGGREGATE_TOKEN_BUDGET,
    usageRatio,
    warn,
    overBudget,
    recommendation,
  };
}

export function simulateRuleWriteBudget(
  report: RepoRulesBudgetReport,
  targetAbsolutePath: string,
  nextContent: string,
): RuleWriteBudgetImpact {
  const targetKey = pathKey(targetAbsolutePath);
  const existing = report.files.find((entry) => pathKey(entry.path) === targetKey);
  const nextFileBytes = Buffer.byteLength(nextContent, "utf8");
  const nextFileTokens = estimateTokens(nextContent);
  const nextTotalTokens = existing
    ? report.totalEstimatedTokens - existing.estimatedTokens + nextFileTokens
    : report.totalEstimatedTokens + nextFileTokens;
  const nextUsageRatio =
    report.aggregateTokenBudget > 0 ? nextTotalTokens / report.aggregateTokenBudget : 0;
  const perFileLimitBytes = report.perFileLimitBytes;
  const exceedsFileLimit = nextFileBytes > perFileLimitBytes;
  const exceedsAggregateBudget = nextTotalTokens > report.aggregateTokenBudget;
  const nearFileLimit =
    nextFileBytes >= Math.floor(perFileLimitBytes * RULE_BUDGET_WARN_RATIO) && !exceedsFileLimit;
  const warn =
    exceedsFileLimit ||
    exceedsAggregateBudget ||
    nearFileLimit ||
    nextUsageRatio >= RULE_BUDGET_WARN_RATIO;

  return {
    nextFileBytes,
    nextTotalTokens,
    nextUsageRatio,
    exceedsFileLimit,
    exceedsAggregateBudget,
    warn,
  };
}
