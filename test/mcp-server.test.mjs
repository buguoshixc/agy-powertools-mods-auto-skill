import assert from "node:assert/strict";
import {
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
import { PassThrough } from "node:stream";
import { after, describe, test } from "node:test";

import {
  AutoSkillRepository,
  RULES_AGGREGATE_TOKEN_BUDGET,
  RULE_FILE_MAX_BYTES,
  computeRepoId,
  normalizeRepoPath,
  openAutoSkillDb,
} from "../dist/index.js";
import { MCP_ERROR_CODES, McpStdioServer } from "../dist/mcp/protocol.js";
import { createAutoSkillMcpServer } from "../dist/mcp/server.js";
import { estimateTokens } from "../dist/writer/budget.js";

const tempRoot = mkdtempSync(join(tmpdir(), "agy-auto-skill-mcp-"));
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

function withTimeout(promise, label, timeoutMs = 5000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new Error(`Timed out waiting for ${label}`));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

function createMcpHarness(t, options) {
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  const server = createAutoSkillMcpServer({
    dataDir: options.dataDir,
    defaultRepoPath: options.defaultRepoPath,
    home: options.home,
    input,
    output,
    errorOutput,
  });
  t.after(() => {
    try {
      server.close();
    } catch {
      // Ignore double-close errors in cleanup.
    }
  });

  const waiters = new Map();
  const messages = [];
  let buffer = "";
  let stderrText = "";
  output.setEncoding("utf8");
  output.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        const parsed = JSON.parse(line);
        messages.push(parsed);
        if (parsed.id !== null && parsed.id !== undefined && waiters.has(parsed.id)) {
          const waiter = waiters.get(parsed.id);
          waiters.delete(parsed.id);
          waiter.resolve(parsed);
        }
      }
      index = buffer.indexOf("\n");
    }
  });
  errorOutput.setEncoding("utf8");
  errorOutput.on("data", (chunk) => {
    stderrText += chunk;
  });

  let nextId = 1;
  function sendRaw(line) {
    input.write(line);
  }
  function sendMessage(message) {
    input.write(`${JSON.stringify(message)}\n`);
  }
  function sendNotification(method, params) {
    const message = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    sendMessage(message);
  }
  function sendRequest(method, params, id = nextId++) {
    const promise = new Promise((resolve) => {
      waiters.set(id, { resolve });
    });
    const message = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message.params = params;
    sendMessage(message);
    return withTimeout(promise, `${method} response id=${id}`);
  }
  async function callTool(name, args) {
    const response = await sendRequest("tools/call", { name, arguments: args });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const result = response.result;
    assert.ok(Array.isArray(result.content));
    assert.equal(result.content[0].type, "text");
    return {
      result,
      text: result.content[0].text,
      json: JSON.parse(result.content[0].text),
    };
  }

  return {
    input,
    output,
    errorOutput,
    server,
    messages,
    sendRaw,
    sendMessage,
    sendNotification,
    sendRequest,
    callTool,
    getStderr: () => stderrText,
    getNextId: () => nextId,
  };
}

function setupMcpEnv(prefix) {
  const root = nextDir(prefix);
  const dataDir = join(root, "data");
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  return { root, dataDir, home, repo };
}

function readRepository(dataDir, callback) {
  const handle = openAutoSkillDb(join(dataDir, "auto-skill.db"));
  try {
    return callback(new AutoSkillRepository(handle.db));
  } finally {
    handle.close();
  }
}

function collectLines(stream) {
  const lines = [];
  const waiters = [];
  let buffer = "";
  let cursor = 0;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        lines.push(line);
        while (waiters.length > 0) waiters.shift()();
      }
      index = buffer.indexOf("\n");
    }
  });
  return {
    lines,
    async next() {
      while (lines.length <= cursor) {
        await withTimeout(
          new Promise((resolvePromise) => waiters.push(resolvePromise)),
          "next output line",
        );
      }
      const line = lines[cursor];
      cursor += 1;
      return line;
    },
  };
}

