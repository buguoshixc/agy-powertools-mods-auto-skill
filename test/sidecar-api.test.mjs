import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  RULE_FILE_MAX_BYTES,
  RULES_AGGREGATE_TOKEN_BUDGET,
  computeRepoId,
} from "../dist/index.js";
import { startSidecarServer } from "../dist/sidecar/server.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(testDir, "..");
const tempRoot = mkdtempSync(join(tmpdir(), "agy-auto-skill-sidecar-"));
const tmpData = join(tempRoot, "data");
const tmpHome = join(tempRoot, "home");
const tmpRepo = join(tempRoot, "repo");
const transcriptsDir = join(tempRoot, "transcripts");
const TOKEN = "test-secret-token";

mkdirSync(tmpHome, { recursive: true });
mkdirSync(tmpRepo, { recursive: true });
mkdirSync(transcriptsDir, { recursive: true });
writeFileSync(join(tmpRepo, "AGENTS.md"), "# Agents\n\nSee @[Style](docs/style.md).\n", "utf8");
mkdirSync(join(tmpRepo, ".agents", "rules"), { recursive: true });
writeFileSync(join(tmpRepo, ".agents", "rules", "existing.md"), "# Existing rule\n\nKeep diffs small.\n", "utf8");

const server = await startSidecarServer({
  port: 0,
  dataDir: tmpData,
  home: tmpHome,
  token: TOKEN,
  env: {},
});

after(async () => {
  await server.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

function authHeaders(extra) {
  return { "x-sidecar-token": TOKEN, ...(extra || {}) };
}

async function api(path, options = {}) {
  const { method = "GET", body, headers } = options;
  const init = { method, headers: authHeaders(headers) };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const response = await fetch(`${server.origin}${path}`, init);
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { response, status: response.status, json, text };
}

function transcriptStep(stepIndex, type, extra = {}) {
  return {
    stepIndex,
    source: type === "USER_INPUT" ? "USER_INPUT" : "MODEL",
    type,
    status: "DONE",
    createdAt: `2026-02-01T00:00:${String(stepIndex % 60).padStart(2, "0")}.000Z`,
    content: "",
    toolCalls: [],
    ...extra,
  };
}

function writeJsonl(filePath, items) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${items.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf8");
}

async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() >= deadline) return null;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}

