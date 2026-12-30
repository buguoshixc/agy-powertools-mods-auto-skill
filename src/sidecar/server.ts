import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  watch,
  type FSWatcher,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GLOBAL_REPO_ID,
  PLUGIN_ID,
  PLUGIN_VERSION,
} from "../shared/constants.js";
import {
  computeRepoId,
  normalizeRepoPath,
  resolveDbPath,
  resolveHomeDir,
  resolvePluginDataDir,
  slugify,
} from "../shared/paths.js";
import { readPowertoolsProvidersMeta } from "../shared/powertools-meta.js";
import { redactSecrets } from "../shared/redact.js";
import type {
  AuditLogRecord,
  CandidateInput,
  CandidateRecord,
  CandidateStatus,
  LessonStatus,
  LessonTier,
  RepoRecord,
  RuleTargetMode,
  ToolEventRecord,
} from "../shared/types.js";
import { drainSpool, getSpoolStatus, type DrainSpoolResult } from "../sniffer/processor.js";
import { openAutoSkillDb } from "../storage/db.js";
import { AutoSkillRepository } from "../storage/repository.js";
import {
  applyLessonPackImport,
  exportLessonPack,
  previewLessonPackImport,
} from "../transfer/pack.js";
import {
  PromotionConflictError,
  applyDemotion,
  applyPromotion,
  applyRollback,
  buildRuleDocument,
  buildSkillDocument,
  isAuditLogRollbackable,
  previewDemotion,
  previewPromotion,
  previewRollback,
  type PromotionRequest,
} from "../writer/applier.js";
import {
  scanRepoRulesBudget,
  type RepoRulesBudgetReport,
} from "../writer/budget.js";

export interface SidecarServerOptions {
  port?: number;
  dataDir?: string;
  home?: string;
  token?: string;
  env?: NodeJS.ProcessEnv;
}

export interface SidecarServerHandle {
  server: Server;
  origin: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

type JsonObject = Record<string, unknown>;

const LOOPBACK_HOST = "127.0.0.1";
const MAX_JSON_BODY_BYTES = 256 * 1024;
const MAX_PRELOAD_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_DISMISS_IDS = 100;
const DEFAULT_RECENT_TOOL_EVENTS_LIMIT = 15;
const DEFAULT_RECENT_AUDIT_LIMIT = 20;
const SPOOL_DEBOUNCE_MS = 250;
const SPOOL_SWEEP_INTERVAL_MS = 5_000;
const STATIC_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors *";

const STATIC_ASSETS: Record<string, { file: string; contentType: string }> = {
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/styles.css": { file: "styles.css", contentType: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "application/javascript; charset=utf-8" },
};

const FALLBACK_PRELOAD_SHIM = `// Minimal safe shim used when the Auto-Skill sidecar runs outside Antigravity.
(function () {
  "use strict";
  if (typeof window === "undefined") return;
  if (!window.__ANTIGRAVITY_SIDECAR_CONFIG__) {
    window.__ANTIGRAVITY_SIDECAR_CONFIG__ = {};
  }
  if (!window.sidecar || typeof window.sidecar.onWorkspaceChange !== "function") {
    var existing = window.sidecar && typeof window.sidecar === "object" ? window.sidecar : {};
    existing.onWorkspaceChange = function (callback) {
      if (typeof callback !== "function") return function () {};
      var listener = function (event) {
        var data = event ? event.data : null;
        if (!data || data.type !== "workspace-change") return;
        callback(data.payload !== undefined ? data.payload : data);
      };
      window.addEventListener("message", listener);
      return function () {
        window.removeEventListener("message", listener);
      };
    };
    window.sidecar = existing;
  }
})();
`;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly payload?: JsonObject,
  ) {
    super(code);
  }
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = redactSecrets(raw).trim();
  return redacted || "request_failed";
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function bodyString(body: JsonObject, key: string): string | undefined {
  const value = body[key];
  return typeof value === "string" ? value : undefined;
}

function bodyNonEmptyString(body: JsonObject, key: string): string | undefined {
  return optionalString(body[key]);
}

function optionalQuery(url: URL, key: string): string | undefined {
  const value = url.searchParams.get(key);
  if (value === null) return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function parseLimit(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(1, Math.min(1000, Math.floor(parsed)));
}

function normalizeTagList(raw: unknown): string[] {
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

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", STATIC_CSP);
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", String(body.length));
  res.end(body);
}

function sendBody(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: Buffer,
  method: string,
): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Length", String(body.length));
  if (method === "HEAD") res.end();
  else res.end(body);
}

function resolveUiDir(): string | null {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(moduleDir, "ui"),
    resolve(moduleDir, "..", "..", "src", "sidecar", "ui"),
  ];
  for (const candidate of candidates) {
    try {
      if (existsSync(join(candidate, "index.html"))) return candidate;
    } catch {
      // Try the next candidate directory.
    }
  }
  return null;
}

function readPreloadCandidate(filePath: string): string | null {
  try {
    const stats = lstatSync(filePath);
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_PRELOAD_BYTES) {
      return null;
    }
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function readHostPreload(env: NodeJS.ProcessEnv, home?: string): string | null {
  const candidates: string[] = [];
  const appDataDir = optionalString(env.ANTIGRAVITY_APP_DATA_DIR);
  if (appDataDir) {
    candidates.push(
      join(resolve(appDataDir), "lib", "node_modules", "sidecar_sdk", "preload.js"),
    );
  }
  candidates.push(
    join(
      resolveHomeDir(home),
      ".gemini",
      "antigravity",
      "lib",
      "node_modules",
      "sidecar_sdk",
      "preload.js",
    ),
  );
  for (const candidate of candidates) {
    const content = readPreloadCandidate(candidate);
    if (content !== null) return content;
  }
  return null;
}

function computeTokenDigest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function tokenDigestMatches(expectedDigest: Buffer, provided: string): boolean {
  if (!provided) return false;
  const providedDigest = computeTokenDigest(provided);
  return timingSafeEqual(expectedDigest, providedDigest);
}

async function readJsonBody(req: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let total = 0;
  let exceeded = false;
  for await (const chunk of req as AsyncIterable<unknown>) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(typeof chunk === "string" ? chunk : String(chunk), "utf8");
    total += buffer.length;
    if (total > MAX_JSON_BODY_BYTES) {
      exceeded = true;
      chunks.length = 0;
      continue;
    }
    if (!exceeded) chunks.push(buffer);
  }
  if (exceeded) throw new HttpError(413, "payload_too_large");
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  if (!isRecord(parsed)) throw new HttpError(400, "invalid_body");
  return parsed;
}