describe("mcp: stdio protocol and tool discovery", () => {
  test("handles initialize negotiation, notifications, ping, and tools/list", async (t) => {
    const env = setupMcpEnv("protocol");
    const harness = createMcpHarness(t, {
      dataDir: env.dataDir,
      home: env.home,
      defaultRepoPath: env.repo,
    });

    const initOld = await harness.sendRequest("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(initOld.jsonrpc, "2.0");
    assert.equal(initOld.result.protocolVersion, "2024-11-05");
    assert.equal(initOld.result.capabilities.tools.listChanged, false);
    assert.equal(initOld.result.serverInfo.name, "agy-powertools-mods-auto-skill");
    assert.equal(initOld.result.serverInfo.version, "0.2.0");
    assert.equal(typeof initOld.result.instructions, "string");

    const initNew = await harness.sendRequest("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(initNew.result.protocolVersion, "2025-03-26");

    const initUnknown = await harness.sendRequest("initialize", {
      protocolVersion: "1999-01-01",
    });
    assert.ok(["2024-11-05", "2025-03-26"].includes(initUnknown.result.protocolVersion));

    const beforeNotification = harness.messages.length;
    harness.sendNotification("notifications/initialized");
    const ping = await harness.sendRequest("ping");
    assert.deepEqual(ping.result, {});
    assert.equal(harness.messages.length, beforeNotification + 1);
    assert.equal(
      harness.messages.slice(beforeNotification).every((message) => message.id !== undefined),
      true,
    );

    const list = await harness.sendRequest("tools/list");
    const tools = list.result.tools;
    assert.equal(tools.length, 3);
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["search_lessons", "record_lesson", "get_rules_budget"],
    );
    const pluginManifest = JSON.parse(
      readFileSync(new URL("../plugin.json", import.meta.url), "utf8"),
    );
    const mcpConfig = JSON.parse(
      readFileSync(new URL("../mcp_config.json", import.meta.url), "utf8"),
    );
    const serverNames = Object.keys(mcpConfig.mcpServers ?? {});
    assert.ok(serverNames.length >= 1);
    for (const tool of tools) {
      assert.equal(typeof tool.description, "string");
      assert.ok(tool.description.length > 0);
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(tool.inputSchema.additionalProperties, false);
      for (const serverName of serverNames) {
        const fullName = `mcp_${pluginManifest.name}_${serverName}_${tool.name}`;
        assert.ok(
          fullName.length <= 64,
          `Antigravity namespaced MCP tool name exceeds 64 chars (${fullName.length}): ${fullName}`,
        );
      }
    }
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    assert.deepEqual(byName.get("search_lessons").inputSchema.required, ["query"]);
    assert.deepEqual(Object.keys(byName.get("search_lessons").inputSchema.properties).sort(), [
      "includeGlobal",
      "limit",
      "query",
      "repoPath",
      "tier",
    ]);
    assert.deepEqual(byName.get("search_lessons").inputSchema.properties.tier.enum, [
      "rule",
      "skill",
      "memory",
    ]);
    assert.deepEqual(byName.get("record_lesson").inputSchema.required, [
      "title",
      "problem",
      "solution",
    ]);
    assert.deepEqual(byName.get("record_lesson").inputSchema.properties.tier.enum, [
      "rule",
      "skill",
      "memory",
    ]);
    assert.deepEqual(byName.get("get_rules_budget").inputSchema.required, [
      "repoPath",
    ]);

    const unknownMethod = await harness.sendRequest("does/not/exist");
    assert.equal(unknownMethod.error.code, MCP_ERROR_CODES.METHOD_NOT_FOUND);

    harness.sendNotification("notifications/cancelled", { requestId: 99 });
    const afterCancel = await harness.sendRequest("ping");
    assert.deepEqual(afterCancel.result, {});
    for (const message of harness.messages) {
      assert.equal(message.jsonrpc, "2.0");
    }
  });

  test("returns clean JSON-RPC errors and logs diagnostics only to stderr", async (t) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    const server = new McpStdioServer({ input, output, errorOutput });
    let closeCalls = 0;
    server.onClose(() => {
      closeCalls += 1;
    });
    server.registerTool(
      {
        name: "explode",
        description: "Always throws.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      () => {
        throw new Error("boom");
      },
    );
    server.registerTool(
      {
        name: "echo",
        description: "Echoes message.",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string", minLength: 1 } },
          required: ["message"],
          additionalProperties: false,
        },
      },
      (args) => ({ content: [{ type: "text", text: String(args.message) }] }),
    );
    server.start();
    t.after(() => server.stop());

    const collector = collectLines(output);
    let stderrText = "";
    errorOutput.setEncoding("utf8");
    errorOutput.on("data", (chunk) => {
      stderrText += chunk;
    });

    input.write("{not valid json\n");
    const parseError = JSON.parse(await collector.next());
    assert.equal(parseError.id, null);
    assert.equal(parseError.error.code, MCP_ERROR_CODES.PARSE_ERROR);
    assert.equal(parseError.error.message, "Parse error");

    input.write(`${JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" })}\n`);
    const invalidRequest = JSON.parse(await collector.next());
    assert.equal(invalidRequest.id, 1);
    assert.equal(invalidRequest.error.code, MCP_ERROR_CODES.INVALID_REQUEST);

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "unknown/method" })}\n`);
    const methodNotFound = JSON.parse(await collector.next());
    assert.equal(methodNotFound.id, 2);
    assert.equal(methodNotFound.error.code, MCP_ERROR_CODES.METHOD_NOT_FOUND);

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "echo", arguments: {} },
      })}\n`,
    );
    const missingParam = JSON.parse(await collector.next());
    assert.equal(missingParam.id, 3);
    assert.equal(missingParam.error.code, MCP_ERROR_CODES.INVALID_PARAMS);
    assert.match(missingParam.error.message, /missing required property "message"/);

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "echo", arguments: { message: "hi", extra: true } },
      })}\n`,
    );
    const unexpectedParam = JSON.parse(await collector.next());
    assert.equal(unexpectedParam.error.code, MCP_ERROR_CODES.INVALID_PARAMS);
    assert.match(unexpectedParam.error.message, /unexpected property "extra"/);

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "missing-tool", arguments: {} },
      })}\n`,
    );
    const unknownTool = JSON.parse(await collector.next());
    assert.equal(unknownTool.error.code, MCP_ERROR_CODES.INVALID_PARAMS);
    assert.match(unknownTool.error.message, /Unknown tool/);

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "explode", arguments: {} },
      })}\n`,
    );
    const internalError = JSON.parse(await collector.next());
    assert.equal(internalError.id, 6);
    assert.equal(internalError.error.code, MCP_ERROR_CODES.INTERNAL_ERROR);

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "echo", arguments: { message: "hello" } },
      })}\n`,
    );
    const okResponse = JSON.parse(await collector.next());
    assert.equal(okResponse.id, 7);
    assert.equal(okResponse.result.content[0].text, "hello");

    // Notifications must be processed without emitting a response line.
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "echo", arguments: { message: "silent" } },
      })}\n`,
    );
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" })}\n`);
    const pingAfterNotification = JSON.parse(await collector.next());
    assert.equal(pingAfterNotification.id, 8);
    assert.deepEqual(pingAfterNotification.result, {});
    assert.equal(collector.lines.length, 9);

    for (const line of collector.lines) {
      const message = JSON.parse(line);
      assert.equal(message.jsonrpc, "2.0");
      assert.notEqual(message.id, undefined);
      assert.ok(
        Object.prototype.hasOwnProperty.call(message, "result") ||
          Object.prototype.hasOwnProperty.call(message, "error"),
      );
    }
    assert.ok(stderrText.includes("[auto-skill-mcp]"));
    assert.equal(stderrText.includes("hello"), false);

    server.stop();
    server.stop();
    assert.equal(closeCalls, 1);
  });

  test("closes SQLite after the input stream ends", async () => {
    const env = setupMcpEnv("stdin-end");
    const input = new PassThrough();
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    const server = createAutoSkillMcpServer({
      dataDir: env.dataDir,
      home: env.home,
      input,
      output,
      errorOutput,
    });
    const collector = collectLines(output);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
    const ping = JSON.parse(await collector.next());
    assert.deepEqual(ping.result, {});
    input.end();
    await server.waitForIdle();
    // A separate connection can reopen and read the database after the server closed it.
    const stats = readRepository(env.dataDir, (repo) => repo.getStats());
    assert.equal(stats.lessons, 0);
    server.close();
  });
});