describe("sidecar HTTP server", () => {
  test("serves static UI assets and preload shim with security headers", async () => {
    const cases = [
      ["/", "text/html"],
      ["/styles.css", "text/css"],
      ["/app.js", "application/javascript"],
      ["/preload.js", "application/javascript"],
    ];
    for (const [path, contentType] of cases) {
      const response = await fetch(`${server.origin}${path}`);
      assert.equal(response.status, 200, path);
      assert.ok(
        (response.headers.get("content-type") || "").startsWith(contentType),
        `${path} content-type`,
      );
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      const csp = response.headers.get("content-security-policy") || "";
      assert.ok(csp.includes("default-src 'self'"));
      assert.ok(csp.includes("script-src 'self'"));
      assert.ok(csp.includes("style-src 'self'"));
      assert.ok(csp.includes("frame-ancestors *"));
      const body = await response.text();
      assert.ok(body.length > 0, `${path} body`);
      if (path === "/") {
        assert.ok(body.includes("/styles.css"));
        assert.ok(body.includes("/preload.js"));
        assert.ok(body.includes("/app.js"));
        assert.ok(body.includes("ptmod-auto-skill-root"));
      }
      if (path === "/preload.js") {
        assert.ok(body.includes("onWorkspaceChange"));
      }
    }

    const missing = await fetch(`${server.origin}/does-not-exist`);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("x-content-type-options"), "nosniff");
    assert.ok((missing.headers.get("content-security-policy") || "").includes("default-src 'self'"));
  });

  test("rejects missing or wrong tokens on /api/* and enforces body size limit", async () => {
    const guarded = [
      ["GET", "/api/overview"],
      ["GET", "/api/diagnostics"],
      ["GET", "/api/revision"],
      ["POST", "/api/drain"],
      ["GET", "/api/candidates"],
      ["POST", "/api/candidates/batch-dismiss"],
      ["GET", "/api/lessons"],
      ["POST", "/api/lessons"],
      ["GET", "/api/audit"],
    ];
    for (const [method, path] of guarded) {
      const noToken = await fetch(`${server.origin}${path}`, { method });
      assert.equal(noToken.status, 401, `${method} ${path} without token`);
      assert.deepEqual(await noToken.json(), { error: "unauthorized" });

      const wrongToken = await fetch(`${server.origin}${path}`, {
        method,
        headers: { "x-sidecar-token": "wrong-token" },
      });
      assert.equal(wrongToken.status, 401, `${method} ${path} with wrong token`);
      assert.deepEqual(await wrongToken.json(), { error: "unauthorized" });
    }

    const queryToken = await fetch(`${server.origin}/api/candidates?token=${TOKEN}`);
    assert.equal(queryToken.status, 200);

    const postRevision = await api("/api/revision", { method: "POST", body: {} });
    assert.equal(postRevision.status, 405);
    assert.deepEqual(postRevision.json, { error: "method_not_allowed" });

    const oversized = JSON.stringify({ title: "x".repeat(300 * 1024) });
    const tooLarge = await fetch(`${server.origin}/api/lessons`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: oversized,
    });
    assert.equal(tooLarge.status, 413);
    assert.deepEqual(await tooLarge.json(), { error: "payload_too_large" });

    const badJson = await fetch(`${server.origin}/api/lessons`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: "{not-json",
    });
    assert.equal(badJson.status, 400);
    assert.deepEqual(await badJson.json(), { error: "invalid_json" });
  });

  test("generates an ephemeral token and honors env token when options are omitted", async () => {
    const generated = await startSidecarServer({
      port: 0,
      dataDir: join(tempRoot, "defaults-data-1"),
      home: tmpHome,
      env: {},
    });
    try {
      assert.ok(generated.token.length >= 32);
      assert.equal(generated.origin, `http://127.0.0.1:${generated.port}`);
      assert.ok(generated.port > 0);
      const unauth = await fetch(`${generated.origin}/api/overview`);
      assert.equal(unauth.status, 401);
      const authed = await fetch(`${generated.origin}/api/overview`, {
        headers: { "x-sidecar-token": generated.token },
      });
      assert.equal(authed.status, 200);
    } finally {
      await generated.close();
    }

    const fromEnv = await startSidecarServer({
      port: 0,
      dataDir: join(tempRoot, "defaults-data-2"),
      home: tmpHome,
      env: { ANTIGRAVITY_SIDECAR_UI_TOKEN: "  env-token-value  " },
    });
    try {
      assert.equal(fromEnv.token, "env-token-value");
      const authed = await fetch(`${fromEnv.origin}/api/overview`, {
        headers: { "x-sidecar-token": "env-token-value" },
      });
      assert.equal(authed.status, 200);
    } finally {
      await fromEnv.close();
    }
  });

  test("full E2E flow: drain, preview, apply, search without hit inflation, archive, dismiss", async () => {
    const transcript1 = join(transcriptsDir, "transcript-1.jsonl");
    const transcript2 = join(transcriptsDir, "transcript-2.jsonl");
    writeJsonl(transcript1, [
      transcriptStep(0, "USER_INPUT", { content: "<USER_REQUEST>修复 TypeScript 构建失败</USER_REQUEST>" }),
      transcriptStep(1, "TOOL_CALL", {
        status: "ERROR",
        exitCode: 1,
        content:
          "src/example.test.ts(3,1): error TS2304: Cannot find name 'describe'.\nBuild failed",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm run build" } }],
      }),
      transcriptStep(2, "TOOL_CALL", {
        toolCalls: [
          {
            name: "edit_file",
            args: { TargetFile: "tsconfig.json", TargetContent: '{"types":["node"]}' },
          },
        ],
      }),
      transcriptStep(3, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "Build succeeded",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm run build" } }],
      }),
      transcriptStep(4, "NO_TOOL_CALL", { content: "Added node types to tsconfig.json." }),
    ]);
    writeJsonl(transcript2, [
      transcriptStep(0, "USER_INPUT", {
        content: "不要再用 npm install 了，改用 pnpm install --frozen-lockfile 安装依赖，避免锁文件漂移",
      }),
      transcriptStep(1, "NO_TOOL_CALL", { content: "Understood." }),
    ]);

    const spoolDir = join(tmpData, "spool");
    mkdirSync(spoolDir, { recursive: true });
    const now = new Date().toISOString();
    const spoolEvents = [
      {
        eventType: "PostToolUse",
        ts: now,
        conversationId: "conv-e2e-1",
        workspacePaths: [tmpRepo],
        cwd: tmpRepo,
        transcriptPath: transcript1,
        toolName: "run_command",
        toolCallId: "call-1",
        stepIdx: 1,
        commandSummary: "npm run build",
        error: "src/example.test.ts(3,1): error TS2304: Cannot find name 'describe'.\nBuild failed",
      },
      {
        eventType: "PostToolUse",
        ts: now,
        conversationId: "conv-e2e-1",
        workspacePaths: [tmpRepo],
        cwd: tmpRepo,
        transcriptPath: transcript1,
        toolName: "run_command",
        toolCallId: "call-2",
        stepIdx: 3,
        commandSummary: "npm run build",
      },
      {
        eventType: "Stop",
        ts: now,
        conversationId: "conv-e2e-1",
        workspacePaths: [tmpRepo],
        cwd: tmpRepo,
        transcriptPath: transcript1,
        lastUserInput: "修复 TypeScript 构建失败",
        terminationReason: "COMPLETED",
      },
      {
        eventType: "PostToolUse",
        ts: now,
        conversationId: "conv-e2e-2",
        workspacePaths: [tmpRepo],
        cwd: tmpRepo,
        transcriptPath: transcript2,
        toolName: "run_command",
        toolCallId: "call-3",
        stepIdx: 1,
        commandSummary: "pnpm install --frozen-lockfile",
      },
      {
        eventType: "Stop",
        ts: now,
        conversationId: "conv-e2e-2",
        workspacePaths: [tmpRepo],
        cwd: tmpRepo,
        transcriptPath: transcript2,
        lastUserInput:
          "不要再用 npm install 了，改用 pnpm install --frozen-lockfile 安装依赖，避免锁文件漂移",
        terminationReason: "COMPLETED",
      },
    ];
    writeFileSync(
      join(spoolDir, "events.jsonl"),
      `${spoolEvents.map((event) => JSON.stringify(event)).join("\n")}\n`,
      "utf8",
    );

    const drain = await api("/api/drain", { method: "POST" });
    assert.equal(drain.status, 200, drain.text);
    assert.equal(drain.json.ok, true);
    for (const key of [
      "processedEvents",
      "createdCandidates",
      "mergedCandidates",
      "suppressedCandidates",
    ]) {
      assert.equal(typeof drain.json[key], "number", key);
    }
    assert.equal(typeof drain.json.spoolLastDrain, "string");

    const repoId = computeRepoId(tmpRepo);
    const overview = await api(`/api/overview?repoPath=${encodeURIComponent(tmpRepo)}`);
    assert.equal(overview.status, 200, overview.text);
    assert.equal(overview.json.pluginId, "agy-powertools-mods-auto-skill");
    assert.equal(overview.json.version, "0.2.0");
    assert.ok(Array.isArray(overview.json.repos));
    assert.ok(overview.json.activeRepo);
    assert.equal(overview.json.activeRepo.repoId, repoId);
    assert.ok(overview.json.stats.candidates >= 2);
    assert.equal(overview.json.budget.perFileLimitBytes, RULE_FILE_MAX_BYTES);
    assert.equal(overview.json.budget.aggregateTokenBudget, RULES_AGGREGATE_TOKEN_BUDGET);
    assert.ok(overview.json.budget.files.length >= 2);
    const agentsEntry = overview.json.budget.files.find(
      (entry) => entry.relativePath === "AGENTS.md",
    );
    assert.ok(agentsEntry);
    assert.deepEqual(agentsEntry.includeRefs, ["docs/style.md"]);
    assert.equal(overview.json.powertoolsMeta.available, false);
    assert.equal(typeof overview.json.spoolLastDrain, "string");

    const pending = await api(`/api/candidates?repoId=${repoId}&status=pending&limit=50`);
    assert.equal(pending.status, 200, pending.text);
    assert.ok(pending.json.candidates.length >= 2);
    const loopCandidate = pending.json.candidates.find(
      (candidate) => candidate.signalType === "error_fix_loop",
    );
    const correctionCandidate = pending.json.candidates.find(
      (candidate) => candidate.signalType === "user_correction",
    );
    assert.ok(loopCandidate, "expected an error_fix_loop candidate");
    assert.ok(correctionCandidate, "expected a user_correction candidate");
    assert.equal(loopCandidate.repoId, repoId);
    assert.ok(loopCandidate.occurrenceCount >= 1);
    assert.equal(loopCandidate.status, "pending");

    const previewBody = {
      targetTier: "rule",
      ruleMode: "rule_file",
      slug: "ts2304-describe-fix",
      title: "Fix TS2304 describe types",
      problemSummary:
        "TypeScript build fails with TS2304 when @types/node is missing from tsconfig types.",
      resolutionSummary:
        "Install @types/node as a dev dependency and add node to tsconfig.json types.",
      markdownContent:
        "# Fix TS2304 describe types\n\n## Problem\n\nMissing node types.\n\n## Resolution\n\nAdd @types/node to tsconfig types.\n",
      repoPath: tmpRepo,
    };
    const targetRelativePath = ".agents/rules/auto-skill-ts2304-describe-fix.md";
    const targetAbsolutePath = join(tmpRepo, ...targetRelativePath.split("/"));

    const missingCandidate = await api("/api/candidates/cand_missing/preview", {
      method: "POST",
      body: previewBody,
    });
    assert.equal(missingCandidate.status, 404);

    const preview = await api(
      `/api/candidates/${encodeURIComponent(loopCandidate.id)}/preview`,
      { method: "POST", body: previewBody },
    );
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.json.ok, true);
    assert.equal(preview.json.targetRelativePath, targetRelativePath);
    assert.ok(preview.json.unifiedDiff.includes(`--- a/${targetRelativePath}`));
    assert.ok(preview.json.unifiedDiff.includes(`+++ b/${targetRelativePath}`));
    assert.ok(preview.json.unifiedDiff.includes("+# Fix TS2304 describe types"));
    assert.ok(preview.json.unifiedDiff.includes("@@"));
    assert.ok(preview.json.budgetBefore);
    assert.ok(preview.json.budgetImpact);
    assert.ok(preview.json.budgetImpact.nextFileBytes > 0);
    assert.ok(
      preview.json.budgetImpact.nextTotalTokens > preview.json.budgetBefore.totalEstimatedTokens,
    );
    assert.ok(Array.isArray(preview.json.warnings));
    assert.equal(existsSync(targetAbsolutePath), false, "preview must not write the target file");

    const apply = await api(
      `/api/candidates/${encodeURIComponent(loopCandidate.id)}/apply`,
      { method: "POST", body: previewBody },
    );
    assert.equal(apply.status, 200, apply.text);
    assert.equal(apply.json.ok, true);
    assert.equal(apply.json.targetRelativePath, targetRelativePath);
    assert.equal(apply.json.backupPath, null);
    assert.ok(apply.json.lesson);
    assert.equal(apply.json.lesson.tier, "rule");
    assert.equal(apply.json.lesson.targetPath, targetRelativePath);
    assert.equal(apply.json.lesson.sourceCandidateId, loopCandidate.id);
    assert.equal(apply.json.lesson.repoId, repoId);
    assert.ok(apply.json.unifiedDiff.includes("+# Fix TS2304 describe types"));
    assert.ok(apply.json.budget);
    assert.equal(
      apply.json.budget.totalEstimatedTokens,
      preview.json.budgetImpact.nextTotalTokens,
    );
    assert.equal(existsSync(targetAbsolutePath), true, "apply must write the rule file");
    const ruleText = readFileSync(targetAbsolutePath, "utf8");
    assert.equal(ruleText, preview.json.nextContent);
    assert.ok(ruleText.includes("Fix TS2304 describe types"));

    const approved = await api(`/api/candidates?repoId=${repoId}&status=approved_rule`);
    assert.equal(approved.status, 200);
    assert.ok(
      approved.json.candidates.some(
        (candidate) => candidate.id === loopCandidate.id && candidate.status === "approved_rule",
      ),
    );

    const search = await api(
      `/api/lessons?repoId=${repoId}&q=${encodeURIComponent("TS2304 missing describe")}`,
    );
    assert.equal(search.status, 200, search.text);
    const found = search.json.lessons.find((lesson) => lesson.id === apply.json.lesson.id);
    assert.ok(found, "expected applied lesson in search results");
    assert.equal(found.hitCount, 0);
    assert.equal(found.lastHitAt, null);

    const searchAgain = await api(`/api/lessons?repoId=${repoId}&q=TS2304`);
    const foundAgain = searchAgain.json.lessons.find(
      (lesson) => lesson.id === apply.json.lesson.id,
    );
    assert.ok(foundAgain);
    assert.equal(foundAgain.hitCount, 0, "UI search must not inflate hitCount");
    assert.equal(foundAgain.lastHitAt, null);

    const listed = await api(`/api/lessons?repoId=${repoId}&tier=rule&limit=20`);
    assert.equal(listed.status, 200);
    assert.ok(listed.json.lessons.some((lesson) => lesson.id === apply.json.lesson.id));

    const archive = await api(
      `/api/lessons/${encodeURIComponent(apply.json.lesson.id)}/archive`,
      { method: "POST" },
    );
    assert.equal(archive.status, 200, archive.text);
    assert.equal(archive.json.ok, true);
    assert.equal(archive.json.lesson.status, "archived");

    const afterArchive = await api(`/api/lessons?repoId=${repoId}&q=TS2304`);
    assert.equal(
      afterArchive.json.lessons.some((lesson) => lesson.id === apply.json.lesson.id),
      false,
    );
    const archivedList = await api(`/api/lessons?repoId=${repoId}&status=archived&limit=50`);
    assert.ok(
      archivedList.json.lessons.some(
        (lesson) => lesson.id === apply.json.lesson.id && lesson.status === "archived",
      ),
    );

    const dismiss = await api(
      `/api/candidates/${encodeURIComponent(correctionCandidate.id)}/dismiss`,
      { method: "POST" },
    );
    assert.equal(dismiss.status, 200, dismiss.text);
    assert.equal(dismiss.json.ok, true);
    assert.equal(dismiss.json.candidate.id, correctionCandidate.id);
    assert.equal(dismiss.json.candidate.status, "dismissed");

    const pendingAfter = await api(`/api/candidates?repoId=${repoId}&status=pending`);
    assert.equal(
      pendingAfter.json.candidates.some((candidate) => candidate.id === correctionCandidate.id),
      false,
    );
    const dismissedList = await api(`/api/candidates?repoId=${repoId}&status=dismissed`);
    assert.ok(
      dismissedList.json.candidates.some(
        (candidate) => candidate.id === correctionCandidate.id && candidate.status === "dismissed",
      ),
    );

    const finalOverview = await api(`/api/overview?repoId=${repoId}`);
    assert.equal(finalOverview.status, 200);
    assert.ok(finalOverview.json.stats.auditLogs >= 3);
  });

  test("manual capture writes memory directly and queues rule/skill as pending candidates", async () => {
    const repoId = computeRepoId(tmpRepo);
    const memory = await api("/api/lessons", {
      method: "POST",
      body: {
        title: "pnpm store cache cleanup",
        problem: "pnpm store grows after many branch switches",
        solution: "Run pnpm store prune periodically.",
        errorSignature: "ENOSPC pnpm store",
        tags: ["pnpm", "cache"],
        tier: "memory",
        repoPath: tmpRepo,
      },
    });
    assert.equal(memory.status, 200, memory.text);
    assert.equal(memory.json.recorded, true);
    assert.equal(memory.json.writtenToDisk, false);
    assert.equal(memory.json.lesson.tier, "memory");
    assert.equal(memory.json.lesson.status, "active");
    assert.deepEqual(memory.json.lesson.tags, ["pnpm", "cache"]);

    const search = await api(
      `/api/lessons?repoId=${repoId}&q=${encodeURIComponent("pnpm store prune")}&tier=memory`,
    );
    assert.equal(search.status, 200, search.text);
    const foundMemory = search.json.lessons.find(
      (lesson) => lesson.id === memory.json.lesson.id,
    );
    assert.ok(foundMemory);
    assert.equal(foundMemory.hitCount, 0);

    const rulesDir = join(tmpRepo, ".agents", "rules");
    const beforeRuleFiles = readdirSync(rulesDir).sort();
    const queued = await api("/api/lessons", {
      method: "POST",
      body: {
        title: "Never mix npm and pnpm in one repo",
        problem: "Mixing package managers creates conflicting lockfiles.",
        solution: "Standardize on pnpm and remove package-lock.json.",
        tags: ["pnpm", "package-manager"],
        tier: "rule",
        repoPath: tmpRepo,
      },
    });
    assert.equal(queued.status, 200, queued.text);
    assert.equal(queued.json.recorded, false);
    assert.equal(queued.json.pendingApproval, true);
    assert.equal(queued.json.writtenToDisk, false);
    assert.equal(queued.json.candidate.status, "pending");
    assert.equal(queued.json.candidate.recommendedTier, "rule");
    assert.deepEqual(readdirSync(rulesDir).sort(), beforeRuleFiles);
    assert.equal(
      existsSync(join(rulesDir, "auto-skill-never-mix-npm-and-pnpm-in-one-repo.md")),
      false,
    );

    const queuedSkill = await api("/api/lessons", {
      method: "POST",
      body: {
        title: "Release checklist",
        problem: "Release steps are easy to miss.",
        solution: "Run tests, build, and tag the release.",
        tier: "skill",
        repoPath: tmpRepo,
      },
    });
    assert.equal(queuedSkill.status, 200, queuedSkill.text);
    assert.equal(queuedSkill.json.recorded, false);
    assert.equal(queuedSkill.json.pendingApproval, true);
    assert.equal(queuedSkill.json.candidate.recommendedTier, "skill");
    assert.equal(existsSync(join(tmpRepo, ".agents", "skills")), false);

    const invalidTier = await api("/api/lessons", {
      method: "POST",
      body: { title: "x", problem: "y", solution: "z", tier: "bogus" },
    });
    assert.equal(invalidTier.status, 400);
    const missingFields = await api("/api/lessons", {
      method: "POST",
      body: { title: "only title" },
    });
    assert.equal(missingFields.status, 400);
  });

  test("revision endpoint is deterministic when idle and advances on mutations", async () => {
    const overview = await api(`/api/overview?repoPath=${encodeURIComponent(tmpRepo)}`);
    assert.equal(overview.status, 200, overview.text);
    assert.equal(typeof overview.json.revision, "string");
    assert.match(overview.json.revision, /^rev_[0-9a-f]{16}$/);

    const rev1 = await api("/api/revision");
    assert.equal(rev1.status, 200, rev1.text);
    assert.equal(typeof rev1.json.revision, "string");
    assert.match(rev1.json.revision, /^rev_[0-9a-f]{16}$/);
    assert.equal(
      rev1.json.spoolLastDrain === null || typeof rev1.json.spoolLastDrain === "string",
      true,
    );
    assert.equal(typeof rev1.json.pendingCandidates, "number");
    assert.equal(typeof rev1.json.activeLessons, "number");
    assert.equal(rev1.json.revision, overview.json.revision);

    // Repeated calls without DB changes must return the exact same revision.
    const rev2 = await api("/api/revision");
    assert.equal(rev2.status, 200, rev2.text);
    assert.equal(rev2.json.revision, rev1.json.revision);
    assert.equal(rev2.json.pendingCandidates, rev1.json.pendingCandidates);
    assert.equal(rev2.json.activeLessons, rev1.json.activeLessons);

    // 1. Creating a memory lesson advances revision and activeLessons.
    const createdMemory = await api("/api/lessons", {
      method: "POST",
      body: {
        title: "Revision test memory lesson",
        problem: "Need to verify revision digest increments on memory lesson creation",
        solution: "Check /api/revision before and after POST /api/lessons.",
        tags: ["revision", "test"],
        tier: "memory",
        repoPath: tmpRepo,
      },
    });
    assert.equal(createdMemory.status, 200, createdMemory.text);
    const revAfterMemory = await api("/api/revision");
    assert.equal(revAfterMemory.status, 200);
    assert.notEqual(revAfterMemory.json.revision, rev1.json.revision);
    assert.equal(revAfterMemory.json.activeLessons, rev1.json.activeLessons + 1);
    assert.equal(revAfterMemory.json.pendingCandidates, rev1.json.pendingCandidates);

    // 2. Creating a rule candidate advances revision and pendingCandidates.
    const createdCandidate = await api("/api/lessons", {
      method: "POST",
      body: {
        title: "Revision test rule candidate",
        problem: "Need to verify revision digest increments on rule candidate creation",
        solution: "Queue as a pending candidate and verify /api/revision changes.",
        tags: ["revision", "rule"],
        tier: "rule",
        repoPath: tmpRepo,
      },
    });
    assert.equal(createdCandidate.status, 200, createdCandidate.text);
    const revAfterCandidate = await api("/api/revision");
    assert.equal(revAfterCandidate.status, 200);
    assert.notEqual(revAfterCandidate.json.revision, revAfterMemory.json.revision);
    assert.equal(
      revAfterCandidate.json.pendingCandidates,
      revAfterMemory.json.pendingCandidates + 1,
    );
    assert.equal(revAfterCandidate.json.activeLessons, revAfterMemory.json.activeLessons);

    // 3. Dismissing a candidate advances revision and decrements pendingCandidates.
    const dismissed = await api(
      `/api/candidates/${encodeURIComponent(createdCandidate.json.candidate.id)}/dismiss`,
      { method: "POST" },
    );
    assert.equal(dismissed.status, 200, dismissed.text);
    const revAfterDismiss = await api("/api/revision");
    assert.equal(revAfterDismiss.status, 200);
    assert.notEqual(revAfterDismiss.json.revision, revAfterCandidate.json.revision);
    assert.equal(
      revAfterDismiss.json.pendingCandidates,
      revAfterCandidate.json.pendingCandidates - 1,
    );

    // 4. Archiving a lesson advances revision and decrements activeLessons.
    const archived = await api(
      `/api/lessons/${encodeURIComponent(createdMemory.json.lesson.id)}/archive`,
      { method: "POST" },
    );
    assert.equal(archived.status, 200, archived.text);
    const revAfterArchive = await api("/api/revision");
    assert.equal(revAfterArchive.status, 200);
    assert.notEqual(revAfterArchive.json.revision, revAfterDismiss.json.revision);
    assert.equal(revAfterArchive.json.activeLessons, revAfterDismiss.json.activeLessons - 1);
  });

  test("background spool watcher drains appended events automatically", async () => {
    const repoId = computeRepoId(tmpRepo);
    const revBefore = await api("/api/revision");
    assert.equal(revBefore.status, 200, revBefore.text);
    const transcript3 = join(transcriptsDir, "transcript-3.jsonl");
    writeJsonl(transcript3, [
      transcriptStep(0, "USER_INPUT", { content: "<USER_REQUEST>修复 ESLint 失败</USER_REQUEST>" }),
      transcriptStep(1, "TOOL_CALL", {
        status: "ERROR",
        exitCode: 1,
        content: "error ESLint: 'foo' is defined but never used",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm run lint" } }],
      }),
      transcriptStep(2, "TOOL_CALL", {
        toolCalls: [{ name: "edit_file", args: { TargetFile: "src/foo.ts" } }],
      }),
      transcriptStep(3, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "Lint passed",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm run lint" } }],
      }),
      transcriptStep(6, "NO_TOOL_CALL", { content: "Removed the unused variable." }),
    ]);
    const event = {
      eventType: "Stop",
      ts: new Date().toISOString(),
      conversationId: "conv-e2e-watch",
      workspacePaths: [tmpRepo],
      cwd: tmpRepo,
      transcriptPath: transcript3,
      lastUserInput: "修复 ESLint 失败",
      terminationReason: "COMPLETED",
    };
    appendFileSync(
      join(tmpData, "spool", "events.jsonl"),
      `${JSON.stringify(event)}\n`,
      "utf8",
    );
    const captured = await waitFor(async () => {
      const list = await api(`/api/candidates?repoId=${repoId}&status=pending&limit=100`);
      return list.json.candidates.find(
        (candidate) =>
          candidate.signalType === "error_fix_loop" &&
          candidate.conversationId === "conv-e2e-watch",
      );
    }, 8000);
    assert.ok(captured, "expected watcher or periodic sweep to capture the appended spool event");
    const revAfter = await api("/api/revision");
    assert.equal(revAfter.status, 200, revAfter.text);
    assert.notEqual(revAfter.json.revision, revBefore.json.revision);
    assert.ok(
      revAfter.json.pendingCandidates >= revBefore.json.pendingCandidates + 1,
      "expected pendingCandidates to increment after watcher captured candidate",
    );
  });

  test("overview exposes read-only non-secret Powertools provider metadata", async () => {
    const providersPath = join(
      tmpHome,
      ".gemini",
      "antigravity",
      "plugin_data",
      "agy-powertools",
      "ai-providers.json",
    );
    mkdirSync(dirname(providersPath), { recursive: true });
    const fakeSecret = "sk-sidecar-test-secret-should-not-leak";
    writeFileSync(
      providersPath,
      JSON.stringify({
        providers: [
          {
            id: "openai",
            name: "OpenAI Compatible",
            protocol: "openai",
            baseUrl: `https://user:${fakeSecret}@api.example.com/v1?token=${fakeSecret}`,
            models: ["gpt-4.1", { id: "o3" }],
            apiKey: fakeSecret,
          },
        ],
      }),
      "utf8",
    );
    const overview = await api("/api/overview");
    assert.equal(overview.status, 200, overview.text);
    const meta = overview.json.powertoolsMeta;
    assert.equal(meta.available, true);
    assert.equal(meta.path, providersPath);
    assert.equal(meta.providers.length, 1);
    assert.equal(meta.providers[0].name, "OpenAI Compatible");
    assert.equal(meta.providers[0].protocol, "openai");
    assert.deepEqual(meta.providers[0].models, ["gpt-4.1", "o3"]);
    assert.equal(JSON.stringify(meta).includes(fakeSecret), false);
    assert.ok(meta.providers[0].baseUrl.includes("[REDACTED]"));
  });

  test("P1 lifecycle: candidate restore, batch-dismiss, lesson edit/restore/delete without deleting repo files", async () => {
    const repoId = computeRepoId(tmpRepo);

    // Create two pending rule candidates for batch-dismiss & restore testing.
    const candA = await api("/api/lessons", {
      method: "POST",
      body: {
        title: "P1 batch candidate A",
        problem: "Problem A",
        solution: "Solution A",
        tier: "rule",
        repoPath: tmpRepo,
      },
    });
    const candB = await api("/api/lessons", {
      method: "POST",
      body: {
        title: "P1 batch candidate B",
        problem: "Problem B",
        solution: "Solution B",
        tier: "rule",
        repoPath: tmpRepo,
      },
    });
    assert.equal(candA.status, 200);
    assert.equal(candB.status, 200);

    // Validation checks on batch-dismiss.
    const emptyBatch = await api("/api/candidates/batch-dismiss", {
      method: "POST",
      body: { ids: [] },
    });
    assert.equal(emptyBatch.status, 400);
    const oversizedBatch = await api("/api/candidates/batch-dismiss", {
      method: "POST",
      body: { ids: Array.from({ length: 101 }, (_, i) => `cand_${i}`) },
    });
    assert.equal(oversizedBatch.status, 400);

    const revBeforeBatch = await api("/api/revision");
    const batchResult = await api("/api/candidates/batch-dismiss", {
      method: "POST",
      body: {
        ids: [candA.json.candidate.id, candB.json.candidate.id, "cand_does_not_exist"],
      },
    });
    assert.equal(batchResult.status, 200, batchResult.text);
    assert.equal(batchResult.json.ok, true);
    assert.equal(batchResult.json.dismissedCount, 2);
    assert.deepEqual(batchResult.json.notFoundIds, ["cand_does_not_exist"]);

    const revAfterBatch = await api("/api/revision");
    assert.notEqual(revAfterBatch.json.revision, revBeforeBatch.json.revision);

    // Restore candA from dismissed -> pending.
    const restoredCand = await api(
      `/api/candidates/${encodeURIComponent(candA.json.candidate.id)}/restore`,
      { method: "POST" },
    );
    assert.equal(restoredCand.status, 200, restoredCand.text);
    assert.equal(restoredCand.json.candidate.status, "pending");

    // Restoring a non-dismissed candidate must return 400.
    const restoreAgain = await api(
      `/api/candidates/${encodeURIComponent(candA.json.candidate.id)}/restore`,
      { method: "POST" },
    );
    assert.equal(restoreAgain.status, 400);

    // Apply candA as a rule file so we can verify lesson edit & delete NEVER touch the repo file.
    const appliedRule = await api(
      `/api/candidates/${encodeURIComponent(candA.json.candidate.id)}/apply`,
      {
        method: "POST",
        body: {
          targetTier: "rule",
          ruleMode: "rule_file",
          slug: "p1-lifecycle-rule",
          title: "P1 Lifecycle Rule",
          repoPath: tmpRepo,
        },
      },
    );
    assert.equal(appliedRule.status, 200, appliedRule.text);
    const ruleFilePath = join(tmpRepo, ".agents", "rules", "auto-skill-p1-lifecycle-rule.md");
    assert.equal(existsSync(ruleFilePath), true);
    const ruleFileBefore = readFileSync(ruleFilePath, "utf8");
    const lessonId = appliedRule.json.lesson.id;

    // Edit lesson via PATCH /api/lessons/:id with secret redaction.
    const secret = "sk-proj-edit-secret-1234567890abcdef";
    const revBeforeEdit = await api("/api/revision");
    const patched = await api(`/api/lessons/${encodeURIComponent(lessonId)}`, {
      method: "PATCH",
      body: {
        title: "P1 Lifecycle Rule Edited",
        problem: `Updated problem with token=${secret}`,
        solution: "Updated solution",
        errorSignature: "ERR_P1_EDITED",
        tags: ["p1", "edited"],
      },
    });
    assert.equal(patched.status, 200, patched.text);
    assert.equal(patched.json.ok, true);
    assert.equal(patched.json.writtenToDisk, false);
    assert.equal(patched.json.lesson.title, "P1 Lifecycle Rule Edited");
    assert.equal(patched.json.lesson.problem.includes(secret), false);
    assert.ok(patched.json.lesson.problem.includes("[REDACTED]"));
    assert.deepEqual(patched.json.lesson.tags, ["p1", "edited"]);
    assert.equal(readFileSync(ruleFilePath, "utf8"), ruleFileBefore, "edit must not modify repo file");
    const revAfterEdit = await api("/api/revision");
    assert.notEqual(revAfterEdit.json.revision, revBeforeEdit.json.revision);

    // Also verify POST /api/lessons/:id/update alias works.
    const postUpdated = await api(`/api/lessons/${encodeURIComponent(lessonId)}/update`, {
      method: "POST",
      body: { solution: "Updated solution v2" },
    });
    assert.equal(postUpdated.status, 200, postUpdated.text);
    assert.equal(postUpdated.json.lesson.solution, "Updated solution v2");

    // Archive -> verify status=all search finds archived lesson -> restore to active.
    const archived = await api(`/api/lessons/${encodeURIComponent(lessonId)}/archive`, {
      method: "POST",
    });
    assert.equal(archived.status, 200);
    const searchAll = await api(
      `/api/lessons?repoId=${repoId}&status=all&q=${encodeURIComponent("ERR_P1_EDITED")}`,
    );
    assert.equal(searchAll.status, 200, searchAll.text);
    assert.ok(
      searchAll.json.lessons.some((item) => item.id === lessonId && item.status === "archived"),
      "status=all search should include archived lessons",
    );

    const restoredLesson = await api(`/api/lessons/${encodeURIComponent(lessonId)}/restore`, {
      method: "POST",
    });
    assert.equal(restoredLesson.status, 200, restoredLesson.text);
    assert.equal(restoredLesson.json.lesson.status, "active");

    // Delete SQLite lesson via DELETE /api/lessons/:id — must NOT delete the repo file!
    const revBeforeDelete = await api("/api/revision");
    const deleted = await api(`/api/lessons/${encodeURIComponent(lessonId)}`, {
      method: "DELETE",
    });
    assert.equal(deleted.status, 200, deleted.text);
    assert.equal(deleted.json.ok, true);
    assert.equal(deleted.json.deleted, true);
    assert.equal(deleted.json.deletedRepoFile, false);
    assert.equal(existsSync(ruleFilePath), true, "deleting SQLite lesson must not delete repo file");
    assert.equal(readFileSync(ruleFilePath, "utf8"), ruleFileBefore);
    const revAfterDelete = await api("/api/revision");
    assert.notEqual(revAfterDelete.json.revision, revBeforeDelete.json.revision);
  });

  test("P1 audit rollback and diagnostics real-time observability endpoints", async () => {
    const repoId = computeRepoId(tmpRepo);
    const ruleFilePath = join(tmpRepo, ".agents", "rules", "auto-skill-p1-lifecycle-rule.md");
    const beforeOverwrite = readFileSync(ruleFilePath, "utf8");

    // Create a candidate and overwrite the existing rule file so a backup is created.
    const overwriteCand = await api("/api/lessons", {
      method: "POST",
      body: {
        title: "P1 Rollback Overwrite",
        problem: "Overwrite existing rule to test rollback",
        solution: "Apply new version then roll back",
        tier: "rule",
        repoPath: tmpRepo,
      },
    });
    assert.equal(overwriteCand.status, 200);
    const overwritten = await api(
      `/api/candidates/${encodeURIComponent(overwriteCand.json.candidate.id)}/apply`,
      {
        method: "POST",
        body: {
          targetTier: "rule",
          ruleMode: "rule_file",
          slug: "p1-lifecycle-rule",
          title: "P1 Lifecycle Rule Overwritten V2",
          markdownContent: "# P1 Lifecycle Rule Overwritten V2\n\nReplaced content.\n",
          repoPath: tmpRepo,
        },
      },
    );
    assert.equal(overwritten.status, 200, overwritten.text);
    assert.ok(overwritten.json.backupPath);
    const afterOverwrite = readFileSync(ruleFilePath, "utf8");
    assert.notEqual(afterOverwrite, beforeOverwrite);

    // List audit logs and verify canRollback flag.
    const auditList = await api(`/api/audit?repoId=${repoId}&limit=20`);
    assert.equal(auditList.status, 200, auditList.text);
    assert.ok(Array.isArray(auditList.json.auditLogs));
    const rollbackable = auditList.json.auditLogs.find(
      (entry) =>
        entry.action === "apply_rule" &&
        entry.backupPath === overwritten.json.backupPath &&
        entry.canRollback === true,
    );
    assert.ok(rollbackable, "expected overwrite audit log to be marked canRollback=true");

    // Preview rollback (must be read-only).
    const rbPreview = await api(`/api/audit/${rollbackable.id}/rollback-preview`, {
      method: "POST",
    });
    assert.equal(rbPreview.status, 200, rbPreview.text);
    assert.equal(rbPreview.json.ok, true);
    assert.equal(rbPreview.json.nextContent, beforeOverwrite);
    assert.ok(rbPreview.json.unifiedDiff.includes("-# P1 Lifecycle Rule Overwritten V2"));
    assert.equal(readFileSync(ruleFilePath, "utf8"), afterOverwrite);

    // Execute rollback.
    const revBeforeRollback = await api("/api/revision");
    const rbApply = await api(`/api/audit/${rollbackable.id}/rollback`, {
      method: "POST",
    });
    assert.equal(rbApply.status, 200, rbApply.text);
    assert.equal(rbApply.json.ok, true);
    assert.ok(rbApply.json.safetyBackupPath);
    assert.equal(readFileSync(rbApply.json.safetyBackupPath, "utf8"), afterOverwrite);
    assert.equal(readFileSync(ruleFilePath, "utf8"), beforeOverwrite);
    assert.equal(rbApply.json.rollbackAuditLog.action, "rollback");
    const revAfterRollback = await api("/api/revision");
    assert.notEqual(revAfterRollback.json.revision, revBeforeRollback.json.revision);

    // Invalid audit IDs return 400 / 404.
    const badAuditId = await api("/api/audit/not-a-number/rollback-preview", { method: "POST" });
    assert.equal(badAuditId.status, 400);
    const missingAudit = await api("/api/audit/999999/rollback-preview", { method: "POST" });
    assert.equal(missingAudit.status, 404);

    // Verify diagnostics observability fields on both /api/overview and /api/diagnostics.
    const overview = await api(`/api/overview?repoId=${repoId}`);
    assert.equal(overview.status, 200, overview.text);
    assert.ok(Array.isArray(overview.json.recentToolEvents));
    assert.ok(overview.json.recentToolEvents.length >= 1);
    assert.ok(overview.json.recentToolEvents.length <= 15);
    assert.equal(typeof overview.json.recentToolEvents[0].toolName, "string");
    assert.equal(typeof overview.json.recentToolEvents[0].repoName, "string");
    assert.equal(typeof overview.json.recentToolEvents[0].isError, "boolean");
    assert.ok(Array.isArray(overview.json.recentAuditLogs));
    assert.ok(overview.json.recentAuditLogs.length >= 1);
    assert.equal(typeof overview.json.recentAuditLogs[0].canRollback, "boolean");
    assert.equal(typeof overview.json.lastCapturedEventAt, "string");
    assert.ok(overview.json.spoolStatus);
    assert.equal(typeof overview.json.spoolStatus.fileSizeBytes, "number");
    assert.equal(typeof overview.json.spoolStatus.consumedBytes, "number");
    assert.equal(typeof overview.json.spoolStatus.pendingBytes, "number");

    const diag = await api(`/api/diagnostics?repoId=${repoId}&eventsLimit=5&auditLimit=5`);
    assert.equal(diag.status, 200, diag.text);
    assert.ok(diag.json.recentToolEvents.length <= 5);
    assert.ok(diag.json.recentAuditLogs.length <= 5);
    assert.equal(typeof diag.json.spoolStatus.fileSizeBytes, "number");
    assert.equal(typeof diag.json.lastCapturedEventAt, "string");
    assert.ok(diag.json.analytics);
    assert.equal(typeof diag.json.analytics.totalHits, "number");
  });

  test("Phase 2 E2E: conflict 409, similarity hints, history, demotion, and sanitized pack transfer", async () => {
    const repoId = computeRepoId(tmpRepo);

    // 1. Create and apply a rule into AGENTS.md managed block.
    const cand1 = await api("/api/lessons", {
      method: "POST",
      body: {
        title: "Phase 2 Managed Rule",
        problem: "Deployment build misses typecheck step",
        solution: "Run npm run typecheck before npm run build",
        errorSignature: "ERR_DEPLOY_TYPECHECK",
        tags: ["build", "typecheck"],
        tier: "rule",
        repoPath: tmpRepo,
      },
    });
    assert.equal(cand1.status, 200, cand1.text);

    const preview1 = await api(
      `/api/candidates/${encodeURIComponent(cand1.json.candidate.id)}/preview`,
      {
        method: "POST",
        body: {
          targetTier: "rule",
          ruleMode: "agents_md_block",
          slug: "phase2-managed-rule",
          repoPath: tmpRepo,
        },
      },
    );
    assert.equal(preview1.status, 200, preview1.text);
    assert.equal(preview1.json.managedEntryHash, null);

    const apply1 = await api(
      `/api/candidates/${encodeURIComponent(cand1.json.candidate.id)}/apply`,
      {
        method: "POST",
        body: {
          targetTier: "rule",
          ruleMode: "agents_md_block",
          slug: "phase2-managed-rule",
          expectedBaseHash: preview1.json.baseContentHash,
          expectedManagedEntryHash: preview1.json.managedEntryHash,
          repoPath: tmpRepo,
        },
      },
    );
    assert.equal(apply1.status, 200, apply1.text);
    const ruleLessonId = apply1.json.lesson.id;
    assert.equal(apply1.json.lesson.version, 1);

    // 2. Verify pending candidate lists similar existing lessons.
    const candSimilar = await api("/api/lessons", {
      method: "POST",
      body: {
        title: "Phase 2 Managed Rule Updated",
        problem: "Deployment build misses typecheck step again",
        solution: "Always run npm run typecheck and npm test",
        errorSignature: "ERR_DEPLOY_TYPECHECK",
        tier: "rule",
        repoPath: tmpRepo,
      },
    });
    assert.equal(candSimilar.status, 200, candSimilar.text);
    const listPending = await api(`/api/candidates?repoId=${repoId}&status=pending`);
    assert.equal(listPending.status, 200, listPending.text);
    const enriched = listPending.json.candidates.find(
      (c) => c.id === candSimilar.json.candidate.id,
    );
    assert.ok(enriched);
    assert.ok(Array.isArray(enriched.similarLessons));
    assert.ok(enriched.similarLessons.some((m) => m.id === ruleLessonId));

    // 3. Conflict 409 when rule_file changes externally between preview and apply.
    const ruleFilePreview = await api(
      `/api/candidates/${encodeURIComponent(candSimilar.json.candidate.id)}/preview`,
      {
        method: "POST",
        body: {
          targetTier: "rule",
          ruleMode: "rule_file",
          slug: "phase2-conflict-file",
          repoPath: tmpRepo,
        },
      },
    );
    assert.equal(ruleFilePreview.status, 200);
    assert.equal(ruleFilePreview.json.baseContentHash, null);
    const conflictPath = join(tmpRepo, ".agents", "rules", "auto-skill-phase2-conflict-file.md");
    mkdirSync(dirname(conflictPath), { recursive: true });
    writeFileSync(conflictPath, "# Created externally\n", "utf8");

    const conflictResp = await api(
      `/api/candidates/${encodeURIComponent(candSimilar.json.candidate.id)}/apply`,
      {
        method: "POST",
        body: {
          targetTier: "rule",
          ruleMode: "rule_file",
          slug: "phase2-conflict-file",
          expectedBaseHash: ruleFilePreview.json.baseContentHash,
          repoPath: tmpRepo,
        },
      },
    );
    assert.equal(conflictResp.status, 409, conflictResp.text);
    assert.equal(conflictResp.json.error, "promotion_conflict");
    assert.ok(conflictResp.json.latestPreview);

    // 4. Demote AGENTS.md rule -> skill with cleanup preview + apply + history chain.
    const demotePrev = await api(`/api/lessons/${encodeURIComponent(ruleLessonId)}/demote-preview`, {
      method: "POST",
      body: { targetTier: "skill", removeSourceEntry: true },
    });
    assert.equal(demotePrev.status, 200, demotePrev.text);
    assert.equal(demotePrev.json.sourceCleanupRelativePath, "AGENTS.md");

    const demoteApplied = await api(`/api/lessons/${encodeURIComponent(ruleLessonId)}/demote`, {
      method: "POST",
      body: { targetTier: "skill", removeSourceEntry: true },
    });
    assert.equal(demoteApplied.status, 200, demoteApplied.text);
    assert.equal(demoteApplied.json.newLesson.tier, "skill");
    assert.equal(demoteApplied.json.newLesson.version, 2);

    const historyResp = await api(
      `/api/lessons/${encodeURIComponent(demoteApplied.json.newLesson.id)}/history`,
    );
    assert.equal(historyResp.status, 200, historyResp.text);
    assert.equal(historyResp.json.history.length, 2);
    assert.equal(historyResp.json.history[0].status, "superseded");
    assert.equal(historyResp.json.history[1].status, "active");

    // 5. Export sanitized pack & preview/apply import into a fresh repo path without disk writes.
    const exported = await api(`/api/packs/export?repoId=${repoId}&includeGlobal=false`);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.json.ok, true);
    assert.ok(exported.json.pack.count >= 1);

    const importTargetRepo = join(dirname(tmpRepo), "phase2-import-target");
    mkdirSync(importTargetRepo, { recursive: true });
    const importPreview = await api("/api/packs/import-preview", {
      method: "POST",
      body: { pack: exported.json.pack, repoPath: importTargetRepo },
    });
    assert.equal(importPreview.status, 200, importPreview.text);
    assert.equal(importPreview.json.writtenToDisk, false);
    assert.ok(importPreview.json.total >= 1);

    const importApply = await api("/api/packs/import", {
      method: "POST",
      body: { pack: exported.json.pack, repoPath: importTargetRepo },
    });
    assert.equal(importApply.status, 200, importApply.text);
    assert.equal(importApply.json.writtenToDisk, false);
    assert.equal(existsSync(join(importTargetRepo, ".agents")), false);
  });
});

