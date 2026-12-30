import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";

import { handleHookPayload } from "../dist/hooks/entry.js";
import { AutoSkillRepository, openAutoSkillDb } from "../dist/index.js";
import {
  classifyAndDraft,
  refineCandidateTitle,
  renderRuleMarkdown,
  renderSkillMarkdown,
} from "../dist/sniffer/classifier.js";
import { sniffSignals } from "../dist/sniffer/heuristics.js";
import { drainSpool, getSpoolStatus } from "../dist/sniffer/processor.js";
import { readTranscriptIncremental } from "../dist/sniffer/transcript-reader.js";

const tempRoot = mkdtempSync(join(tmpdir(), "agy-auto-skill-sniffer-test-"));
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

function step(stepIndex, type, extra = {}) {
  return {
    stepIndex,
    source: type === "USER_INPUT" ? "USER_INPUT" : "MODEL",
    type,
    status: "DONE",
    createdAt: `2026-01-01T00:00:${String(stepIndex % 60).padStart(2, "0")}.000Z`,
    content: "",
    toolCalls: [],
    ...extra,
  };
}

function jsonlText(items) {
  return `${items.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join("\n")}\n`;
}

function writeTranscript(path, items) {
  const content = jsonlText(items);
  writeFileSync(path, content, "utf8");
  return content;
}

function appendTranscript(path, items) {
  appendFileSync(path, jsonlText(items), "utf8");
}

function openTestRepo(t, dataDir) {
  const handle = openAutoSkillDb(join(dataDir, "auto-skill.db"));
  t.after(() => handle.close());
  return new AutoSkillRepository(handle.db);
}

function makeHookLine(dataDir) {
  return { env: { PLUGIN_DATA: dataDir } };
}