describe("mcp: record_lesson and search_lessons", () => {
  test("writes memory lessons directly, redacts secrets, and queues rule/skill candidates without touching repo files", async (t) => {
    const env = setupMcpEnv("record-search");
    const harness = createMcpHarness(t, {
      dataDir: env.dataDir,
      home: env.home,
      defaultRepoPath: env.repo,
    });
    const expectedRepoId = computeRepoId(normalizeRepoPath(env.repo));
    const secretKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";

    const recordMemory = await harness.callTool("record_lesson", {
      title: "Docker build cache permission denied",
      problem: `Docker build fails with EACCES on the buildkit cache using ${secretKey}.`,
      solution: "Reset ownership of the buildkit cache and rebuild. password=super-secret-password",
      errorSignature: "EACCES permission denied buildkit",
      tags: ["docker", "permissions"],
      repoPath: env.repo,
    });
    assert.equal(recordMemory.result.isError, undefined);
    assert.equal(recordMemory.json.ok, true);
    assert.equal(recordMemory.json.tier, "memory");
    assert.equal(recordMemory.json.status, "recorded");
    assert.equal(recordMemory.json.recorded, true);
    assert.equal(recordMemory.json.writtenToDisk, false);
    assert.equal(recordMemory.json.repoId, expectedRepoId);
    assert.ok(recordMemory.json.lessonId);
    assert.equal(recordMemory.json.lesson.tier, "memory");
    assert.equal(recordMemory.json.lesson.slug, "docker-build-cache-permission-denied");
    assert.equal(recordMemory.json.lesson.repoId, expectedRepoId);
    assert.ok(recordMemory.json.lesson.problem.includes("[REDACTED]"));
    assert.equal(recordMemory.json.lesson.problem.includes(secretKey), false);
    assert.equal(recordMemory.json.lesson.solution.includes("super-secret-password"), false);
    assert.ok(recordMemory.json.lesson.solution.includes("[REDACTED]"));
    assert.equal(typeof recordMemory.json.message, "string");

    const recordCjk = await harness.callTool("record_lesson", {
      title: "数据库连接池耗尽排查",
      problem: "PostgreSQL 数据库连接超时，连接池耗尽。",
      solution: "检查连接池配置并增加最大连接数。",
      tags: ["数据库", "PostgreSQL"],
      tier: "memory",
    });
    assert.equal(recordCjk.json.tier, "memory");
    assert.equal(recordCjk.json.repoId, expectedRepoId);
    assert.equal(recordCjk.json.lesson.repoId, expectedRepoId);
    assert.ok(Array.isArray(recordCjk.json.similarLessons));

    const recordSimilar = await harness.callTool("record_lesson", {
      title: "Docker build cache EACCES workaround",
      problem: "Docker buildkit cache fails with permission denied",
      solution: "Fix cache permissions",
      errorSignature: "EACCES permission denied buildkit",
      tier: "memory",
      repoPath: env.repo,
    });
    assert.ok(
      recordSimilar.json.similarLessons.some((item) => item.id === recordMemory.json.lessonId),
      "record_lesson should surface similar existing lessons",
    );

    const candidateRule = await harness.callTool("record_lesson", {
      title: "Rule Candidate Needs Sidecar Approval",
      problem: "Rule-only problem summary.",
      solution: "Rule-only resolution summary.",
      tier: "rule",
      repoPath: env.repo,
    });
    assert.equal(candidateRule.result.isError, undefined);
    assert.equal(candidateRule.json.ok, true);
    assert.equal(candidateRule.json.tier, "rule");
    assert.equal(candidateRule.json.status, "pending");
    assert.equal(candidateRule.json.candidateStatus, "pending");
    assert.equal(candidateRule.json.pendingApproval, true);
    assert.equal(candidateRule.json.writtenToDisk, false);
    assert.equal(candidateRule.json.recorded, false);
    assert.ok(candidateRule.json.candidateId);
    assert.equal(candidateRule.json.candidate.id, candidateRule.json.candidateId);
    assert.equal(candidateRule.json.candidate.status, "pending");
    assert.equal(candidateRule.json.candidate.recommendedTier, "rule");
    assert.match(candidateRule.json.message, /pending/i);
    assert.match(candidateRule.json.message, /Sidecar/i);
    assert.match(candidateRule.json.message, /review/i);

    const candidateRuleRepeat = await harness.callTool("record_lesson", {
      title: "Rule Candidate Needs Sidecar Approval",
      problem: "Rule-only problem summary.",
      solution: "Rule-only resolution summary.",
      tier: "rule",
      repoPath: env.repo,
    });
    assert.equal(candidateRuleRepeat.json.candidateId, candidateRule.json.candidateId);
    assert.equal(candidateRuleRepeat.json.created, false);
    assert.equal(candidateRuleRepeat.json.candidate.occurrenceCount, 2);

    const candidateSkill = await harness.callTool("record_lesson", {
      title: "Skill Candidate Needs Sidecar Approval",
      problem: "Skill-only problem summary.",
      solution: "Skill-only resolution summary.",
      tier: "skill",
      repoPath: env.repo,
    });
    assert.equal(candidateSkill.json.status, "pending");
    assert.equal(candidateSkill.json.candidate.recommendedTier, "skill");
    assert.match(candidateSkill.json.message, /Sidecar/i);
    assert.match(candidateSkill.json.candidate.draftMarkdown, /^---\n/);

    assert.equal(existsSync(join(env.repo, ".agents")), false);
    assert.equal(existsSync(join(env.repo, "AGENTS.md")), false);
    assert.deepEqual(readdirSync(env.repo), []);

    const dbState = readRepository(env.dataDir, (repo) => ({
      stats: repo.getStats(expectedRepoId),
      memoryLesson: repo.getLesson(recordMemory.json.lessonId),
      cjkLesson: repo.getLesson(recordCjk.json.lessonId),
      candidates: repo.listCandidates({ repoId: expectedRepoId, status: "pending" }),
      ruleLesson: repo.getLesson(candidateRule.json.candidateId),
    }));
    assert.equal(dbState.stats.lessons, 3);
    assert.equal(dbState.stats.activeLessons, 3);
    assert.equal(dbState.stats.candidates, 2);
    assert.equal(dbState.stats.pendingCandidates, 2);
    assert.equal(dbState.memoryLesson.tier, "memory");
    assert.equal(dbState.memoryLesson.hitCount, 0);
    assert.equal(dbState.memoryLesson.problem.includes(secretKey), false);
    assert.equal(dbState.cjkLesson.title, "数据库连接池耗尽排查");
    assert.equal(dbState.candidates.length, 2);
    assert.deepEqual(
      new Set(dbState.candidates.map((candidate) => candidate.recommendedTier)),
      new Set(["rule", "skill"]),
    );
    assert.equal(dbState.ruleLesson, null);

    const firstSearch = await harness.callTool("search_lessons", {
      query: "docker buildkit cache permission",
      repoPath: env.repo,
    });
    assert.equal(firstSearch.result.isError, undefined);
    assert.equal(firstSearch.json.query, "docker buildkit cache permission");
    assert.equal(firstSearch.json.count, firstSearch.json.matches.length);
    assert.equal(firstSearch.json.hitCount, firstSearch.json.matches.length);
    assert.ok(firstSearch.json.matches.length >= 1);
    const match = firstSearch.json.matches.find(
      (item) => item.id === recordMemory.json.lessonId,
    );
    assert.ok(match);
    assert.equal(match.title, "Docker build cache permission denied");
    assert.equal(match.hitCount, 1);
    assert.equal(typeof match.score, "number");
    assert.ok(Number.isFinite(match.score));
    assert.ok(["fts", "like", "fts+like"].includes(match.matchType));
    assert.ok(match.tags.includes("docker"));

    const secondSearch = await harness.callTool("search_lessons", {
      query: "docker buildkit cache permission",
      repoPath: env.repo,
    });
    const secondMatch = secondSearch.json.matches.find(
      (item) => item.id === recordMemory.json.lessonId,
    );
    assert.ok(secondMatch);
    assert.equal(secondMatch.hitCount, 2);
    assert.equal(
      readRepository(env.dataDir, (repo) =>
        repo.getLesson(recordMemory.json.lessonId),
      ).hitCount,
      2,
    );

    const cjkSearch = await harness.callTool("search_lessons", {
      query: "数据库连接",
      repoPath: env.repo,
      tier: "memory",
    });
    const cjkMatch = cjkSearch.json.matches.find(
      (item) => item.id === recordCjk.json.lessonId,
    );
    assert.ok(cjkMatch);
    assert.equal(cjkMatch.matchType, "like");
    assert.equal(cjkMatch.hitCount, 1);

    const ruleOnlySearch = await harness.callTool("search_lessons", {
      query: "Rule Candidate Needs Sidecar Approval",
      repoPath: env.repo,
      tier: "rule",
      includeGlobal: false,
    });
    assert.deepEqual(ruleOnlySearch.json.matches, []);
    assert.equal(ruleOnlySearch.json.hitCount, 0);

    const defaultRepoSearch = await harness.callTool("search_lessons", {
      query: "docker buildkit cache permission",
    });
    assert.ok(defaultRepoSearch.json.matches.some((item) => item.id === recordMemory.json.lessonId));
    assert.equal(
      firstSearch.json.matches.find((item) => item.id === recordMemory.json.lessonId)
        .repoId,
      expectedRepoId,
    );

    const missingSolution = await harness.sendRequest("tools/call", {
      name: "record_lesson",
      arguments: { title: "Missing solution", problem: "Problem only" },
    });
    assert.equal(missingSolution.error.code, MCP_ERROR_CODES.INVALID_PARAMS);
    const extraArgument = await harness.sendRequest("tools/call", {
      name: "search_lessons",
      arguments: { query: "docker", unknown: true },
    });
    assert.equal(extraArgument.error.code, MCP_ERROR_CODES.INVALID_PARAMS);
  });
});