describe("sidecar UI static security scan", () => {
  test("UI files contain no unsafe DOM APIs, inline handlers, inline scripts, or styles", () => {
    const files = {
      html: join(projectRoot, "src", "sidecar", "ui", "index.html"),
      js: join(projectRoot, "src", "sidecar", "ui", "app.js"),
      css: join(projectRoot, "src", "sidecar", "ui", "styles.css"),
    };
    const forbidden = [
      { name: "innerHTML", pattern: /innerHTML/i },
      { name: "outerHTML", pattern: /outerHTML/i },
      { name: "insertAdjacentHTML", pattern: /insertAdjacentHTML/i },
      { name: "eval(", pattern: /\beval\s*\(/i },
      { name: "new Function", pattern: /new\s+Function/i },
      { name: "inline event handler on*=", pattern: /\bon[a-z]+\s*=/i },
    ];
    const contents = {};
    for (const [key, filePath] of Object.entries(files)) {
      const raw = readFileSync(filePath, "utf8");
      contents[key] = raw;
      assert.ok(raw.length > 0, `${filePath} should not be empty`);
      for (const rule of forbidden) {
        assert.equal(rule.pattern.test(raw), false, `${filePath} must not contain ${rule.name}`);
      }
    }

    assert.equal(/<style[\s>]/i.test(contents.html), false);
    assert.equal(/\sstyle\s*=/i.test(contents.html), false);
    const scriptTags = [...contents.html.matchAll(/<script\b([^>]*)>/gi)];
    const inlineScripts = scriptTags.filter((match) => !/\bsrc\s*=/i.test(match[1] || ""));
    assert.equal(inlineScripts.length, 0, "index.html must not contain inline <script> blocks");
    assert.ok(contents.html.includes('class="ptmod-auto-skill-root"'));

    assert.ok(contents.js.includes("document.createElement"));
    assert.ok(contents.js.includes("textContent"));
    assert.ok(contents.js.includes("x-sidecar-token"));
    assert.ok(contents.js.includes("onWorkspaceChange"));
    assert.ok(contents.js.includes("workspace-change"));
    assert.ok(contents.js.includes("addEventListener"));
    assert.ok(contents.js.includes("/api/revision"));
    assert.ok(contents.js.includes("visibilityState"));
    assert.ok(contents.js.includes("activeElement"));
    assert.ok(contents.js.includes("/api/candidates/batch-dismiss"));
    assert.ok(contents.js.includes("/restore"));
    assert.ok(contents.js.includes("/api/audit/"));
    assert.ok(contents.js.includes("rollback-preview"));
    assert.ok(contents.js.includes("spoolStatus"));
    assert.ok(contents.js.includes("recentToolEvents"));
    assert.ok(contents.js.includes("hasDirtyLessonEditDraft"));
    assert.ok(contents.js.includes("/api/packs/export"));
    assert.ok(contents.js.includes("/api/packs/import-preview"));
    assert.ok(contents.js.includes("/demote-preview"));
    assert.ok(contents.js.includes("/history"));
    assert.ok(contents.js.includes("similarLessons"));

    assert.ok(contents.css.includes(":root.dark"));
    assert.ok(contents.css.includes('body[data-agy-theme="dark"]'));
    const semanticVariables = [
      "--background",
      "--card",
      "--sidebar",
      "--border",
      "--foreground",
      "--secondary",
      "--secondary-foreground",
      "--muted-foreground",
      "--primary",
      "--success",
      "--warning",
      "--error",
    ];
    for (const variable of semanticVariables) {
      assert.ok(
        contents.css.includes(`var(${variable},`),
        `styles.css should reuse var(${variable}, ...)`,
      );
    }
    const classNames = [...contents.css.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)].map(
      (match) => match[1],
    );
    for (const name of classNames) {
      if (name === "dark") continue;
      assert.ok(
        name.startsWith("ptmod-auto-skill-"),
        `unexpected CSS class selector .${name}`,
      );
    }
  });
});