describe("sniffer/heuristics", () => {
  test("detects error-fix loops from a realistic transcript and redacts secrets everywhere", () => {
    const secretKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
    const secretPassword = "hunter2super";
    const secretBearer = "tok_live_secret_1234567890";
    const errorContent = [
      "npm ERR! code ERESOLVE",
      `npm ERR! failed fetching https://admin:${secretPassword}@registry.example.com/pkg with password=${secretPassword} token=${secretKey}`,
      `Authorization: Bearer ${secretBearer}`,
    ].join("\n");
    const steps = [
      step(0, "USER_INPUT", { content: "<USER_REQUEST>修复测试失败</USER_REQUEST>" }),
      step(1, "TOOL_CALL", {
        status: "ERROR",
        exitCode: 1,
        content: errorContent,
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
      step(2, "TOOL_CALL", {
        toolCalls: [
          {
            name: "edit_file",
            args: { TargetFile: "src/config.ts", TargetContent: "export const retries = 1;" },
          },
        ],
      }),
      step(3, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "Tests: 3 passed",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
      step(4, "NO_TOOL_CALL", { content: "Fixed the dependency tree." }),
    ];

    const dir = nextDir("ef-loop");
    const transcriptPath = join(dir, "transcript.jsonl");
    writeTranscript(transcriptPath, steps);

    const read = readTranscriptIncremental(transcriptPath);
    assert.equal(read.steps.length, 5);
    assert.equal(read.lastStepIndex, 4);
    assert.equal(read.fileReset, false);
    assert.equal(read.steps[1].exitCode, 1);
    assert.equal(read.steps[1].toolCalls[0].name, "run_command");

    const signals = sniffSignals({ steps: read.steps });
    const loop = signals.find((signal) => signal.signalType === "error_fix_loop");
    assert.ok(loop, "expected an error_fix_loop signal");
    assert.ok(loop.confidence >= 0.65);
    assert.equal(loop.steps.length, 3);
    assert.ok(loop.errorSignature.length > 0);
    assert.ok(loop.errorSignature.length <= 240);
    assert.ok(loop.errorSignature.includes("[REDACTED]"));
    assert.ok(loop.title.length > 0);
    assert.ok(loop.problemSummary.includes("npm ERR!"));
    assert.ok(loop.resolutionSummary.includes("edit_file"));
    assert.equal(loop.evidence.signal, "error_fix_loop");
    assert.equal(loop.evidence.errorStepIndex, 1);
    assert.equal(loop.evidence.fixStepIndex, 2);
    assert.equal(loop.evidence.passStepIndex, 3);
    assert.equal(loop.evidence.errorSignature, loop.errorSignature);

    const serialized = JSON.stringify(loop);
    for (const secret of [secretKey, secretPassword, secretBearer]) {
      assert.equal(serialized.includes(secret), false, `secret leaked into signal: ${secret}`);
    }

    const candidate = classifyAndDraft(loop, {
      repoId: "repo-ef",
      conversationId: "conv-ef",
    });
    assert.equal(candidate.recommendedTier, "memory");
    assert.match(candidate.fingerprint, /^[0-9a-f]{20}$/);
    assert.equal(candidate.draftMarkdown, renderRuleMarkdown(loop));
    assert.ok(candidate.draftMarkdown.includes("## Error signature"));
    assert.ok(candidate.draftMarkdown.includes("[REDACTED]"));
    const candidateJson = JSON.stringify(candidate);
    for (const secret of [secretKey, secretPassword, secretBearer]) {
      assert.equal(candidateJson.includes(secret), false, `secret leaked into candidate: ${secret}`);
    }
  });

  test("filters grep noise, identical command retries, and lone ENOENT reads", () => {
    const grepRetry = [
      step(1, "TOOL_CALL", {
        status: "ERROR",
        exitCode: 1,
        content: "",
        toolCalls: [{ name: "run_command", args: { CommandLine: "grep -rn missing src" } }],
      }),
      step(2, "TOOL_CALL", {
        toolCalls: [{ name: "edit_file", args: { TargetFile: "src/a.ts" } }],
      }),
      step(3, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "ok",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
    ];
    assert.equal(
      sniffSignals({ steps: grepRetry }).filter((s) => s.signalType === "error_fix_loop").length,
      0,
    );

    const grepRealError = [
      step(1, "TOOL_CALL", {
        status: "ERROR",
        exitCode: 1,
        content: "grep: src: Permission denied",
        toolCalls: [{ name: "run_command", args: { CommandLine: "grep -rn missing src" } }],
      }),
      step(2, "TOOL_CALL", {
        toolCalls: [{ name: "edit_file", args: { TargetFile: "src/a.ts" } }],
      }),
      step(3, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "ok",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
    ];
    assert.equal(
      sniffSignals({ steps: grepRealError }).filter((s) => s.signalType === "error_fix_loop")
        .length,
      1,
    );

    const identicalRetry = [
      step(1, "TOOL_CALL", {
        status: "ERROR",
        exitCode: 1,
        content: "npm ERR! Test failed",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
      step(2, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "ok",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm   test" } }],
      }),
    ];
    assert.equal(
      sniffSignals({ steps: identicalRetry }).filter((s) => s.signalType === "error_fix_loop")
        .length,
      0,
    );

    const loneEnoent = [
      step(1, "TOOL_CALL", {
        status: "ERROR",
        content: "ENOENT: no such file or directory, open 'src/missing.ts'",
        toolCalls: [{ name: "read_file", args: { TargetFile: "src/missing.ts" } }],
      }),
      step(2, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "ok",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
      step(3, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "ok",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm run build" } }],
      }),
    ];
    assert.equal(
      sniffSignals({ steps: loneEnoent }).filter((s) => s.signalType === "error_fix_loop").length,
      0,
    );

    const fixedEnoent = [
      loneEnoent[0],
      step(2, "TOOL_CALL", {
        toolCalls: [{ name: "write_file", args: { TargetFile: "src/missing.ts" } }],
      }),
      step(3, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "ok",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
    ];
    assert.equal(
      sniffSignals({ steps: fixedEnoent }).filter((s) => s.signalType === "error_fix_loop")
        .length,
      1,
    );
  });

  test("detects bilingual user corrections, filters questions/chatter, and redacts secrets", () => {
    const zhInput =
      "<USER_REQUEST>不要用 npm 了，以后一律改用 pnpm 安装依赖</USER_REQUEST>\n" +
      '<ADDITIONAL_METADATA>{"source":"ide"}</ADDITIONAL_METADATA>';
    const zhSteps = [step(0, "USER_INPUT", { content: zhInput })];
    const zhSignals = sniffSignals({ steps: zhSteps });
    const zhCorrection = zhSignals.find((s) => s.signalType === "user_correction");
    assert.ok(zhCorrection);
    assert.ok(zhCorrection.confidence >= 0.65);
    assert.equal(zhCorrection.steps.length, 1);
    assert.equal(zhCorrection.errorSignature, "");
    assert.equal(zhCorrection.evidence.fromLastUserInput, false);
    assert.ok(zhCorrection.evidence.cues.includes("不要"));
    assert.ok(zhCorrection.evidence.cues.includes("以后一律"));
    assert.ok(zhCorrection.evidence.cues.includes("改用"));
    assert.equal(JSON.stringify(zhCorrection).includes("ADDITIONAL_METADATA"), false);

    const zhCandidate = classifyAndDraft(zhCorrection, {
      repoId: "repo-zh",
      conversationId: "conv-zh",
    });
    assert.equal(zhCandidate.recommendedTier, "rule");
    assert.match(zhCandidate.fingerprint, /^[0-9a-f]{20}$/);
    assert.equal(
      zhCandidate.fingerprint,
      classifyAndDraft(zhCorrection, { repoId: "repo-zh", conversationId: "conv-zh" }).fingerprint,
    );
    assert.equal(zhCandidate.draftMarkdown, renderRuleMarkdown(zhCorrection));
    assert.ok(zhCandidate.draftMarkdown.includes("## When"));
    assert.ok(zhCandidate.draftMarkdown.includes("## Rule"));

    const wrapOnly = sniffSignals({
      steps: [],
      lastUserInput: `<USER_REQUEST>${zhInput.split("</USER_REQUEST>")[0]}</USER_REQUEST>`,
    });
    const wrapCorrection = wrapOnly.find((s) => s.signalType === "user_correction");
    assert.ok(wrapCorrection);
    assert.equal(wrapCorrection.evidence.fromLastUserInput, true);

    const enCorrection = sniffSignals({
      steps: [],
      lastUserInput:
        "Don't use moment.js in this repo, instead use date-fns for all date formatting.",
    }).find((s) => s.signalType === "user_correction");
    assert.ok(enCorrection);
    assert.ok(enCorrection.evidence.cues.includes("don't use"));
    assert.ok(enCorrection.evidence.cues.includes("instead use"));
    assert.ok(enCorrection.evidence.replacement.includes("date-fns"));
    assert.equal(
      classifyAndDraft(enCorrection, { repoId: "repo-en", conversationId: "conv-en" })
        .recommendedTier,
      "rule",
    );

    const wrongCorrection = sniffSignals({
      steps: [],
      lastUserInput: "Wrong, use `pnpm` instead of npm for installs.",
    }).find((s) => s.signalType === "user_correction");
    assert.ok(wrongCorrection);
    assert.ok(wrongCorrection.evidence.cues.includes("wrong,"));

    const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
    const secretCorrection = sniffSignals({
      steps: [],
      lastUserInput: `不要用 npm 了，改用 pnpm，token=${secret}`,
    }).find((s) => s.signalType === "user_correction");
    assert.ok(secretCorrection);
    const serialized = JSON.stringify(secretCorrection);
    assert.equal(serialized.includes(secret), false);
    assert.ok(serialized.includes("[REDACTED]"));

    for (const negative of [
      "为什么不要用旧的构建脚本？",
      "Should we stop using axios in this project?",
      "不要这样",
      "don't use that",
      "不要在代码里硬编码密码",
    ]) {
      const signals = sniffSignals({
        steps: [step(0, "USER_INPUT", { content: negative })],
      });
      assert.equal(
        signals.filter((s) => s.signalType === "user_correction").length,
        0,
        `expected no user_correction for: ${negative}`,
      );
    }
  });

  test("detects conservative multi-step workflows on NO_TOOL_CALL", () => {
    const workflowSteps = [
      step(0, "USER_INPUT", { content: "refactor config and run checks" }),
      step(1, "TOOL_CALL", {
        toolCalls: [{ name: "edit_file", args: { TargetFile: "src/a.ts" } }],
      }),
      step(2, "TOOL_CALL", {
        toolCalls: [{ name: "edit_file", args: { TargetFile: "src/b.ts" } }],
      }),
      step(3, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "build ok",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm run build" } }],
      }),
      step(4, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "tests ok",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
      step(5, "NO_TOOL_CALL", { content: "All done." }),
    ];

    const workflow = sniffSignals({ steps: workflowSteps }).find(
      (s) => s.signalType === "multi_step_workflow",
    );
    assert.ok(workflow);
    assert.ok(workflow.confidence >= 0.65);
    assert.equal(workflow.steps.length, 4);
    assert.equal(workflow.evidence.trigger, "verified_workflow");
    assert.equal(workflow.evidence.endsWithPassingVerify, true);
    assert.equal(workflow.errorSignature, "");

    const withoutNoToolCall = sniffSignals({ steps: workflowSteps.slice(0, 5) });
    assert.equal(
      withoutNoToolCall.filter((s) => s.signalType === "multi_step_workflow").length,
      0,
    );

    const failingWorkflow = workflowSteps.map((item, index) =>
      index === 4
        ? step(4, "TOOL_CALL", {
            status: "ERROR",
            exitCode: 1,
            content: "npm ERR! failed",
            toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
          })
        : item,
    );
    assert.equal(
      sniffSignals({ steps: failingWorkflow }).filter(
        (s) => s.signalType === "multi_step_workflow",
      ).length,
      0,
    );

    const workflowCandidate = classifyAndDraft(workflow, {
      repoId: "repo-wf",
      conversationId: "conv-wf",
    });
    assert.equal(workflowCandidate.recommendedTier, "skill");
    assert.equal(workflowCandidate.draftMarkdown, renderSkillMarkdown(workflow));
    assert.ok(workflowCandidate.draftMarkdown.startsWith("---\n"));
    assert.ok(workflowCandidate.draftMarkdown.includes("## Workflow"));
    assert.ok(workflowCandidate.draftMarkdown.includes("1. Edit src/a.ts"));

    const explicitSteps = [
      step(0, "USER_INPUT", { content: "<USER_REQUEST>把这个排查流程记录成 skill</USER_REQUEST>" }),
      step(1, "TOOL_CALL", {
        toolCalls: [{ name: "edit_file", args: { TargetFile: "src/a.ts" } }],
      }),
      step(2, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "ok",
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
      step(3, "NO_TOOL_CALL", { content: "Captured." }),
    ];
    const explicit = sniffSignals({ steps: explicitSteps }).find(
      (s) => s.signalType === "multi_step_workflow",
    );
    assert.ok(explicit);
    assert.equal(explicit.evidence.trigger, "explicit_request");
    assert.equal(explicit.evidence.requestedCapture, true);
    assert.equal(explicit.steps.length, 2);
    assert.equal(
      classifyAndDraft(explicit, { repoId: "repo-wf", conversationId: "conv-wf" })
        .recommendedTier,
      "skill",
    );

    const declinedSteps = [
      step(0, "USER_INPUT", { content: "不要把这个流程记录成 skill" }),
      ...explicitSteps.slice(1),
    ];
    assert.equal(
      sniffSignals({ steps: declinedSteps }).filter(
        (s) => s.signalType === "multi_step_workflow",
      ).length,
      0,
    );
  });

  test("sorts descending by confidence and caps candidates at MAX_CANDIDATES_PER_SESSION", () => {
    const signals = sniffSignals({
      steps: [],
      lastUserInput:
        "Don't use npm, instead use pnpm. 不要把 token 放进 git 仓库，改用 env 文件，不要用硬编码密码，改用 secret manager，禁止使用 any 类型，改用 unknown，必须使用 cargo test，改用 npm test，wrong, use `vitest` instead of jest。",
    });
    assert.ok(signals.length <= 3);
    for (let i = 1; i < signals.length; i += 1) {
      assert.ok(signals[i - 1].confidence >= signals[i].confidence);
    }
  });
});

describe("sniffer/transcript-reader", () => {
  test("reads related transcript fields incrementally with byte offsets and partial/malformed lines", () => {
    const dir = nextDir("incremental");
    const file = join(dir, "transcript.jsonl");
    const line1 = {
      step_index: 5,
      source: "MODEL",
      type: "TOOL_RESULT",
      status: "ERROR",
      created_at: "2026-01-01T00:00:00Z",
      content: "错误输出",
      exit_code: 2,
      tool_calls: [{ tool_name: "run_command", arguments: { CommandLine: "npm test" } }],
    };
    const line2 = {
      stepIndex: 6,
      source: "MODEL",
      type: "TOOL_CALL",
      status: "DONE",
      createdAt: "2026-01-01T00:00:01Z",
      content: "",
      toolCalls: [{ name: "edit_file", args: { TargetFile: "src/a.ts" } }],
    };
    writeFileSync(file, jsonlText([line1, "not-json", "[1,2,3]", line2]), "utf8");

    const first = readTranscriptIncremental(file);
    assert.equal(first.fileReset, false);
    assert.equal(first.steps.length, 2);
    assert.equal(first.lastStepIndex, 6);
    assert.equal(first.nextByteOffset, statSync(file).size);
    const parsed1 = first.steps[0];
    assert.equal(parsed1.stepIndex, 5);
    assert.equal(parsed1.type, "TOOL_RESULT");
    assert.equal(parsed1.status, "ERROR");
    assert.equal(parsed1.createdAt, "2026-01-01T00:00:00Z");
    assert.equal(parsed1.content, "错误输出");
    assert.equal(parsed1.exitCode, 2);
    assert.deepEqual(parsed1.toolCalls, [
      { name: "run_command", args: { CommandLine: "npm test" } },
    ]);
    assert.equal(parsed1.truncated, false);
    const parsed2 = first.steps[1];
    assert.equal(parsed2.stepIndex, 6);
    assert.equal(parsed2.exitCode, undefined);
    assert.deepEqual(parsed2.toolCalls, [{ name: "edit_file", args: { TargetFile: "src/a.ts" } }]);

    const line3 = {
      stepIndex: 7,
      source: "MODEL",
      type: "TOOL_CALL",
      status: "DONE",
      createdAt: "2026-01-01T00:00:02Z",
      content: "中文内容",
      exitCode: 0,
      toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
    };
    appendTranscript(file, [line3]);
    const second = readTranscriptIncremental(file, first.nextByteOffset);
    assert.equal(second.steps.length, 1);
    assert.equal(second.steps[0].stepIndex, 7);
    assert.equal(second.steps[0].content, "中文内容");
    assert.equal(second.lastStepIndex, 7);
    assert.equal(second.nextByteOffset, statSync(file).size);
    assert.equal(second.fileReset, false);

    const line4 = {
      stepIndex: 8,
      source: "MODEL",
      type: "NO_TOOL_CALL",
      status: "DONE",
      createdAt: "2026-01-01T00:00:03Z",
      content: "final answer",
      toolCalls: [],
      truncated: true,
    };
    const line4Text = JSON.stringify(line4);
    const cut = Math.floor(line4Text.length / 2);
    appendFileSync(file, line4Text.slice(0, cut), "utf8");
    const partial = readTranscriptIncremental(file, second.nextByteOffset);
    assert.equal(partial.steps.length, 0);
    assert.equal(partial.nextByteOffset, second.nextByteOffset);
    assert.equal(partial.lastStepIndex, -1);
    assert.equal(partial.fileReset, false);

    appendFileSync(file, `${line4Text.slice(cut)}\n`, "utf8");
    const completed = readTranscriptIncremental(file, partial.nextByteOffset);
    assert.equal(completed.steps.length, 1);
    assert.equal(completed.steps[0].stepIndex, 8);
    assert.equal(completed.steps[0].truncated, true);
    assert.equal(completed.nextByteOffset, statSync(file).size);

    writeFileSync(
      file,
      jsonlText([{ stepIndex: 0, source: "USER_INPUT", type: "USER_INPUT", content: "fresh" }]),
      "utf8",
    );
    const reset = readTranscriptIncremental(file, completed.nextByteOffset);
    assert.equal(reset.fileReset, true);
    assert.equal(reset.steps.length, 1);
    assert.equal(reset.steps[0].stepIndex, 0);
    assert.equal(reset.steps[0].content, "fresh");
    assert.equal(reset.nextByteOffset, statSync(file).size);
  });

  test("bounds reads with maxBytes without consuming partial lines and handles missing files", () => {
    const dir = nextDir("bounded");
    const file = join(dir, "bound.jsonl");
    const b1 = `${JSON.stringify({ stepIndex: 0, source: "MODEL", type: "TOOL_CALL", content: "one" })}\n`;
    const b2 = `${JSON.stringify({ stepIndex: 1, source: "MODEL", type: "TOOL_CALL", content: "two" })}\n`;
    const b3 = `${JSON.stringify({ stepIndex: 2, source: "MODEL", type: "TOOL_CALL", content: "three" })}\n`;
    writeFileSync(file, b1 + b2 + b3, "utf8");

    const chunk1 = readTranscriptIncremental(file, 0, {
      maxBytes: Buffer.byteLength(b1) + 5,
    });
    assert.equal(chunk1.steps.length, 1);
    assert.equal(chunk1.steps[0].stepIndex, 0);
    assert.equal(chunk1.nextByteOffset, Buffer.byteLength(b1));
    assert.equal(chunk1.lastStepIndex, 0);

    const chunk2 = readTranscriptIncremental(file, chunk1.nextByteOffset, {
      maxBytes: Buffer.byteLength(b2) + 5,
    });
    assert.equal(chunk2.steps.length, 1);
    assert.equal(chunk2.steps[0].stepIndex, 1);
    assert.equal(chunk2.nextByteOffset, Buffer.byteLength(b1 + b2));

    const chunk3 = readTranscriptIncremental(file, chunk2.nextByteOffset, {
      maxBytes: Buffer.byteLength(b3) + 5,
    });
    assert.equal(chunk3.steps.length, 1);
    assert.equal(chunk3.steps[0].stepIndex, 2);
    assert.equal(chunk3.nextByteOffset, statSync(file).size);

    const tiny = readTranscriptIncremental(file, 0, { maxBytes: 8 });
    assert.deepEqual(tiny.steps, []);
    assert.equal(tiny.nextByteOffset, 0);

    const missingPath = join(dir, "missing.jsonl");
    assert.deepEqual(readTranscriptIncremental(missingPath), {
      steps: [],
      nextByteOffset: 0,
      lastStepIndex: -1,
      fileReset: false,
    });
    const missingReset = readTranscriptIncremental(missingPath, 64);
    assert.equal(missingReset.fileReset, true);
    assert.equal(missingReset.nextByteOffset, 0);
    assert.deepEqual(missingReset.steps, []);
  });
});

describe("sniffer/classifier", () => {
  test("recommends rule, skill, and memory tiers with deterministic fingerprints and markdown", () => {
    const base = {
      confidence: 0.82,
      title: "Use pnpm instead of npm",
      problemSummary: "不要用 npm，改用 pnpm 安装依赖",
      errorSignature: "",
      resolutionSummary: "Use pnpm for dependency installation.",
      steps: ["Apply directive"],
      evidence: { signal: "user_correction" },
    };
    const userSignal = { ...base, signalType: "user_correction" };
    const rule = classifyAndDraft(userSignal, { repoId: "r1", conversationId: "c1" });
    assert.equal(rule.recommendedTier, "rule");
    assert.match(rule.fingerprint, /^[0-9a-f]{20}$/);
    assert.equal(rule.fingerprint, classifyAndDraft(userSignal, { repoId: "r1", conversationId: "c1" }).fingerprint);
    assert.equal(rule.draftMarkdown, renderRuleMarkdown(userSignal));
    assert.ok(rule.draftMarkdown.includes("## When"));
    assert.ok(rule.draftMarkdown.includes("## Rule"));
    assert.ok(rule.draftMarkdown.endsWith("\n"));

    const errorSignal = {
      confidence: 0.9,
      title: "Fix: TypeError: Cannot read properties of undefined",
      problemSummary: "npm test failed: TypeError: Cannot read properties of undefined (reading 'id')",
      errorSignature: "TypeError: Cannot read properties of undefined (reading 'id')",
      resolutionSummary: "Guard the optional value and re-run npm test.",
      steps: ["Failure: npm test", "Fix: edited src/a.ts", "Verify: npm test passed"],
      evidence: { signal: "error_fix_loop" },
      signalType: "error_fix_loop",
    };
    const memory = classifyAndDraft(errorSignal, { repoId: "r1", conversationId: "c1" });
    assert.equal(memory.recommendedTier, "memory");
    assert.equal(memory.draftMarkdown, renderRuleMarkdown(errorSignal));
    assert.ok(memory.draftMarkdown.includes("## Error signature"));
    assert.equal(memory.errorSignature, errorSignal.errorSignature);

    const workflowSignal = {
      confidence: 0.86,
      title: "Workflow: npm test",
      problemSummary: "Reusable 4-step workflow ending in a passing verification command.",
      errorSignature: "",
      resolutionSummary: "Follow the 4 ordered steps; verified by npm test.",
      steps: ["Edit src/a.ts", "Edit src/b.ts", "Run: npm run build", "Verify: npm test"],
      evidence: { signal: "multi_step_workflow" },
      signalType: "multi_step_workflow",
    };
    const skill = classifyAndDraft(workflowSignal, { repoId: "r1", conversationId: "c1" });
    assert.equal(skill.recommendedTier, "skill");
    assert.equal(skill.draftMarkdown, renderSkillMarkdown(workflowSignal));
    assert.ok(skill.draftMarkdown.startsWith("---\nname: "));
    assert.ok(skill.draftMarkdown.includes("## Workflow"));
    assert.notEqual(skill.fingerprint, rule.fingerprint);
    assert.notEqual(skill.fingerprint, memory.fingerprint);

    const genericStepsSignal = {
      ...workflowSignal,
      signalType: "error_fix_loop",
      title: "Three step procedure",
      problemSummary: "Apply three ordered edits.",
      resolutionSummary: "Run the checks.",
      steps: ["Edit one", "Edit two", "Run tests"],
      evidence: {},
    };
    assert.equal(
      classifyAndDraft(genericStepsSignal, { repoId: "r1", conversationId: "c1" })
        .recommendedTier,
      "skill",
    );

    const recurringSignal = {
      ...errorSignal,
      problemSummary: "Tests fail with TypeError: Cannot read properties of undefined",
      resolutionSummary: "Use optional chaining.",
      steps: ["Fix the optional value"],
    };
    assert.equal(
      classifyAndDraft(recurringSignal, { repoId: "r1", conversationId: "c1" }).recommendedTier,
      "memory",
    );
    assert.equal(
      classifyAndDraft(recurringSignal, {
        repoId: "r1",
        conversationId: "c1",
        existingOccurrenceCount: 2,
      }).recommendedTier,
      "rule",
    );

    const longStackSignal = {
      ...recurringSignal,
      problemSummary:
        "Error: boom\n    at handler (src/server.ts:10:5)\n" + "x".repeat(620),
    };
    assert.equal(
      classifyAndDraft(longStackSignal, {
        repoId: "r1",
        conversationId: "c1",
        existingOccurrenceCount: 2,
      }).recommendedTier,
      "memory",
    );

    const envSignal = {
      confidence: 0.76,
      title: "Docker permission denied on Windows",
      problemSummary: "EACCES permission denied because the Docker cache environment is misconfigured.",
      errorSignature: "",
      resolutionSummary: "Fix the cache permissions or set the environment variable.",
      steps: ["Fix permissions"],
      evidence: {},
      signalType: "error_fix_loop",
    };
    assert.equal(
      classifyAndDraft(envSignal, { repoId: "r1", conversationId: "c1" }).recommendedTier,
      "memory",
    );
  });

  test("refines long Chinese/bilingual candidate titles without losing summaries, fingerprint, or [REDACTED]", () => {
    const multiSentenceSignal = {
      signalType: "user_correction",
      confidence: 0.9,
      title:
        "User correction: 不要再用 npm run test-old 了，以后必须使用 pnpm test --filter api。顺便以后提交前也要记得检查所有包的版本号和锁文件。",
      problemSummary:
        "User corrected the approach: 不要再用 npm run test-old 了，以后必须使用 pnpm test --filter api。顺便以后提交前也要记得检查所有包的版本号和锁文件。",
      errorSignature: "",
      resolutionSummary: "Replace/avoid as requested (pnpm test --filter api)",
      steps: ["Apply directive"],
      evidence: { signal: "user_correction" },
    };
    const refined = classifyAndDraft(multiSentenceSignal, { repoId: "r1", conversationId: "c1" });
    assert.ok(refined.title.length <= 76, `title too long: ${refined.title}`);
    assert.equal(
      refined.title,
      "User correction: 不要再用 npm run test-old 了，以后必须使用 pnpm test --filter api",
    );
    assert.equal(refined.title.includes("版本号"), false);
    assert.ok(refined.problemSummary.includes("版本号和锁文件"), "problemSummary must keep full context");
    assert.equal(refined.resolutionSummary, multiSentenceSignal.resolutionSummary);
    assert.equal(refined.draftMarkdown, renderRuleMarkdown(multiSentenceSignal));
    assert.equal(
      refined.fingerprint,
      classifyAndDraft(multiSentenceSignal, { repoId: "r1", conversationId: "c1" }).fingerprint,
    );

    // Long single-sentence mixed title cuts at natural word/punctuation boundary.
    const longSingleTitle = refineCandidateTitle(
      "User correction: 不要再用 npm run test-old 了，这个仓库以后必须使用 pnpm test --filter api 来跑单测",
      "Fallback",
    );
    assert.ok(longSingleTitle.length <= 76);
    assert.ok(longSingleTitle.includes("pnpm test --filter api"));
    assert.ok(longSingleTitle.endsWith("…"));

    // Secret near the truncation boundary must never break [REDACTED] into a partial token.
    const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
    const secretTitle = refineCandidateTitle(
      `Fix: Calling deployment endpoint with a fairly long prefix and token=${secret} failed with timeout`,
      "Fallback",
      76,
    );
    assert.ok(secretTitle.length <= 76);
    assert.equal(secretTitle.includes(secret), false);
    assert.equal(/\[REDACT(?!ED\])/.test(secretTitle), false, `broken placeholder: ${secretTitle}`);
    assert.equal(/\[R(?:E(?:D(?:A(?:C(?:T(?:E(?:D)?)?)?)?)?)?)?…$/.test(secretTitle), false);
  });
});

describe("sniffer/processor", () => {
  test("drains spool end-to-end into SQLite with transcript ingest, dedup, and dismissed suppression", (t) => {
    const dataDir = nextDir("e2e");
    const repoPath = nextDir("e2e-repo");
    const repo = openTestRepo(t, dataDir);
    const transcriptPath = join(dataDir, "transcript.jsonl");
    const spoolPath = join(dataDir, "spool", "events.jsonl");
    const offsetPath = join(dataDir, "spool", "events.offset.json");
    const conversationId = "conv-e2e";
    const correctionText = "不要用 npm 了，改用 pnpm 安装依赖";
    const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
    const errorContent = `npm ERR! code ERESOLVE\nnpm ERR! failed fetching token=${secret}`;

    const loopLines = (start) => [
      step(start, "TOOL_CALL", {
        status: "ERROR",
        exitCode: 1,
        content: errorContent,
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
      step(start + 1, "TOOL_CALL", {
        toolCalls: [{ name: "edit_file", args: { TargetFile: "src/config.ts" } }],
      }),
      step(start + 2, "TOOL_CALL", {
        status: "DONE",
        exitCode: 0,
        content: "ok",
        toolCalls: [{ name: "run_command", args: { CommandLine: "pnpm test" } }],
      }),
      step(start + 3, "NO_TOOL_CALL", { content: "done" }),
    ];

    const initialContent = writeTranscript(transcriptPath, [
      step(0, "USER_INPUT", {
        source: "USER_INPUT",
        content: `<USER_REQUEST>${correctionText}</USER_REQUEST>`,
      }),
      ...loopLines(1),
    ]);

    const hookOpts = makeHookLine(dataDir);
    const baseHook = {
      conversationId,
      workspacePaths: [repoPath],
      cwd: repoPath,
      transcriptPath,
    };
    const feed = (payload, eventArg) => {
      const result = handleHookPayload(JSON.stringify(payload), eventArg, hookOpts);
      assert.equal(result.output, "{}");
      return result;
    };

    assert.equal(
      feed({
        ...baseHook,
        hookEventName: "PostToolUse",
        toolCall: { name: "run_command", arguments: { CommandLine: "npm test" } },
        stepIdx: 1,
        error: errorContent,
      }).spooled,
      true,
    );
    assert.equal(
      feed({
        ...baseHook,
        hookEventName: "PostToolUse",
        toolCall: { name: "edit_file", arguments: { TargetFile: "src/config.ts" } },
        stepIdx: 2,
      }).spooled,
      true,
    );
    assert.equal(
      feed({
        ...baseHook,
        hookEventName: "PostToolUse",
        toolCall: { name: "run_command", arguments: { CommandLine: "pnpm test" } },
        stepIdx: 3,
      }).spooled,
      true,
    );
    assert.equal(
      feed({
        ...baseHook,
        hookEventName: "PostToolUse",
        toolCall: { name: "read_file", arguments: { Path: "src/config.ts" } },
        stepIdx: 4,
      }).spooled,
      false,
    );
    assert.equal(
      feed(
        {
          ...baseHook,
          hookEventName: "Stop",
          lastUserInput: correctionText,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
        },
        "Stop",
      ).spooled,
      true,
    );

    const first = drainSpool({ dataDir, repo });
    assert.deepEqual(first, {
      processedEvents: 4,
      createdCandidates: 2,
      mergedCandidates: 0,
      suppressedCandidates: 0,
    });

    const repoRecord = repo.getRepoByRootPath(repoPath);
    assert.ok(repoRecord);
    assert.equal(repo.listRepos().some((item) => item.repoId === repoRecord.repoId), true);

    const toolEvents = repo.listToolEvents({
      repoId: repoRecord.repoId,
      conversationId,
    });
    assert.equal(toolEvents.length, 3);
    assert.equal(toolEvents.filter((event) => event.isError).length, 1);
    const toolEventsJson = JSON.stringify(toolEvents);
    assert.equal(toolEventsJson.includes("hunter2supersecret"), false);
    assert.equal(toolEventsJson.includes(secret), false);

    const cursor = repo.getCursor(conversationId, transcriptPath);
    assert.ok(cursor);
    assert.equal(cursor.byteOffset, Buffer.byteLength(initialContent));
    assert.equal(cursor.lastStepIndex, 4);

    const candidates = repo.listCandidates({ repoId: repoRecord.repoId });
    assert.equal(candidates.length, 2);
    const errorCandidate = candidates.find((item) => item.signalType === "error_fix_loop");
    const correctionCandidate = candidates.find((item) => item.signalType === "user_correction");
    assert.ok(errorCandidate);
    assert.ok(correctionCandidate);
    assert.equal(errorCandidate.recommendedTier, "memory");
    assert.equal(errorCandidate.occurrenceCount, 1);
    assert.equal(errorCandidate.status, "pending");
    assert.equal(correctionCandidate.recommendedTier, "rule");
    assert.equal(correctionCandidate.occurrenceCount, 1);
    const candidatesJson = JSON.stringify(candidates);
    assert.equal(candidatesJson.includes(secret), false);
    assert.equal(candidatesJson.includes("hunter2supersecret"), false);
    assert.equal(candidatesJson.includes("[REDACTED]"), true);

    const offsetAfterFirst = JSON.parse(readFileSync(offsetPath, "utf8"));
    assert.equal(offsetAfterFirst.offset, statSync(spoolPath).size);
    assert.equal(offsetAfterFirst.byteOffset, offsetAfterFirst.offset);

    // Append new transcript steps and a new Stop event: same pitfall dedupes by fingerprint.
    appendTranscript(transcriptPath, loopLines(5));
    assert.equal(
      feed(
        {
          ...baseHook,
          hookEventName: "Stop",
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
        },
        "Stop",
      ).spooled,
      true,
    );
    const second = drainSpool({ dataDir, repo });
    assert.equal(second.processedEvents, 1);
    assert.equal(second.createdCandidates, 0);
    assert.equal(second.mergedCandidates, 1);
    assert.equal(second.suppressedCandidates, 0);
    const merged = repo.getCandidate(errorCandidate.id);
    assert.equal(merged.occurrenceCount, 2);
    assert.equal(repo.listCandidates({ repoId: repoRecord.repoId }).length, 2);
    const cursorAfterSecond = repo.getCursor(conversationId, transcriptPath);
    assert.equal(cursorAfterSecond.byteOffset, statSync(transcriptPath).size);
    assert.equal(cursorAfterSecond.lastStepIndex, 8);

    // Dismissed candidates are suppressed and only bump occurrence_count.
    const dismissed = repo.updateCandidateStatus(errorCandidate.id, "dismissed");
    assert.equal(dismissed.status, "dismissed");
    appendTranscript(transcriptPath, loopLines(9));
    assert.equal(
      feed(
        {
          ...baseHook,
          hookEventName: "Stop",
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
        },
        "Stop",
      ).spooled,
      true,
    );
    const third = drainSpool({ dataDir, repo });
    assert.equal(third.processedEvents, 1);
    assert.equal(third.createdCandidates, 0);
    assert.equal(third.mergedCandidates, 0);
    assert.equal(third.suppressedCandidates, 1);
    const suppressed = repo.getCandidate(errorCandidate.id);
    assert.equal(suppressed.status, "dismissed");
    assert.equal(suppressed.occurrenceCount, 3);
    assert.equal(repo.listCandidates({ repoId: repoRecord.repoId }).length, 2);
  });

  test("tracks byte offsets across concurrent appends, partial lines, malformed lines, and maxLines", (t) => {
    const dataDir = nextDir("offsets");
    const repoPath = nextDir("offsets-repo");
    const repo = openTestRepo(t, dataDir);
    const spoolPath = join(dataDir, "spool", "events.jsonl");
    const offsetPath = join(dataDir, "spool", "events.offset.json");
    const hookOpts = makeHookLine(dataDir);
    const conversationId = "conv-offset";

    const spoolCommand = (command, stepIdx) => {
      const result = handleHookPayload(
        JSON.stringify({
          conversationId,
          workspacePaths: [repoPath],
          cwd: repoPath,
          transcriptPath: "",
          hookEventName: "PostToolUse",
          toolCall: { name: "run_command", arguments: { CommandLine: command } },
          stepIdx,
        }),
        "PostToolUse",
        hookOpts,
      );
      assert.equal(result.spooled, true);
    };

    spoolCommand("echo 1", 1);
    const first = drainSpool({ dataDir, repo });
    assert.equal(first.processedEvents, 1);
    assert.equal(repo.listToolEvents({ conversationId }).length, 1);

    // A concurrent hook append after the first drain must not be lost or replayed.
    spoolCommand("echo 2", 2);
    const second = drainSpool({ dataDir, repo });
    assert.equal(second.processedEvents, 1);
    assert.equal(repo.listToolEvents({ conversationId }).length, 2);

    // A half-written trailing line stays unconsumed until its newline arrives.
    const thirdLine = JSON.stringify({
      eventType: "PostToolUse",
      ts: new Date().toISOString(),
      conversationId,
      workspacePaths: [repoPath],
      cwd: repoPath,
      transcriptPath: "",
      toolName: "run_command",
      stepIdx: 3,
      commandSummary: "echo 3",
    });
    const cut = Math.floor(thirdLine.length / 2);
    const partialPrefix = thirdLine.slice(0, cut);
    appendFileSync(spoolPath, partialPrefix, "utf8");
    const partial = drainSpool({ dataDir, repo });
    assert.equal(partial.processedEvents, 0);
    assert.equal(repo.listToolEvents({ conversationId }).length, 2);
    const partialOffset = JSON.parse(readFileSync(offsetPath, "utf8"));
    assert.equal(
      partialOffset.offset,
      statSync(spoolPath).size - Buffer.byteLength(partialPrefix, "utf8"),
    );

    appendFileSync(spoolPath, `${thirdLine.slice(cut)}\n`, "utf8");
    const completed = drainSpool({ dataDir, repo });
    assert.equal(completed.processedEvents, 1);
    assert.equal(repo.listToolEvents({ conversationId }).length, 3);

    spoolCommand("echo 4", 4);
    spoolCommand("echo 5", 5);
    const limited1 = drainSpool({ dataDir, repo, maxLines: 1 });
    assert.equal(limited1.processedEvents, 1);
    const limited2 = drainSpool({ dataDir, repo, maxLines: 1 });
    assert.equal(limited2.processedEvents, 1);
    assert.equal(repo.listToolEvents({ conversationId }).length, 5);

    appendFileSync(spoolPath, "{not valid json}\n", "utf8");
    const malformed = drainSpool({ dataDir, repo });
    assert.equal(malformed.processedEvents, 0);
    const finalOffset = JSON.parse(readFileSync(offsetPath, "utf8"));
    assert.equal(finalOffset.offset, statSync(spoolPath).size);
    assert.equal(repo.listToolEvents({ conversationId }).length, 5);
  });

  test("prunes expired tool events and compacts oversized spools only when fully consumed", (t) => {
    const dataDir = nextDir("compact");
    const repoPath = nextDir("compact-repo");
    const repo = openTestRepo(t, dataDir);
    const repoRecord = repo.upsertRepo({ rootPath: repoPath });
    const oldEvent = repo.insertToolEvent({
      repoId: repoRecord.repoId,
      conversationId: "conv-prune",
      stepIdx: 1,
      toolName: "run_command",
      commandSummary: "old event",
      createdAt: "2020-01-01T00:00:00.000Z",
    });
    const freshEvent = repo.insertToolEvent({
      repoId: repoRecord.repoId,
      conversationId: "conv-prune",
      stepIdx: 2,
      toolName: "run_command",
      commandSummary: "fresh event",
      createdAt: new Date().toISOString(),
    });
    const pruned = drainSpool({ dataDir, repo });
    assert.equal(pruned.processedEvents, 0);
    const remainingIds = repo
      .listToolEvents({ conversationId: "conv-prune" })
      .map((event) => event.id);
    assert.equal(remainingIds.includes(oldEvent.id), false);
    assert.equal(remainingIds.includes(freshEvent.id), true);

    const spoolPath = join(dataDir, "spool", "events.jsonl");
    const offsetPath = join(dataDir, "spool", "events.offset.json");
    mkdirSync(dirname(spoolPath), { recursive: true });
    const now = new Date().toISOString();
    const padding = "p".repeat(900_000);
    const lines = [];
    for (let i = 0; i < 6; i += 1) {
      lines.push(
        JSON.stringify({
          eventType: "PostToolUse",
          ts: now,
          conversationId: "conv-big",
          workspacePaths: [repoPath],
          cwd: repoPath,
          transcriptPath: "",
          toolName: "run_command",
          stepIdx: i,
          commandSummary: `echo ${i}`,
          padding,
        }),
      );
    }
    writeFileSync(spoolPath, `${lines.join("\n")}\n`, "utf8");
    const sizeBefore = statSync(spoolPath).size;
    assert.ok(sizeBefore > 5 * 1024 * 1024);

    const partial = drainSpool({ dataDir, repo, maxLines: 1 });
    assert.equal(partial.processedEvents, 1);
    assert.equal(statSync(spoolPath).size, sizeBefore, "must not compact with unconsumed lines");

    const rest = drainSpool({ dataDir, repo });
    assert.equal(rest.processedEvents, 5);
    assert.equal(statSync(spoolPath).size, 0);
    const offsetInfo = JSON.parse(readFileSync(offsetPath, "utf8"));
    assert.equal(offsetInfo.offset, 0);
    assert.equal(offsetInfo.byteOffset, 0);
    assert.equal(repo.listToolEvents({ conversationId: "conv-big" }).length, 6);

    const statusAfterCompact = getSpoolStatus(dataDir);
    assert.equal(statusAfterCompact.exists, true);
    assert.equal(statusAfterCompact.fileSizeBytes, 0);
    assert.equal(statusAfterCompact.consumedBytes, 0);
    assert.equal(statusAfterCompact.pendingBytes, 0);
    assert.equal(typeof statusAfterCompact.offsetUpdatedAt, "string");
  });

  test("enforces MAX_CANDIDATES_PER_SESSION across multiple Stop turns in the same conversation", (t) => {
    const dataDir = nextDir("session-cap");
    const repoPath = nextDir("session-cap-repo");
    const repo = openTestRepo(t, dataDir);
    const hookOpts = makeHookLine(dataDir);
    const conversationId = "conv-multi-turn-cap";

    const directives = [
      "不要再用 npm 了，以后一律改用 pnpm 安装依赖",
      "禁止直接使用 console.log，改用 logger.info 记录日志",
      "不要用 yarn，必须使用 corepack pnpm 运行构建",
      "不要再用 mocha，以后必须使用 node --test 跑单测",
    ];

    for (let i = 0; i < directives.length; i += 1) {
      const result = handleHookPayload(
        JSON.stringify({
          conversationId,
          workspacePaths: [repoPath],
          cwd: repoPath,
          transcriptPath: "",
          hookEventName: "Stop",
          lastUserInput: directives[i],
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
        }),
        "Stop",
        hookOpts,
      );
      assert.equal(result.spooled, true);
    }

    const drained = drainSpool({ dataDir, repo });
    assert.equal(drained.processedEvents, 4);
    assert.equal(drained.createdCandidates, 3);
    assert.equal(drained.suppressedCandidates, 1);
    const repoRecord = repo.getRepoByRootPath(repoPath);
    assert.equal(repo.countCandidatesByConversation(repoRecord.repoId, conversationId), 3);

    // Repeating an already-captured directive in the same conversation still merges & increments occurrenceCount.
    handleHookPayload(
      JSON.stringify({
        conversationId,
        workspacePaths: [repoPath],
        cwd: repoPath,
        transcriptPath: "",
        hookEventName: "Stop",
        lastUserInput: directives[0],
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
      }),
      "Stop",
      hookOpts,
    );
    const repeated = drainSpool({ dataDir, repo });
    assert.equal(repeated.createdCandidates, 0);
    assert.equal(repeated.mergedCandidates, 1);
    assert.equal(repo.countCandidatesByConversation(repoRecord.repoId, conversationId), 3);
  });
});