describe("mcp: get_rules_budget", () => {
  test("returns full budget breakdown, include refs, and downgrade suggestions", async (t) => {
    const env = setupMcpEnv("budget-tool");
    const agentsContent = "# Agents\n";
    const ruleContent = "# Rule A\n\n@[Guideline](docs/guide.md)\n";
    const globalAgentsContent = "# Global Agents\n";
    const globalRuleContent = "# Global Rule\n";
    writeText(join(env.repo, "AGENTS.md"), agentsContent);
    writeText(join(env.repo, ".agents", "rules", "a.md"), ruleContent);
    writeText(join(env.home, ".gemini", "config", "AGENTS.md"), globalAgentsContent);
    writeText(join(env.home, ".gemini", "config", "rules", "glob.md"), globalRuleContent);

    const harness = createMcpHarness(t, {
      dataDir: env.dataDir,
      home: env.home,
      defaultRepoPath: env.repo,
    });

    const withGlobal = await harness.callTool("get_rules_budget", {
      repoPath: env.repo,
    });
    assert.equal(withGlobal.result.isError, undefined);
    const report = withGlobal.json;
    assert.equal(report.repoRoot, normalizeRepoPath(env.repo));
    assert.equal(report.includeGlobal, true);
    assert.equal(report.files.length, 4);
    assert.equal(report.perFileLimitBytes, RULE_FILE_MAX_BYTES);
    assert.equal(report.aggregateTokenBudget, RULES_AGGREGATE_TOKEN_BUDGET);
    assert.equal(typeof report.usageRatio, "number");
    assert.equal(report.recommendation, "ok");
    const ruleEntry = report.files.find(
      (entry) => entry.relativePath === ".agents/rules/a.md",
    );
    assert.ok(ruleEntry);
    assert.equal(ruleEntry.scope, "workspace");
    assert.equal(ruleEntry.path, join(env.repo, ".agents", "rules", "a.md"));
    assert.equal(ruleEntry.bytes, Buffer.byteLength(ruleContent, "utf8"));
    assert.equal(ruleEntry.estimatedTokens, estimateTokens(ruleContent));
    assert.equal(ruleEntry.overFileLimit, false);
    assert.equal(ruleEntry.nearFileLimit, false);
    assert.deepEqual(ruleEntry.includeRefs, ["docs/guide.md"]);
    const globalEntry = report.files.find(
      (entry) => entry.relativePath === "~/.gemini/config/rules/glob.md",
    );
    assert.ok(globalEntry);
    assert.equal(globalEntry.scope, "global");
    assert.equal(
      report.totalBytes,
      report.files.reduce((sum, entry) => sum + entry.bytes, 0),
    );
    assert.equal(
      report.totalEstimatedTokens,
      report.files.reduce((sum, entry) => sum + entry.estimatedTokens, 0),
    );
    assert.ok(Array.isArray(report.suggestions));
    assert.ok(report.suggestions.length >= 1);
    assert.deepEqual(report.downgradeSuggestions, report.suggestions);

    const withoutGlobal = await harness.callTool("get_rules_budget", {
      repoPath: env.repo,
      includeGlobal: false,
    });
    assert.equal(withoutGlobal.json.includeGlobal, false);
    assert.equal(withoutGlobal.json.files.length, 2);
    assert.ok(withoutGlobal.json.files.every((entry) => entry.scope === "workspace"));

    const overRepo = nextDir("budget-tool-over");
    writeText(join(overRepo, ".agents", "rules", "huge.md"), "a".repeat(24_001));
    const overBudget = await harness.callTool("get_rules_budget", {
      repoPath: overRepo,
      includeGlobal: false,
    });
    assert.equal(overBudget.result.isError, undefined);
    assert.equal(overBudget.json.files.length, 1);
    assert.equal(overBudget.json.files[0].overFileLimit, true);
    assert.equal(overBudget.json.warn, true);
    assert.equal(overBudget.json.overBudget, true);
    assert.equal(overBudget.json.recommendation, "over_budget_demote");
    assert.ok(
      overBudget.json.suggestions.some((suggestion) =>
        /over budget|oversized|Skill|memory/i.test(suggestion),
      ),
    );

    const missingRepo = await harness.callTool("get_rules_budget", {
      repoPath: join(tempRoot, "does-not-exist-repo"),
    });
    assert.equal(missingRepo.result.isError, true);
    assert.match(missingRepo.json.error, /does not exist/i);

    const missingArg = await harness.sendRequest("tools/call", {
      name: "get_rules_budget",
      arguments: {},
    });
    assert.equal(missingArg.error.code, MCP_ERROR_CODES.INVALID_PARAMS);
  });
});
