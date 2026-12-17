import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { handleHookPayload } from "../dist/hooks/entry.js";

const tempRoot = mkdtempSync(join(tmpdir(), "agy-auto-skill-hook-test-"));
after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

let sequence = 0;

function nextDir(prefix) {
  sequence += 1;
  const dir = join(tempRoot, `${prefix}-${sequence}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function spoolFile(dataDir) {
  return join(dataDir, "spool", "events.jsonl");
}

function readSpoolEvents(dataDir) {
  const file = spoolFile(dataDir);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function basePayload(overrides = {}) {
  return {
    conversationId: "conv-hook-1",
    workspacePaths: [join(tempRoot, "hook-repo")],
    transcriptPath: join(tempRoot, "transcript.jsonl"),
    cwd: join(tempRoot, "hook-repo"),
    lastUserInput: "run the tests",
    hookEventName: "PostToolUse",
    toolCall: {
      name: "run_command",
      id: "call-1",
      arguments: { CommandLine: "npm test" },
    },
    stepIdx: 3,
    ...overrides,
  };
}

let cliSequence = 0;

function runCli(entryPath, args, input, env, workDir) {
  cliSequence += 1;
  const inputPath = join(workDir, `cli-stdin-${cliSequence}.txt`);
  const outputPath = join(workDir, `cli-stdout-${cliSequence}.txt`);
  const errorPath = join(workDir, `cli-stderr-${cliSequence}.txt`);
  writeFileSync(inputPath, input, "utf8");
  const inputFd = openSync(inputPath, "r");
  const outputFd = openSync(outputPath, "w");
  const errorFd = openSync(errorPath, "w");
  try {
    // File-backed stdio avoids pipe creation restrictions in sandboxed test runners.
    const result = spawnSync(process.execPath, [entryPath, ...args], {
      stdio: [inputFd, outputFd, errorFd],
      env,
    });
    return {
      status: result.status,
      signal: result.signal,
      error: result.error,
      stdout: readFileSync(outputPath, "utf8"),
      stderr: readFileSync(errorPath, "utf8"),
    };
  } finally {
    closeSync(inputFd);
    closeSync(outputFd);
    closeSync(errorFd);
  }
}

describe("hooks/entry", () => {
  test("PostToolUse spools failing commands with camelCase mapping and truncation", () => {
    const dataDir = nextDir("post-error");
    const repoPath = join(tempRoot, "hook-repo");
    mkdirSync(repoPath, { recursive: true });
    const longCommand = `npm run build ${"x".repeat(520)}`;
    const longError = `TypeError: boom ${"e".repeat(900)}`;
    const longInput = `fix the build ${"u".repeat(1500)}`;
    const payload = basePayload({
      workspacePaths: [repoPath, "  ", 42],
      toolCall: {
        name: "run_command",
        id: "call-42",
        arguments: { CommandLine: longCommand },
      },
      lastUserInput: longInput,
      stepIdx: 7,
      error: longError,
    });

    const result = handleHookPayload(JSON.stringify(payload), undefined, {
      env: { PLUGIN_DATA: dataDir },
    });
    assert.deepEqual(result, { output: "{}", spooled: true });

    const events = readSpoolEvents(dataDir);
    assert.equal(events.length, 1);
    const event = events[0];
    assert.equal(event.eventType, "PostToolUse");
    assert.equal(event.conversationId, "conv-hook-1");
    assert.deepEqual(event.workspacePaths, [repoPath]);
    assert.equal(event.cwd, repoPath);
    assert.equal(event.transcriptPath, join(tempRoot, "transcript.jsonl"));
    assert.equal(event.toolName, "run_command");
    assert.equal(event.toolCallId, "call-42");
    assert.equal(event.stepIdx, 7);
    assert.ok(typeof event.ts === "string" && !Number.isNaN(Date.parse(event.ts)));
    assert.ok(event.commandSummary.startsWith("npm run build"));
    assert.ok(event.commandSummary.length <= 400);
    assert.ok(event.error.startsWith("TypeError: boom"));
    assert.ok(event.error.length <= 600);
    assert.ok(event.lastUserInput.startsWith("fix the build"));
    assert.ok(event.lastUserInput.length <= 1200);
  });

  test("PostToolUse spools edit/write/command/mcp tools even on success", () => {
    const dataDir = nextDir("post-worthwhile");
    const worthyTools = [
      ["run_command", { CommandLine: "npm run lint" }],
      ["edit_file", { TargetFile: "src/a.ts" }],
      ["write_file", { file_path: "src/b.ts" }],
      ["replace_file_content", { TargetFile: "src/c.ts" }],
      ["multi_replace_file_content", { TargetFile: "src/d.ts" }],
      ["write_to_file", { Path: "src/e.ts" }],
      ["call_mcp_tool", { ToolName: "github.search", Arguments: { q: "x" } }],
      ["mcp_custom_edit", { path: "src/f.ts" }],
      ["default_api:run_command", { CommandLine: "echo hi" }],
    ];

    for (const [name, args] of worthyTools) {
      const payload = basePayload({
        toolCall: { name, id: `id-${name}`, arguments: args },
        error: "",
      });
      const result = handleHookPayload(JSON.stringify(payload), "PostToolUse", {
        env: { PLUGIN_DATA: dataDir },
      });
      assert.deepEqual(result, { output: "{}", spooled: true }, `expected ${name} to spool`);
    }

    const events = readSpoolEvents(dataDir);
    assert.equal(events.length, worthyTools.length);
    assert.deepEqual(
      events.map((event) => event.toolName),
      worthyTools.map(([name]) => name),
    );
    for (const event of events) {
      assert.equal(event.eventType, "PostToolUse");
      assert.equal("error" in event, false);
      assert.ok(event.commandSummary.length > 0);
      assert.ok(event.commandSummary.length <= 400);
    }
  });

  test("PostToolUse skips pure read-only successful calls but spools read failures", () => {
    const dataDir = nextDir("post-skip");
    const noisyTools = ["read_file", "view_file", "grep_search", "list_dir", "find_by_name"];
    for (const name of noisyTools) {
      const payload = basePayload({
        toolCall: { name, arguments: { Path: "src/index.ts" } },
        error: "",
      });
      const result = handleHookPayload(JSON.stringify(payload), "PostToolUse", {
        env: { PLUGIN_DATA: dataDir },
      });
      assert.deepEqual(result, { output: "{}", spooled: false }, `expected ${name} to be skipped`);
    }
    assert.equal(existsSync(spoolFile(dataDir)), false, "skipped reads must not create spool data");

    const failedRead = basePayload({
      toolCall: { name: "read_file", arguments: { Path: "src/missing.ts" } },
      error: "ENOENT: no such file or directory",
      stepIdx: 9,
    });
    const failedResult = handleHookPayload(JSON.stringify(failedRead), undefined, {
      env: { PLUGIN_DATA: dataDir },
    });
    assert.deepEqual(failedResult, { output: "{}", spooled: true });
    const events = readSpoolEvents(dataDir);
    assert.equal(events.length, 1);
    assert.equal(events[0].toolName, "read_file");
    assert.equal(events[0].stepIdx, 9);
    assert.ok(events[0].error.includes("ENOENT"));
  });

  test("Stop always spools one compact line and supports eventArg/home fallback", () => {
    const dataDir = nextDir("stop-data");
    const longInput = `capture this workflow ${"y".repeat(1500)}`;
    const stopPayload = {
      conversationId: "conv-stop",
      workspacePaths: [join(tempRoot, "stop-repo")],
      transcriptPath: join(tempRoot, "stop-transcript.jsonl"),
      cwd: join(tempRoot, "stop-repo"),
      lastUserInput: longInput,
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      toolCall: { name: "run_command", arguments: { CommandLine: "should be ignored" } },
      error: "should be ignored on stop",
    };
    const first = handleHookPayload(JSON.stringify(stopPayload), undefined, {
      env: { PLUGIN_DATA: dataDir },
    });
    assert.deepEqual(first, { output: "{}", spooled: true });

    const minimalStop = { conversationId: "conv-min", cwd: join(tempRoot, "min-repo") };
    const second = handleHookPayload(JSON.stringify(minimalStop), "Stop", {
      env: { PLUGIN_DATA: dataDir },
    });
    assert.deepEqual(second, { output: "{}", spooled: true });

    const events = readSpoolEvents(dataDir);
    assert.equal(events.length, 2);
    const event = events[0];
    assert.equal(event.eventType, "Stop");
    assert.equal(event.conversationId, "conv-stop");
    assert.equal(event.terminationReason, "NO_TOOL_CALL");
    assert.equal(event.fullyIdle, true);
    assert.ok(event.lastUserInput.length <= 1200);
    assert.equal("toolName" in event, false);
    assert.equal("commandSummary" in event, false);
    assert.equal("error" in event, false);
    assert.equal(events[1].eventType, "Stop");
    assert.equal(events[1].conversationId, "conv-min");

    const home = nextDir("hook-home");
    const fallback = handleHookPayload(JSON.stringify(minimalStop), "Stop", {
      env: {},
      home,
    });
    assert.deepEqual(fallback, { output: "{}", spooled: true });
    const fallbackSpool = join(
      home,
      ".gemini",
      "antigravity",
      "plugin_data",
      "agy-powertools-mods-auto-skill",
      "spool",
      "events.jsonl",
    );
    assert.equal(existsSync(fallbackSpool), true);
    assert.equal(readFileSync(fallbackSpool, "utf8").trim().split("\n").length, 1);
  });

  test("invalid JSON and unknown payloads fail open without spooling", () => {
    const dataDir = nextDir("fail-open");
    const opts = { env: { PLUGIN_DATA: dataDir } };
    for (const raw of [
      "",
      "{not valid json",
      "[]",
      "null",
      JSON.stringify({ conversationId: "conv-no-event" }),
    ]) {
      assert.deepEqual(handleHookPayload(raw, undefined, opts), {
        output: "{}",
        spooled: false,
      });
    }
    assert.equal(existsSync(spoolFile(dataDir)), false);
  });

  test("CLI entrypoint writes {} to stdout and exits 0 on valid and invalid input", () => {
    const entryPath = fileURLToPath(new URL("../dist/hooks/entry.js", import.meta.url));
    const dataDir = nextDir("cli-data");
    const cliWorkDir = nextDir("cli-work");
    const env = { ...process.env, PLUGIN_DATA: dataDir };

    const invalid = runCli(entryPath, ["PostToolUse"], "{broken input", env, cliWorkDir);
    assert.equal(invalid.error, undefined);
    assert.equal(invalid.status, 0);
    assert.equal(invalid.stdout.trim(), "{}");
    assert.equal(existsSync(spoolFile(dataDir)), false);

    const stopPayload = JSON.stringify({
      conversationId: "conv-cli",
      workspacePaths: [join(tempRoot, "cli-repo")],
      cwd: join(tempRoot, "cli-repo"),
      transcriptPath: join(tempRoot, "cli-transcript.jsonl"),
      hookEventName: "Stop",
    });
    const valid = runCli(entryPath, ["Stop"], stopPayload, env, cliWorkDir);
    assert.equal(valid.error, undefined);
    assert.equal(valid.status, 0);
    assert.equal(valid.stdout.trim(), "{}");
    const events = readSpoolEvents(dataDir);
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, "Stop");
    assert.equal(events[0].conversationId, "conv-cli");
  });

  test("handleHookPayload stays under 20ms per call and entry.js imports only Node built-ins", () => {
    const dataDir = nextDir("latency");
    const opts = { env: { PLUGIN_DATA: dataDir } };
    const payload = JSON.stringify(
      basePayload({
        toolCall: { name: "run_command", arguments: { CommandLine: "npm test" } },
        error: "npm ERR! Test failed",
      }),
    );
    // Warm up module JIT and filesystem paths before timing.
    handleHookPayload(payload, "PostToolUse", opts);
    handleHookPayload(payload, "PostToolUse", opts);

    const iterations = 25;
    const start = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const result = handleHookPayload(payload, "PostToolUse", opts);
      assert.equal(result.spooled, true);
      assert.equal(result.output, "{}");
    }
    const averageMs = (performance.now() - start) / iterations;
    assert.ok(averageMs < 20, `expected average hook latency < 20ms, got ${averageMs.toFixed(2)}ms`);
    assert.equal(readSpoolEvents(dataDir).length, 2 + iterations);

    const entrySource = readFileSync(
      fileURLToPath(new URL("../dist/hooks/entry.js", import.meta.url)),
      "utf8",
    );
    assert.equal(/node:sqlite/.test(entrySource), false);
    assert.equal(/from\s+["'][^"']*\/storage\//.test(entrySource), false);
    assert.equal(/from\s+["'][^"']*\/sniffer\//.test(entrySource), false);
    assert.equal(/from\s+["']node:crypto["']/.test(entrySource), false);
    assert.match(entrySource, /from\s+["']node:fs["']/);
  });
});
