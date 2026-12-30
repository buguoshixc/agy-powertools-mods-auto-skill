import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PLUGIN_ID, SKILL_SLUG_RE } from "./constants.js";

export function resolveHomeDir(homeOverride?: string): string {
  const override = homeOverride?.trim();
  if (override) return resolve(override);
  const home = homedir() || process.env.USERPROFILE || process.env.HOME || ".";
  return resolve(home);
}

function findDataDirArg(argv: readonly string[]): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--data-dir=")) {
      const value = arg.slice("--data-dir=".length).trim();
      if (value) found = value;
    } else if (arg === "--data-dir") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && next.trim()) {
        found = next.trim();
        i += 1;
      }
    }
  }
  return found;
}

export function resolvePluginDataDir(opts?: {
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  home?: string;
}): string {
  const env = opts?.env ?? process.env;
  const argv = opts?.argv ?? process.argv.slice(2);
  const fromArgv = findDataDirArg(argv);
  if (fromArgv) return resolve(fromArgv);
  const fromEnv = env.PLUGIN_DATA?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(resolveHomeDir(opts?.home), ".gemini", "antigravity", "plugin_data", PLUGIN_ID);
}

export function resolvePowertoolsProvidersPath(home?: string): string {
  return join(
    resolveHomeDir(home),
    ".gemini",
    "antigravity",
    "plugin_data",
    "agy-powertools",
    "ai-providers.json",
  );
}

export function resolveSpoolPath(dataDir: string): string {
  return join(dataDir, "spool", "events.jsonl");
}

export function resolveDbPath(dataDir: string): string {
  return join(dataDir, "auto-skill.db");
}

export function resolveBackupDir(dataDir: string, repoId: string): string {
  const safeRepoId = repoId
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "_")
    .replace(/^_+$/, "");
  return join(dataDir, "backups", safeRepoId || "unknown");
}

export function fileUriToPath(input: string): string {
  const trimmed = input.trim();
  if (!/^file:/i.test(trimmed)) return input;
  try {
    return fileURLToPath(new URL(trimmed));
  } catch {
    try {
      const url = new URL(trimmed);
      let pathname = decodeURIComponent(url.pathname);
      if (url.hostname && url.hostname.toLowerCase() !== "localhost") {
        pathname = `//${url.hostname}${pathname}`;
      }
      if (process.platform === "win32") {
        if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
        return pathname.replace(/\//g, "\\");
      }
      return pathname;
    } catch {
      return input;
    }
  }
}

function stripWrappingQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

export function normalizeRepoPath(rawPath: string): string {
  const trimmed = stripWrappingQuotes(rawPath.trim());
  if (!trimmed) throw new Error("Repository path must not be empty");
  const localPath = fileUriToPath(trimmed);
  let normalized = resolve(localPath);
  if (process.platform === "win32" && /^[a-z]:/.test(normalized)) {
    normalized = normalized[0]!.toUpperCase() + normalized.slice(1);
  }
  return normalized;
}

export function computeRepoId(rootPath: string): string {
  const normalized = normalizeRepoPath(rootPath);
  const canonical = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
}

function hashFragment(text: string, length: number): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, length);
}

function truncateSlugAtWordBoundary(slug: string, limit: number): string {
  if (slug.length <= limit) return slug;
  if (slug[limit] === "-") {
    return slug.slice(0, limit).replace(/-+$/, "");
  }
  const lastDash = slug.lastIndexOf("-", limit);
  if (lastDash >= 2) {
    return slug.slice(0, lastDash).replace(/-+$/, "");
  }
  return slug.slice(0, limit).replace(/-+$/, "");
}

function hasStrippedNonLatinLetters(normalized: string): boolean {
  const lettersOnly = normalized.replace(/[^\p{L}]/gu, "");
  return /[^\x00-\x7f]/.test(lettersOnly);
}

export function slugify(text: string, maxLen = 48): string {
  const input = typeof text === "string" ? text : "";
  const requested = Number.isFinite(maxLen) ? Math.floor(maxLen) : 48;
  const limit = Math.max(2, Math.min(49, requested));
  const normalized = input.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const nonLatin = hasStrippedNonLatinLetters(normalized);
  let slug = normalized
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  if (slug.length > limit) {
    slug = truncateSlugAtWordBoundary(slug, limit);
  }
  if (nonLatin && slug.length >= 2 && slug.length < 6) {
    const hash = hashFragment(input, 6);
    if (limit >= slug.length + 3) {
      const hashLen = Math.min(6, limit - slug.length - 1);
      const suffixed = `${slug}-${hash.slice(0, hashLen)}`;
      if (SKILL_SLUG_RE.test(suffixed)) return suffixed;
    }
  } else if (slug.length >= 2 && SKILL_SLUG_RE.test(slug)) {
    return slug;
  }
  const hash = hashFragment(input, 8);
  if (limit >= 15) return `lesson-${hash}`;
  if (limit >= 4) return `l-${hash.slice(0, limit - 2)}`;
  return `l${hash.slice(0, limit - 1)}`;
}

function normalizeForCompare(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(normalizeForCompare(root), normalizeForCompare(candidate));
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return true;
}

function resolveRealPathAllowMissing(target: string): string | null {
  let cursor = resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(cursor);
      return tail.length > 0 ? join(real, ...tail) : real;
    } catch {
      try {
        lstatSync(cursor);
        // The entry exists but its real path cannot be resolved (for example a dangling symlink).
        return null;
      } catch {
        // Missing path segment; continue with the nearest existing ancestor.
      }
      const parent = dirname(cursor);
      if (parent === cursor) return null;
      tail.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

export function isPathWithinRoot(rootPath: string, targetPath: string): boolean {
  if (!rootPath || !targetPath) return false;
  const rootResolved = resolve(fileUriToPath(rootPath));
  const targetResolved = resolve(fileUriToPath(targetPath));
  const realRoot = resolveRealPathAllowMissing(rootResolved);
  if (realRoot === null) return false;
  if (
    !isInsideRoot(rootResolved, targetResolved) &&
    !isInsideRoot(realRoot, targetResolved)
  ) {
    return false;
  }
  const realTarget = resolveRealPathAllowMissing(targetResolved);
  if (realTarget === null) return false;
  return isInsideRoot(realRoot, realTarget);
}

export function isForbiddenTargetPath(targetPath: string): boolean {
  if (!targetPath) return false;
  const trimmed = targetPath.trim();
  if (!trimmed) return false;
  const local = /^file:/i.test(trimmed) ? fileUriToPath(trimmed) : trimmed;
  const slashed = local.replace(/\\/g, "/").toLowerCase();
  if (/(^|\/)agy-powertools(\/|$)/.test(slashed)) return true;
  if (/(^|\/)app\.asar(\/|$)/.test(slashed)) return true;
  return false;
}