function parseTargetTier(candidate: CandidateRecord, body: JsonObject): LessonTier {
  const raw = body.targetTier;
  if (raw === undefined || raw === null || raw === "") return candidate.recommendedTier;
  if (raw === "rule" || raw === "skill" || raw === "memory") return raw;
  throw new HttpError(400, "invalid_target_tier");
}

function parseRuleMode(body: JsonObject): RuleTargetMode {
  const raw = body.ruleMode;
  if (raw === undefined || raw === null || raw === "") return "rule_file";
  if (raw === "rule_file" || raw === "agents_md_block") return raw;
  throw new HttpError(400, "invalid_rule_mode");
}

function parseLessonTierParam(raw: string | undefined): LessonTier | undefined {
  if (!raw || raw === "all") return undefined;
  if (raw === "rule" || raw === "skill" || raw === "memory") return raw;
  throw new HttpError(400, "invalid_tier");
}

export async function startSidecarServer(
  opts: SidecarServerOptions = {},
): Promise<SidecarServerHandle> {
  const env = opts.env ?? process.env;
  const home = optionalString(opts.home);
  const dataDirRaw = optionalString(opts.dataDir);
  const dataDir = dataDirRaw ? resolve(dataDirRaw) : resolvePluginDataDir({ env, home });

  const envPortRaw = Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT);
  const requestedPort = opts.port ?? (Number.isFinite(envPortRaw) && envPortRaw !== 0 ? envPortRaw : 0);
  const port =
    Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
      ? requestedPort
      : 0;

  // Never run the API unauthenticated: an explicit token or env token wins,
  // otherwise generate a random per-process token.
  const rawToken = opts.token ?? env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  let token = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!token) token = randomBytes(24).toString("hex");
  const expectedTokenDigest = computeTokenDigest(token);

  const uiDir = resolveUiDir();
  const dbHandle = openAutoSkillDb(resolveDbPath(dataDir));
  const repo = new AutoSkillRepository(dbHandle.db);
  let dbClosed = false;
  const closeDb = (): void => {
    if (dbClosed) return;
    dbClosed = true;
    try {
      dbHandle.close();
    } catch {
      // Ignore close failures during shutdown.
    }
  };

  let spoolLastDrain: string | null = null;
  let mutationSeq = 0;
  let closed = false;

  function performDrain(): DrainSpoolResult {
    const counts = drainSpool({ dataDir, repo });
    spoolLastDrain = new Date().toISOString();
    if (
      counts.processedEvents > 0 ||
      counts.createdCandidates > 0 ||
      counts.mergedCandidates > 0
    ) {
      mutationSeq += 1;
    }
    return counts;
  }

  function getRevisionInfo(): {
    revision: string;
    spoolLastDrain: string | null;
    pendingCandidates: number;
    activeLessons: number;
  } {
    const snap = repo.getRevisionSnapshot();
    const digest = createHash("sha256")
      .update(JSON.stringify([mutationSeq, snap]), "utf8")
      .digest("hex")
      .slice(0, 16);
    return {
      revision: `rev_${digest}`,
      spoolLastDrain,
      pendingCandidates: snap.pendingCandidates,
      activeLessons: snap.activeLessons,
    };
  }

  function runDrainSafely(): void {
    if (closed) return;
    try {
      performDrain();
    } catch {
      // A transient drain failure must not break the UI or background watcher.
    }
  }

  let watcher: FSWatcher | null = null;
  let debounceTimer: NodeJS.Timeout | null = null;
  let sweepTimer: NodeJS.Timeout | null = null;

  function scheduleDrain(): void {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!closed) runDrainSafely();
    }, SPOOL_DEBOUNCE_MS);
    debounceTimer.unref();
  }

  function stopBackground(): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore watcher close failures.
      }
      watcher = null;
    }
  }

  const spoolDir = join(dataDir, "spool");
  try {
    mkdirSync(spoolDir, { recursive: true });
    watcher = watch(spoolDir, { persistent: false }, () => {
      scheduleDrain();
    });
    watcher.on("error", () => {
      try {
        watcher?.close();
      } catch {
        // Ignore watcher cleanup errors; the periodic sweep keeps draining.
      }
      watcher = null;
    });
  } catch {
    watcher = null;
  }
  sweepTimer = setInterval(() => {
    runDrainSafely();
  }, SPOOL_SWEEP_INTERVAL_MS);
  sweepTimer.unref();
  runDrainSafely();

  function isAuthorized(req: IncomingMessage, url: URL): boolean {
    const headerValue = req.headers["x-sidecar-token"];
    const headerToken = Array.isArray(headerValue) ? headerValue[0] ?? "" : headerValue ?? "";
    if (headerToken && tokenDigestMatches(expectedTokenDigest, headerToken)) return true;
    const queryToken = url.searchParams.get("token") ?? "";
    if (queryToken && tokenDigestMatches(expectedTokenDigest, queryToken)) return true;
    return false;
  }

  function handleStaticRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
  ): void {
    applySecurityHeaders(res);
    if (method !== "GET" && method !== "HEAD") {
      req.resume();
      res.setHeader("Allow", "GET, HEAD");
      sendBody(res, 405, "text/plain; charset=utf-8", Buffer.from("Method Not Allowed"), method);
      return;
    }
    if (pathname === "/preload.js") {
      const script = readHostPreload(env, home) ?? FALLBACK_PRELOAD_SHIM;
      sendBody(
        res,
        200,
        "application/javascript; charset=utf-8",
        Buffer.from(script, "utf8"),
        method,
      );
      return;
    }
    const asset = STATIC_ASSETS[pathname];
    if (!asset || !uiDir) {
      sendBody(res, 404, "text/plain; charset=utf-8", Buffer.from("Not Found"), method);
      return;
    }
    try {
      const content = readFileSync(join(uiDir, asset.file));
      sendBody(res, 200, asset.contentType, content, method);
    } catch {
      sendBody(res, 404, "text/plain; charset=utf-8", Buffer.from("Not Found"), method);
    }
  }

  function resolveActiveRepo(url: URL, repos: RepoRecord[]): RepoRecord | null {
    const repoIdParam = optionalQuery(url, "repoId");
    const repoPathParam = optionalQuery(url, "repoPath");
    let activeRepo: RepoRecord | null = null;
    if (repoIdParam) activeRepo = repo.getRepo(repoIdParam);
    if (!activeRepo && repoPathParam) {
      try {
        const normalized = normalizeRepoPath(repoPathParam);
        activeRepo =
          repo.getRepoByRootPath(normalized) ?? repo.getRepo(computeRepoId(normalized));
      } catch {
        activeRepo = null;
      }
    }
    if (!activeRepo) activeRepo = repos[0] ?? null;
    return activeRepo;
  }

  function formatAuditLogEntry(entry: AuditLogRecord): JsonObject {
    return {
      ...entry,
      canRollback: isAuditLogRollbackable(entry, { dataDir, repo }),
    };
  }

  function formatToolEventEntry(
    entry: ToolEventRecord,
    repoNames: Map<string, string>,
  ): JsonObject {
    return {
      id: entry.id,
      repoId: entry.repoId,
      repoName: repoNames.get(entry.repoId) ?? entry.repoId,
      conversationId: entry.conversationId,
      stepIdx: entry.stepIdx,
      toolName: entry.toolName,
      commandSummary: redactSecrets(entry.commandSummary),
      isError: entry.isError,
      errorSnippet: entry.errorSnippet ? redactSecrets(entry.errorSnippet) : "",
      createdAt: entry.createdAt,
    };
  }

  function buildObservabilityData(
    activeRepo: RepoRecord | null,
    repos: RepoRecord[],
    opts?: { eventsLimit?: number; auditLimit?: number },
  ): {
    recentToolEvents: JsonObject[];
    recentAuditLogs: JsonObject[];
    lastCapturedEventAt: string | null;
    spoolStatus: JsonObject;
  } {
    const repoNames = new Map<string, string>();
    for (const item of repos) {
      repoNames.set(item.repoId, item.displayName || item.rootPath || item.repoId);
    }
    const eventsLimit = Math.max(
      1,
      Math.min(100, opts?.eventsLimit ?? DEFAULT_RECENT_TOOL_EVENTS_LIMIT),
    );
    const auditLimit = Math.max(
      1,
      Math.min(200, opts?.auditLimit ?? DEFAULT_RECENT_AUDIT_LIMIT),
    );
    const scopedEvents = repo.listToolEvents({
      repoId: activeRepo?.repoId,
      limit: eventsLimit,
      order: "desc",
    });
    const latestGlobalEvent =
      scopedEvents[0] ??
      repo.listToolEvents({ limit: 1, order: "desc" })[0] ??
      null;
    const recentToolEvents = scopedEvents.map((item) => formatToolEventEntry(item, repoNames));
    const recentAuditLogs = repo
      .listAuditLogs({ repoId: activeRepo?.repoId, limit: auditLimit })
      .map(formatAuditLogEntry);
    const spool = getSpoolStatus(dataDir);
    return {
      recentToolEvents,
      recentAuditLogs,
      lastCapturedEventAt: latestGlobalEvent?.createdAt ?? null,
      spoolStatus: {
        ...spool,
        lastDrainAt: spoolLastDrain,
      },
    };
  }

  function buildOverview(url: URL): JsonObject {
    runDrainSafely();
    const repos = repo.listRepos();
    const activeRepo = resolveActiveRepo(url, repos);

    let budget: RepoRulesBudgetReport | null = null;
    let budgetError: string | null = null;
    if (activeRepo) {
      try {
        budget = scanRepoRulesBudget(activeRepo.rootPath, { home });
      } catch (error) {
        budgetError = errorMessage(error);
      }
    }

    const observability = buildObservabilityData(activeRepo, repos);
    const analytics = repo.getAnalytics(activeRepo?.repoId);

    return {
      pluginId: PLUGIN_ID,
      version: PLUGIN_VERSION,
      revision: getRevisionInfo().revision,
      repos,
      activeRepo,
      stats: repo.getStats(activeRepo?.repoId),
      globalStats: repo.getStats(),
      analytics,
      budget,
      budgetError,
      powertoolsMeta: readPowertoolsProvidersMeta(home),
      spoolLastDrain,
      spoolStatus: observability.spoolStatus,
      lastCapturedEventAt: observability.lastCapturedEventAt,
      recentToolEvents: observability.recentToolEvents,
      recentAuditLogs: observability.recentAuditLogs,
      dataDir,
    };
  }

  function buildDiagnostics(url: URL): JsonObject {
    runDrainSafely();
    const repos = repo.listRepos();
    const activeRepo = resolveActiveRepo(url, repos);
    const eventsLimit = parseLimit(url.searchParams.get("eventsLimit"));
    const auditLimit = parseLimit(url.searchParams.get("auditLimit"));
    const observability = buildObservabilityData(activeRepo, repos, {
      eventsLimit,
      auditLimit,
    });
    const analytics = repo.getAnalytics(activeRepo?.repoId);
    return {
      revision: getRevisionInfo().revision,
      activeRepo,
      stats: repo.getStats(activeRepo?.repoId),
      globalStats: repo.getStats(),
      analytics,
      spoolLastDrain,
      spoolStatus: observability.spoolStatus,
      lastCapturedEventAt: observability.lastCapturedEventAt,
      recentToolEvents: observability.recentToolEvents,
      recentAuditLogs: observability.recentAuditLogs,
    };
  }

  function enrichCandidate(candidate: CandidateRecord): JsonObject {
    if (candidate.status !== "pending") {
      return { ...candidate, similarLessons: [] };
    }
    const similar = repo
      .findSimilarLessons(
        {
          title: candidate.title,
          problem: candidate.problemSummary,
          solution: candidate.resolutionSummary,
          errorSignature: candidate.errorSignature,
          tags: Array.isArray(candidate.evidence.tags)
            ? candidate.evidence.tags.filter((entry): entry is string => typeof entry === "string")
            : undefined,
        },
        { repoId: candidate.repoId, includeGlobal: true, minSimilarity: 0.35, limit: 2 },
      )
      .map((match) => ({
        id: match.lesson.id,
        slug: match.lesson.slug,
        tier: match.lesson.tier,
        title: match.lesson.title,
        version: match.lesson.version,
        targetPath: match.lesson.targetPath,
        similarity: match.similarity,
        reason: match.reason,
      }));
    return { ...candidate, similarLessons: similar };
  }

  function buildPromotionRequest(candidate: CandidateRecord, body: JsonObject): PromotionRequest {
    const targetTier = parseTargetTier(candidate, body);
    const ruleMode = parseRuleMode(body);
    const repoPathRaw = bodyNonEmptyString(body, "repoPath");
    const candidateRepo = repo.getRepo(candidate.repoId);
    const repoRoot = repoPathRaw ?? candidateRepo?.rootPath;
    if (!repoRoot) throw new HttpError(400, "repo_path_required");

    const title = bodyNonEmptyString(body, "title") ?? candidate.title;
    const problemSummary = bodyString(body, "problemSummary") ?? candidate.problemSummary;
    const errorSignature = bodyString(body, "errorSignature") ?? candidate.errorSignature;
    const resolutionSummary =
      bodyString(body, "resolutionSummary") ?? candidate.resolutionSummary;
    const slug = bodyNonEmptyString(body, "slug");
    const markdownContent = bodyString(body, "markdownContent");

    let tags: string[] | undefined;
    if (Array.isArray(candidate.evidence.tags)) {
      tags = candidate.evidence.tags.filter((entry): entry is string => typeof entry === "string");
    }
    if (Array.isArray(body.tags)) {
      tags = body.tags.filter((entry): entry is string => typeof entry === "string");
    }

    const supersedesLessonId = bodyNonEmptyString(body, "supersedesLessonId");
    const hasExpectedBaseHash = Object.prototype.hasOwnProperty.call(body, "expectedBaseHash");
    const expectedBaseHash = hasExpectedBaseHash
      ? typeof body.expectedBaseHash === "string"
        ? body.expectedBaseHash
        : null
      : undefined;
    const hasExpectedManagedHash = Object.prototype.hasOwnProperty.call(
      body,
      "expectedManagedEntryHash",
    );
    const expectedManagedEntryHash = hasExpectedManagedHash
      ? typeof body.expectedManagedEntryHash === "string"
        ? body.expectedManagedEntryHash
        : null
      : undefined;

    return {
      repoRoot,
      dataDir,
      targetTier,
      ruleMode: targetTier === "rule" ? ruleMode : undefined,
      slug,
      title,
      problemSummary,
      errorSignature,
      resolutionSummary,
      markdownContent,
      tags,
      candidateId: candidate.id,
      supersedesLessonId,
      expectedBaseHash,
      expectedManagedEntryHash,
      home,
    };
  }

  function handleCandidateAction(
    id: string,
    action: "preview" | "apply" | "dismiss" | "restore",
    body: JsonObject | null,
  ): JsonObject {
    const candidate = repo.getCandidate(id);
    if (!candidate) throw new HttpError(404, "candidate_not_found");

    if (action === "dismiss") {
      const updated = repo.updateCandidateStatus(id, "dismissed");
      if (!updated) throw new HttpError(404, "candidate_not_found");
      repo.insertAuditLog({
        repoId: candidate.repoId,
        action: "dismiss_candidate",
        detail: {
          candidateId: id,
          title: candidate.title,
          signalType: candidate.signalType,
        },
      });
      mutationSeq += 1;
      return { ok: true, candidate: updated };
    }

    if (action === "restore") {
      if (candidate.status !== "dismissed") {
        throw new HttpError(400, "candidate_not_dismissed");
      }
      const updated = repo.updateCandidateStatus(id, "pending");
      if (!updated) throw new HttpError(404, "candidate_not_found");
      repo.insertAuditLog({
        repoId: candidate.repoId,
        action: "restore_candidate",
        detail: {
          candidateId: id,
          title: candidate.title,
          signalType: candidate.signalType,
          previousStatus: candidate.status,
        },
      });
      mutationSeq += 1;
      return { ok: true, candidate: updated };
    }

    const request = buildPromotionRequest(candidate, body ?? {});
    if (action === "preview") {
      try {
        const preview = previewPromotion(request);
        return { ok: true, ...preview };
      } catch (error) {
        throw new HttpError(400, errorMessage(error));
      }
    }

    let result: ReturnType<typeof applyPromotion>;
    try {
      result = applyPromotion(request, repo);
    } catch (error) {
      if (error instanceof PromotionConflictError) {
        throw new HttpError(409, "promotion_conflict", {
          error: "promotion_conflict",
          message: error.message,
          targetRelativePath: error.targetRelativePath,
          expectedBaseHash: error.expectedBaseHash,
          currentBaseHash: error.currentBaseHash,
          latestPreview: error.latestPreview,
        });
      }
      throw new HttpError(400, errorMessage(error));
    }
    mutationSeq += 1;
    let budget: RepoRulesBudgetReport | null = null;
    try {
      budget = scanRepoRulesBudget(request.repoRoot, { home });
    } catch {
      budget = null;
    }
    return {
      ok: true,
      lesson: result.lesson,
      targetRelativePath: result.targetRelativePath,
      backupPath: result.backupPath,
      unifiedDiff: result.unifiedDiff,
      supersededLessonIds: result.supersededLessonIds,
      mergedWithExternalChanges: result.mergedWithExternalChanges,
      budget,
    };
  }

  function handleBatchDismissCandidates(body: JsonObject): JsonObject {
    if (!Array.isArray(body.ids)) {
      throw new HttpError(400, "invalid_ids");
    }
    if (body.ids.length === 0 || body.ids.length > MAX_BATCH_DISMISS_IDS) {
      throw new HttpError(400, "invalid_ids_length");
    }
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of body.ids) {
      if (typeof rawId !== "string") throw new HttpError(400, "invalid_ids");
      const trimmed = rawId.trim();
      if (!trimmed || trimmed.length > 128) throw new HttpError(400, "invalid_ids");
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        uniqueIds.push(trimmed);
      }
    }

    const dismissedIds: string[] = [];
    const skippedIds: string[] = [];
    const notFoundIds: string[] = [];
    const byRepo = new Map<string, string[]>();

    for (const id of uniqueIds) {
      const candidate = repo.getCandidate(id);
      if (!candidate) {
        notFoundIds.push(id);
        continue;
      }
      if (candidate.status !== "pending") {
        skippedIds.push(id);
        continue;
      }
      const updated = repo.updateCandidateStatus(id, "dismissed");
      if (updated) {
        dismissedIds.push(id);
        const list = byRepo.get(candidate.repoId) ?? [];
        list.push(id);
        byRepo.set(candidate.repoId, list);
      }
    }

    for (const [repoId, ids] of byRepo.entries()) {
      repo.insertAuditLog({
        repoId,
        action: "batch_dismiss_candidates",
        detail: {
          candidateIds: ids,
          count: ids.length,
        },
      });
    }
    if (dismissedIds.length > 0) {
      mutationSeq += 1;
    }

    return {
      ok: true,
      dismissedCount: dismissedIds.length,
      dismissedIds,
      skippedIds,
      notFoundIds,
    };
  }

  function handleListLessons(url: URL): JsonObject {
    const repoId = optionalQuery(url, "repoId");
    const tier = parseLessonTierParam(optionalQuery(url, "tier"));
    const q = optionalQuery(url, "q") ?? "";
    const includeGlobalRaw = optionalQuery(url, "includeGlobal");
    const includeGlobal = includeGlobalRaw !== "false" && includeGlobalRaw !== "0";
    const limit = parseLimit(url.searchParams.get("limit"));

    const statusRaw = optionalQuery(url, "status");
    let status: LessonStatus | "all" | undefined;
    if (statusRaw === "all") status = "all";
    else if (statusRaw === "active" || statusRaw === "superseded" || statusRaw === "archived") {
      status = statusRaw;
    } else if (statusRaw) {
      throw new HttpError(400, "invalid_status");
    }

    if (q) {
      const results = repo.searchLessons(q, {
        repoId,
        tier,
        status,
        includeGlobal,
        limit,
        recordHits: false,
      });
      return { lessons: results, count: results.length, query: q, mode: "search" };
    }
    const lessons = repo.listLessons({ repoId, tier, status, includeGlobal, limit });
    return { lessons, count: lessons.length, query: null, mode: "list" };
  }

  function handleCreateLesson(body: JsonObject): JsonObject {
    const title = redactSecrets(bodyString(body, "title") ?? "").trim();
    const problem = redactSecrets(bodyString(body, "problem") ?? "").trim();
    const solution = redactSecrets(bodyString(body, "solution") ?? "").trim();
    if (!title || !problem || !solution) {
      throw new HttpError(400, "title_problem_solution_required");
    }
    const errorSignature = redactSecrets(bodyString(body, "errorSignature") ?? "").trim();
    const tags = normalizeTagList(body.tags);

    const tierRaw = optionalString(body.tier)?.toLowerCase();
    if (tierRaw && tierRaw !== "rule" && tierRaw !== "skill" && tierRaw !== "memory") {
      throw new HttpError(400, "invalid_tier");
    }
    const tier: LessonTier = (tierRaw as LessonTier | undefined) ?? "memory";

    const repoPathRaw = bodyNonEmptyString(body, "repoPath");
    let rootPath: string | null = null;
    let repoRecord: RepoRecord | null = null;
    if (repoPathRaw) {
      try {
        rootPath = normalizeRepoPath(repoPathRaw);
        repoRecord = repo.upsertRepo({ rootPath });
      } catch (error) {
        throw new HttpError(400, errorMessage(error));
      }
    }
    const repoId = repoRecord?.repoId ?? GLOBAL_REPO_ID;
    const slug = slugify(title);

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
      repo.insertAuditLog({
        repoId,
        action: "record_lesson",
        detail: { tier: "memory", lessonId: lesson.id, source: "sidecar_ui" },
      });
      mutationSeq += 1;
      return {
        ok: true,
        tier: "memory",
        status: "recorded",
        recorded: true,
        writtenToDisk: false,
        repoId,
        lesson,
      };
    }

    // Same safety invariant as the MCP server: rule/skill captures never write
    // repository files directly; they become pending candidates for review.
    const documentInput = {
      title,
      problem,
      errorSignature,
      resolution: solution,
      tags,
      slug,
    };
    const draftMarkdown =
      tier === "skill" ? buildSkillDocument(documentInput) : buildRuleDocument(documentInput);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([repoId, tier, title, problem, errorSignature]), "utf8")
      .digest("hex")
      .slice(0, 32);
    const candidateInput: CandidateInput = {
      repoId,
      conversationId: "sidecar-ui",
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
        source: "sidecar_ui",
        tool: "manual_capture",
        tags,
        repoPath: rootPath,
      },
    };
    const upserted = repo.upsertCandidate(candidateInput);
    const candidate = upserted.candidate;
    if (upserted.created) {
      repo.insertAuditLog({
        repoId,
        action: "record_lesson_candidate",
        detail: {
          tier,
          candidateId: candidate.id,
          source: "sidecar_ui",
        },
      });
    }
    mutationSeq += 1;
    return {
      ok: true,
      tier,
      status: candidate.status,
      candidateStatus: candidate.status,
      pendingApproval: candidate.status === "pending",
      recorded: false,
      writtenToDisk: false,
      repoId,
      candidateId: candidate.id,
      candidate,
      created: upserted.created,
      suppressed: upserted.suppressed,
    };
  }

  function handleArchiveLesson(id: string): JsonObject {
    const lesson = repo.getLesson(id);
    if (!lesson) throw new HttpError(404, "lesson_not_found");
    const updated = repo.setLessonStatus(id, "archived");
    if (!updated) throw new HttpError(404, "lesson_not_found");
    repo.insertAuditLog({
      repoId: lesson.repoId,
      action: "archive_lesson",
      targetPath: lesson.targetPath,
      detail: {
        lessonId: id,
        tier: lesson.tier,
        title: lesson.title,
        previousStatus: lesson.status,
      },
    });
    mutationSeq += 1;
    return { ok: true, lesson: updated };
  }

  function handleRestoreLesson(id: string): JsonObject {
    const lesson = repo.getLesson(id);
    if (!lesson) throw new HttpError(404, "lesson_not_found");
    if (lesson.status !== "archived") {
      throw new HttpError(400, "lesson_not_archived");
    }
    const updated = repo.setLessonStatus(id, "active");
    if (!updated) throw new HttpError(404, "lesson_not_found");
    repo.insertAuditLog({
      repoId: lesson.repoId,
      action: "restore_lesson",
      targetPath: lesson.targetPath,
      detail: {
        lessonId: id,
        tier: lesson.tier,
        title: lesson.title,
        previousStatus: lesson.status,
      },
    });
    mutationSeq += 1;
    return { ok: true, lesson: updated };
  }

  function handleUpdateLesson(id: string, body: JsonObject): JsonObject {
    const lesson = repo.getLesson(id);
    if (!lesson) throw new HttpError(404, "lesson_not_found");

    const patch: {
      title?: string;
      problem?: string;
      solution?: string;
      errorSignature?: string;
      tags?: string[];
    } = {};
    const updatedFields: string[] = [];

    if (body.title !== undefined) {
      if (typeof body.title !== "string") throw new HttpError(400, "invalid_title");
      const title = redactSecrets(body.title).trim();
      if (!title) throw new HttpError(400, "title_required");
      patch.title = title;
      updatedFields.push("title");
    }
    if (body.problem !== undefined) {
      if (typeof body.problem !== "string") throw new HttpError(400, "invalid_problem");
      const problem = redactSecrets(body.problem).trim();
      if (!problem) throw new HttpError(400, "problem_required");
      patch.problem = problem;
      updatedFields.push("problem");
    }
    if (body.solution !== undefined) {
      if (typeof body.solution !== "string") throw new HttpError(400, "invalid_solution");
      const solution = redactSecrets(body.solution).trim();
      if (!solution) throw new HttpError(400, "solution_required");
      patch.solution = solution;
      updatedFields.push("solution");
    }
    if (body.errorSignature !== undefined) {
      if (typeof body.errorSignature !== "string") {
        throw new HttpError(400, "invalid_error_signature");
      }
      patch.errorSignature = redactSecrets(body.errorSignature).trim();
      updatedFields.push("errorSignature");
    }
    if (body.tags !== undefined) {
      if (!Array.isArray(body.tags) || !body.tags.every((entry) => typeof entry === "string")) {
        throw new HttpError(400, "invalid_tags");
      }
      patch.tags = normalizeTagList(body.tags);
      updatedFields.push("tags");
    }

    if (updatedFields.length === 0) {
      throw new HttpError(400, "no_editable_fields");
    }

    const updated = repo.updateLesson(id, patch);
    if (!updated) throw new HttpError(404, "lesson_not_found");
    repo.insertAuditLog({
      repoId: lesson.repoId,
      action: "update_lesson",
      targetPath: lesson.targetPath,
      detail: {
        lessonId: id,
        tier: lesson.tier,
        updatedFields,
        writtenToDisk: false,
      },
    });
    mutationSeq += 1;
    return { ok: true, lesson: updated, writtenToDisk: false };
  }

  function handleDeleteLesson(id: string): JsonObject {
    const lesson = repo.getLesson(id);
    if (!lesson) throw new HttpError(404, "lesson_not_found");
    const deleted = repo.deleteLesson(id);
    if (!deleted) throw new HttpError(404, "lesson_not_found");
    repo.insertAuditLog({
      repoId: lesson.repoId,
      action: "delete_lesson",
      targetPath: lesson.targetPath,
      detail: {
        lessonId: id,
        tier: lesson.tier,
        title: lesson.title,
        deletedRepoFile: false,
      },
    });
    mutationSeq += 1;
    return {
      ok: true,
      deleted: true,
      lessonId: id,
      deletedRepoFile: false,
      targetPath: lesson.targetPath,
      note: "Deleted SQLite lesson record only; repository files were not deleted.",
    };
  }

  function parseAuditIdParam(raw: string): number {
    if (!/^\d+$/.test(raw)) throw new HttpError(400, "invalid_audit_id");
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new HttpError(400, "invalid_audit_id");
    }
    return parsed;
  }

  function handleListAuditLogs(url: URL): JsonObject {
    const repoId = optionalQuery(url, "repoId");
    const limit = Math.min(200, parseLimit(url.searchParams.get("limit")) ?? DEFAULT_RECENT_AUDIT_LIMIT);
    const logs = repo.listAuditLogs({ repoId, limit }).map(formatAuditLogEntry);
    return { auditLogs: logs, count: logs.length };
  }

  function handleLessonHistory(id: string): JsonObject {
    const lesson = repo.getLesson(id);
    if (!lesson) throw new HttpError(404, "lesson_not_found");
    const history = repo.getLessonHistory(id);
    return { ok: true, lessonId: id, history, count: history.length };
  }

  function handleLessonDemote(
    id: string,
    action: "preview" | "apply",
    body: JsonObject,
  ): JsonObject {
    const lesson = repo.getLesson(id);
    if (!lesson) throw new HttpError(404, "lesson_not_found");
    const targetTierRaw = optionalString(body.targetTier)?.toLowerCase();
    if (targetTierRaw !== "skill" && targetTierRaw !== "memory") {
      throw new HttpError(400, "invalid_demote_target_tier");
    }
    const slug = bodyNonEmptyString(body, "slug");
    const removeSourceEntry = body.removeSourceEntry === true;
    const req = {
      lessonId: id,
      dataDir,
      targetTier: targetTierRaw as "skill" | "memory",
      slug,
      removeSourceEntry,
      home,
    };
    if (action === "preview") {
      try {
        return { ok: true, ...previewDemotion(req, repo) };
      } catch (error) {
        throw new HttpError(400, errorMessage(error));
      }
    }
    let result: ReturnType<typeof applyDemotion>;
    try {
      result = applyDemotion(req, repo);
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
    mutationSeq += 1;
    let budget: RepoRulesBudgetReport | null = null;
    const repoRecord = repo.getRepo(lesson.repoId);
    if (repoRecord) {
      try {
        budget = scanRepoRulesBudget(repoRecord.rootPath, { home });
      } catch {
        budget = null;
      }
    }
    return { ...result, budget };
  }

  function handleExportPack(url: URL): JsonObject {
    const repoId = optionalQuery(url, "repoId");
    const tier = parseLessonTierParam(optionalQuery(url, "tier"));
    const includeGlobalRaw = optionalQuery(url, "includeGlobal");
    const includeGlobal = includeGlobalRaw !== "false" && includeGlobalRaw !== "0";
    const limit = parseLimit(url.searchParams.get("limit"));
    const pack = exportLessonPack(repo, { repoId, tier, includeGlobal, limit });
    return { ok: true, pack };
  }

  function handleImportPack(action: "preview" | "apply", body: JsonObject): JsonObject {
    const rawPack = body.pack !== undefined ? body.pack : body;
    const repoId = bodyNonEmptyString(body, "repoId");
    const repoPath = bodyNonEmptyString(body, "repoPath");
    if (action === "preview") {
      try {
        return { ...previewLessonPackImport(rawPack, repo, { repoId, repoPath }) };
      } catch (error) {
        throw new HttpError(400, errorMessage(error));
      }
    }
    let result: ReturnType<typeof applyLessonPackImport>;
    try {
      result = applyLessonPackImport(rawPack, repo, { repoId, repoPath });
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
    mutationSeq += 1;
    return { ...result };
  }

  function handleRollbackAction(id: number, action: "preview" | "apply"): JsonObject {
    const existing = repo.getAuditLog(id);
    if (!existing) throw new HttpError(404, "audit_not_found");
    if (action === "preview") {
      try {
        const preview = previewRollback(id, { dataDir, repo });
        return { ok: true, ...preview };
      } catch (error) {
        throw new HttpError(400, errorMessage(error));
      }
    }
    let result: ReturnType<typeof applyRollback>;
    try {
      result = applyRollback(id, { dataDir, repo });
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
    mutationSeq += 1;
    let budget: RepoRulesBudgetReport | null = null;
    const repoRecord = repo.getRepo(result.repoId);
    if (repoRecord) {
      try {
        budget = scanRepoRulesBudget(repoRecord.rootPath, { home });
      } catch {
        budget = null;
      }
    }
    return { ...result, budget };
  }

  async function routeApi(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    url: URL,
  ): Promise<void> {
    if (pathname === "/api/overview") {
      if (method !== "GET") throw new HttpError(405, "method_not_allowed");
      sendJson(res, 200, buildOverview(url));
      return;
    }

    if (pathname === "/api/diagnostics") {
      if (method !== "GET") throw new HttpError(405, "method_not_allowed");
      sendJson(res, 200, buildDiagnostics(url));
      return;
    }

    if (pathname === "/api/revision") {
      if (method !== "GET") {
        req.resume();
        throw new HttpError(405, "method_not_allowed");
      }
      sendJson(res, 200, getRevisionInfo());
      return;
    }

    if (pathname === "/api/drain") {
      if (method !== "POST") throw new HttpError(405, "method_not_allowed");
      req.resume();
      let counts: DrainSpoolResult;
      try {
        counts = performDrain();
      } catch {
        throw new HttpError(500, "drain_failed");
      }
      sendJson(res, 200, { ok: true, ...counts, spoolLastDrain });
      return;
    }

    if (pathname === "/api/candidates") {
      if (method !== "GET") throw new HttpError(405, "method_not_allowed");
      const repoId = optionalQuery(url, "repoId");
      const statusRaw = optionalQuery(url, "status");
      let status: CandidateStatus | undefined;
      if (statusRaw && statusRaw !== "all") {
        if (
          statusRaw === "pending" ||
          statusRaw === "approved_rule" ||
          statusRaw === "approved_skill" ||
          statusRaw === "approved_memory" ||
          statusRaw === "dismissed"
        ) {
          status = statusRaw;
        } else {
          throw new HttpError(400, "invalid_status");
        }
      }
      const candidates = repo
        .listCandidates({
          repoId,
          status,
          limit: parseLimit(url.searchParams.get("limit")),
        })
        .map(enrichCandidate);
      sendJson(res, 200, { candidates, count: candidates.length });
      return;
    }

    if (pathname === "/api/candidates/batch-dismiss") {
      if (method !== "POST") throw new HttpError(405, "method_not_allowed");
      const body = await readJsonBody(req);
      sendJson(res, 200, handleBatchDismissCandidates(body));
      return;
    }

    const candidateMatch = /^\/api\/candidates\/([^/]+)\/(preview|apply|dismiss|restore)$/.exec(
      pathname,
    );
    if (candidateMatch) {
      let id: string;
      try {
        id = decodeURIComponent(candidateMatch[1] ?? "");
      } catch {
        throw new HttpError(400, "invalid_candidate_id");
      }
      const action = candidateMatch[2] as "preview" | "apply" | "dismiss" | "restore";
      if (method !== "POST") throw new HttpError(405, "method_not_allowed");
      if (action === "dismiss" || action === "restore") {
        req.resume();
        sendJson(res, 200, handleCandidateAction(id, action, null));
        return;
      }
      const body = await readJsonBody(req);
      sendJson(res, 200, handleCandidateAction(id, action, body));
      return;
    }

    if (pathname === "/api/lessons") {
      if (method === "GET") {
        sendJson(res, 200, handleListLessons(url));
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        sendJson(res, 200, handleCreateLesson(body));
        return;
      }
      throw new HttpError(405, "method_not_allowed");
    }

    const lessonActionMatch =
      /^\/api\/lessons\/([^/]+)\/(archive|restore|update|delete|history|demote-preview|demote)$/.exec(
        pathname,
      );
    if (lessonActionMatch) {
      let id: string;
      try {
        id = decodeURIComponent(lessonActionMatch[1] ?? "");
      } catch {
        throw new HttpError(400, "invalid_lesson_id");
      }
      const action = lessonActionMatch[2] as
        | "archive"
        | "restore"
        | "update"
        | "delete"
        | "history"
        | "demote-preview"
        | "demote";
      if (action === "history") {
        if (method !== "GET") throw new HttpError(405, "method_not_allowed");
        sendJson(res, 200, handleLessonHistory(id));
        return;
      }
      if (method !== "POST") throw new HttpError(405, "method_not_allowed");
      if (action === "update") {
        const body = await readJsonBody(req);
        sendJson(res, 200, handleUpdateLesson(id, body));
        return;
      }
      if (action === "demote-preview" || action === "demote") {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          handleLessonDemote(id, action === "demote-preview" ? "preview" : "apply", body),
        );
        return;
      }
      req.resume();
      if (action === "archive") {
        sendJson(res, 200, handleArchiveLesson(id));
        return;
      }
      if (action === "restore") {
        sendJson(res, 200, handleRestoreLesson(id));
        return;
      }
      sendJson(res, 200, handleDeleteLesson(id));
      return;
    }

    if (pathname === "/api/packs/export") {
      if (method !== "GET") throw new HttpError(405, "method_not_allowed");
      sendJson(res, 200, handleExportPack(url));
      return;
    }

    if (pathname === "/api/packs/import-preview" || pathname === "/api/packs/import") {
      if (method !== "POST") throw new HttpError(405, "method_not_allowed");
      const body = await readJsonBody(req);
      sendJson(
        res,
        200,
        handleImportPack(pathname.endsWith("import-preview") ? "preview" : "apply", body),
      );
      return;
    }

    const lessonItemMatch = /^\/api\/lessons\/([^/]+)$/.exec(pathname);
    if (lessonItemMatch) {
      let id: string;
      try {
        id = decodeURIComponent(lessonItemMatch[1] ?? "");
      } catch {
        throw new HttpError(400, "invalid_lesson_id");
      }
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        sendJson(res, 200, handleUpdateLesson(id, body));
        return;
      }
      if (method === "DELETE") {
        req.resume();
        sendJson(res, 200, handleDeleteLesson(id));
        return;
      }
      throw new HttpError(405, "method_not_allowed");
    }

    if (pathname === "/api/audit") {
      if (method !== "GET") throw new HttpError(405, "method_not_allowed");
      sendJson(res, 200, handleListAuditLogs(url));
      return;
    }

    const auditRollbackMatch = /^\/api\/audit\/([^/]+)\/(rollback-preview|rollback)$/.exec(
      pathname,
    );
    if (auditRollbackMatch) {
      if (method !== "POST") throw new HttpError(405, "method_not_allowed");
      let rawId: string;
      try {
        rawId = decodeURIComponent(auditRollbackMatch[1] ?? "");
      } catch {
        throw new HttpError(400, "invalid_audit_id");
      }
      const auditId = parseAuditIdParam(rawId);
      const action = auditRollbackMatch[2] === "rollback-preview" ? "preview" : "apply";
      req.resume();
      sendJson(res, 200, handleRollbackAction(auditId, action));
      return;
    }

    throw new HttpError(404, "not_found");
  }

  async function dispatchRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}`);
    } catch {
      applySecurityHeaders(res);
      sendJson(res, 400, { error: "bad_request" });
      return;
    }
    const pathname = url.pathname;
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      applySecurityHeaders(res);
      if (!isAuthorized(req, url)) {
        req.resume();
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      await routeApi(req, res, method, pathname, url);
      return;
    }
    handleStaticRequest(req, res, method, pathname);
  }

  const server = createServer((req, res) => {
    void dispatchRequest(req, res).catch((error: unknown) => {
      applySecurityHeaders(res);
      if (error instanceof HttpError) {
        sendJson(res, error.status, error.payload ?? { error: error.code });
      } else {
        sendJson(res, 500, { error: "internal_error" });
      }
    });
  });

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        rejectListen(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, LOOPBACK_HOST);
    });
  } catch (error) {
    closed = true;
    stopBackground();
    closeDb();
    throw error;
  }

  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  const origin = `http://${LOOPBACK_HOST}:${actualPort}`;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      stopBackground();
      await new Promise<void>((resolveClose) => {
        if (!server.listening) {
          resolveClose();
          return;
        }
        server.close(() => resolveClose());
        server.closeIdleConnections?.();
      });
      closeDb();
    })();
    return closePromise;
  };

  return { server, origin, port: actualPort, token, close };
}
