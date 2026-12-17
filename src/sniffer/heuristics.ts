import { MAX_CANDIDATES_PER_SESSION } from "../shared/constants.js";
import { normalizeErrorSignature, redactSecrets } from "../shared/redact.js";
import type { SignalType, ToolEventRecord } from "../shared/types.js";
import type { TranscriptStep } from "./transcript-reader.js";

const MIN_CONFIDENCE = 0.65;

export interface SniffedSignal {
  signalType: SignalType;
  confidence: number;
  title: string;
  problemSummary: string;
  errorSignature: string;
  resolutionSummary: string;
  steps: string[];
  evidence: Record<string, unknown>;
}

export interface SniffSignalsInput {
  steps: TranscriptStep[];
  toolEvents?: ToolEventRecord[];
  terminationReason?: string;
  lastUserInput?: string;
}

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const STRONG_ERROR_RE =
  /(?:^|\n)\s*(?:error|err!|fatal|panic|exception|traceback|npm err!)\b[:\s!]|(?:^|\n)\s*npm ERR!|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|EvalError|URIError|AssertionError)\b\s*:|\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ETIMEDOUT|EADDRINUSE|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND)\b|command not found|is not recognized as an internal or external command|permission denied|no such file or directory|cannot find module|module not found|failed with exit code [1-9]|exited with (?:code|status) [1-9]|exit code [1-9]|Process exited with code [1-9]|\bBuild failed\b|\bCompilation failed\b|\berror TS\d+\b|(?:^|\n)\s*FAIL(?:ED)?\b|\bTests?:\s*\d+\s+failed\b/i;

const TOOL_STEP_TYPE_RE =
  /(?:TOOL|COMMAND|RESULT|TERMINAL|SHELL|EXEC|RUN|ERROR|FAIL)/i;
const NO_TOOL_CALL_RE = /NO[_\s-]?TOOL[_\s-]?CALL/i;
const USER_INPUT_RE = /(?:USER[_\s-]?(?:INPUT|REQUEST|MESSAGE)|^USER$)/i;

const COMMAND_TOOL_RE = /(?:command|terminal|shell|exec|bash|powershell|pwsh)/;
const EDIT_TOOL_RE = /(?:edit|write|replace|patch|create_file|apply_patch|multi_replace|insert|append)/;
const CONFIG_TOOL_RE = /(?:config|setting|preference)/;
const READ_TOOL_RE = /(?:read|view|list|glob|grep|search|find|open|cat|stat|inspect)/;

const TRIVIAL_EXECUTABLES = new Set([
  "ls",
  "dir",
  "pwd",
  "cd",
  "cat",
  "type",
  "head",
  "tail",
  "less",
  "more",
  "echo",
  "printf",
  "which",
  "where",
  "find",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ripgrep",
  "findstr",
  "stat",
  "file",
  "du",
  "df",
  "tree",
]);

const CONFIG_COMMAND_RE =
  /(?:^|[\s;&|])(?:chmod|chown|mkdir|touch|sed\s+-i|npm\s+config|pnpm\s+config|yarn\s+config|git\s+config|export|setx|pip\s+install|pip3\s+install|npm\s+install|npm\s+i|pnpm\s+(?:install|add)|yarn\s+(?:add|install)|bun\s+(?:add|install)|apt(?:-get)?\s+install|brew\s+install|winget\s+install|choco\s+install|corepack|nvm\s+use|pyenv\s+|ln\s+-s|mv\b|cp\b|rm\b|set\s+)/i;

const GREP_COMMAND_RE =
  /(?:^|[\s;&|(/\\"'`])(?:grep|egrep|fgrep|rg|ripgrep|findstr)(?:\.exe)?(?=$|[\s;&|"'`])/i;

const VERIFY_COMMAND_RE =
  /(?:^|[\s;&|])(?:npm|pnpm|yarn|bun)\s+(?:test|t|build|lint|typecheck|type-check|check|verify|ci|run\s+(?:build|test|lint|typecheck|type-check|check|verify|ci|validate))|(?:^|[\s;&|])(?:vitest|jest|mocha|pytest|tsc|eslint|make|ctest)(?=$|[\s;&|])|node\s+--test\b|(?:cargo|go|dotnet|mvn|gradlew?)\s+(?:test|build|check|verify|package|vet|run\s+build)|python\d?\s+-m\s+pytest\b/i;

/* -------------------------------------------------------------------------- */
/* Shared text helpers                                                         */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "").replace(/\r\n?/g, "\n");
}

function compactText(text: string): string {
  return stripAnsi(text).replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function redactedCompact(text: string, maxChars: number): string {
  return truncateText(compactText(redactSecrets(text)), maxChars);
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value) ?? "";
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

function compareToolName(toolName: string): string {
  return toolName.trim().toLowerCase();
}

function isCommandTool(toolName: string): boolean {
  const name = compareToolName(toolName);
  if (!name) return false;
  if (COMMAND_TOOL_RE.test(name)) return true;
  return (
    name === "run_command" ||
    name === "run_terminal_cmd" ||
    name === "execute_command" ||
    name === "run_shell" ||
    name === "execute"
  );
}

function isEditTool(toolName: string): boolean {
  const name = compareToolName(toolName);
  if (!name) return false;
  return EDIT_TOOL_RE.test(name);
}

function isConfigTool(toolName: string): boolean {
  const name = compareToolName(toolName);
  if (!name) return false;
  return CONFIG_TOOL_RE.test(name);
}

function isReadTool(toolName: string): boolean {
  const name = compareToolName(toolName);
  if (!name) return false;
  if (isEditTool(name) || isCommandTool(name)) return false;
  return READ_TOOL_RE.test(name);
}

function isErrorStatus(status: string): boolean {
  const value = status.trim().toUpperCase();
  if (!value) return false;
  if (value === "NO_ERROR" || value === "ERROR_FREE") return false;
  if (value === "ERROR" || value === "FAILED" || value === "FAILURE" || value === "FAIL") return true;
  return /(?:^|[_\s-])(?:ERROR|FAILED|FAILURE|FAIL)(?:$|[_\s-])/.test(value);
}

function isSuccessStatus(status: string): boolean {
  const value = status.trim().toUpperCase();
  if (!value) return false;
  if (value === "SUCCESS" || value === "SUCCEEDED" || value === "DONE" || value === "OK") return true;
  if (value === "COMPLETED" || value === "COMPLETE" || value === "PASSED" || value === "PASS") return true;
  return /(?:^|[_\s-])(?:SUCCESS|SUCCEEDED|DONE|COMPLETED|COMPLETE|OK|PASSED|PASS)(?:$|[_\s-])/.test(value);
}

function hasToolTypeMarker(step: TranscriptStep): boolean {
  const marker = `${step.source} ${step.type}`;
  if (NO_TOOL_CALL_RE.test(marker)) return false;
  return TOOL_STEP_TYPE_RE.test(marker);
}

function isUserInputStep(step: TranscriptStep): boolean {
  if (USER_INPUT_RE.test(step.source.trim())) return true;
  if (USER_INPUT_RE.test(step.type.trim())) return true;
  return /USER[_\s-]?INPUT/i.test(`${step.source} ${step.type}`);
}

function extractCommandFromToolCalls(toolCalls: TranscriptStep["toolCalls"]): string {
  for (const call of toolCalls) {
    const args = call.args;
    if (!isRecord(args)) continue;
    for (const key of [
      "CommandLine",
      "commandLine",
      "command_line",
      "commandline",
      "command",
      "Command",
      "cmd",
      "script",
    ]) {
      const value = args[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
        const joined = (value as string[]).join(" ").trim();
        if (joined) return joined;
      }
    }
  }
  return "";
}

function extractTargetFromToolCalls(toolCalls: TranscriptStep["toolCalls"]): string {
  for (const call of toolCalls) {
    const args = call.args;
    if (!isRecord(args)) continue;
    for (const key of [
      "TargetFile",
      "targetFile",
      "target_file",
      "filePath",
      "file_path",
      "AbsolutePath",
      "absolutePath",
      "absolute_path",
      "Path",
      "path",
    ]) {
      const value = args[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return "";
}

/* -------------------------------------------------------------------------- */
/* Timeline operations (Signal A + shared)                                     */
/* -------------------------------------------------------------------------- */

interface TimelineOp {
  stepIndex: number;
  order: number;
  toolName: string;
  toolCalls: TranscriptStep["toolCalls"];
  command: string;
  argsKey: string;
  exitCode?: number;
  status: string;
  content: string;
  errorText: string;
  hasResult: boolean;
  fromToolEvent: boolean;
  toolEventIsError?: boolean;
  toolEventSuccess?: boolean;
  attachedResult: boolean;
  isError: boolean;
  isCommand: boolean;
  isEdit: boolean;
  isConfig: boolean;
  isReadOnly: boolean;
}

interface PendingCall {
  stepIndex: number;
  toolName: string;
  toolCalls: TranscriptStep["toolCalls"];
  command: string;
  argsKey: string;
}

function createOpFromStep(
  step: TranscriptStep,
  order: number,
  inherited: PendingCall | undefined,
): TimelineOp {
  const ownsCalls = step.toolCalls.length > 0;
  const toolCalls = ownsCalls ? step.toolCalls : inherited?.toolCalls ?? [];
  const toolName =
    (ownsCalls ? step.toolCalls[0]?.name ?? "" : inherited?.toolName ?? "") ||
    inherited?.toolName ||
    "";
  const command =
    (ownsCalls ? extractCommandFromToolCalls(step.toolCalls) : inherited?.command ?? "") ||
    inherited?.command ||
    "";
  const argsKey = ownsCalls
    ? stableStringify(step.toolCalls[0]?.args ?? {})
    : inherited?.argsKey ?? "";

  const statusErr = isErrorStatus(step.status);
  const statusOk = isSuccessStatus(step.status);
  const toolMarker = hasToolTypeMarker(step);
  const explicitResult = step.exitCode !== undefined || step.content.trim().length > 0;
  const attachedResult = !ownsCalls && inherited !== undefined;
  const hasResult =
    explicitResult ||
    attachedResult ||
    (!ownsCalls && (statusErr || statusOk || toolMarker));

  return {
    stepIndex: step.stepIndex,
    order,
    toolName,
    toolCalls,
    command,
    argsKey,
    exitCode: step.exitCode,
    status: step.status,
    content: step.content,
    errorText: "",
    hasResult,
    fromToolEvent: false,
    attachedResult,
    isError: false,
    isCommand: false,
    isEdit: false,
    isConfig: false,
    isReadOnly: false,
  };
}

function finalizeOp(op: TimelineOp): void {
  const name = compareToolName(op.toolName);
  op.isEdit = isEditTool(name);
  op.isConfig = isConfigTool(name);
  op.isCommand = isCommandTool(name) || (op.command.length > 0 && !op.isEdit);
  op.isReadOnly = isReadTool(name);

  const exitNonZero = op.exitCode !== undefined && op.exitCode !== 0;
  const exitZero = op.exitCode === 0;
  const statusErr = isErrorStatus(op.status);
  const contentErr = op.hasResult && STRONG_ERROR_RE.test(op.content);

  let err = false;
  if (op.toolEventIsError === true) {
    err = true;
  } else if (op.toolEventSuccess === true && !exitNonZero && !statusErr) {
    err = false;
  } else if (exitNonZero || statusErr) {
    err = true;
  } else if (!exitZero && contentErr) {
    err = true;
  }
  op.isError = err;
  if (!err) op.errorText = "";
}

function buildTimelineOps(
  steps: TranscriptStep[],
  toolEvents: ToolEventRecord[],
): TimelineOp[] {
  const orderedSteps = [...steps].sort((a, b) => a.stepIndex - b.stepIndex);
  const ops: TimelineOp[] = [];
  let order = 0;
  let lastCall: PendingCall | undefined;

  for (const step of orderedSteps) {
    const marker = `${step.source} ${step.type}`;
    if (isUserInputStep(step) || NO_TOOL_CALL_RE.test(marker)) continue;
    const ownsCalls = step.toolCalls.length > 0;
    const toolMarker = hasToolTypeMarker(step);
    const eligible =
      ownsCalls ||
      step.exitCode !== undefined ||
      isErrorStatus(step.status) ||
      toolMarker;
    if (!eligible) continue;

    let inherited: PendingCall | undefined;
    if (ownsCalls) {
      lastCall = {
        stepIndex: step.stepIndex,
        toolName: step.toolCalls[0]?.name ?? "",
        toolCalls: step.toolCalls,
        command: extractCommandFromToolCalls(step.toolCalls),
        argsKey: stableStringify(step.toolCalls[0]?.args ?? {}),
      };
    } else if (
      lastCall &&
      step.stepIndex >= lastCall.stepIndex &&
      step.stepIndex - lastCall.stepIndex <= 2 &&
      (step.exitCode !== undefined ||
        isErrorStatus(step.status) ||
        isSuccessStatus(step.status) ||
        toolMarker ||
        STRONG_ERROR_RE.test(step.content))
    ) {
      inherited = lastCall;
    }

    ops.push(createOpFromStep(step, order, inherited));
    order += 1;
  }

  const byStepIndex = new Map<number, TimelineOp>();
  for (const op of ops) {
    if (!byStepIndex.has(op.stepIndex)) byStepIndex.set(op.stepIndex, op);
  }

  for (const event of toolEvents) {
    const stepIdx = Number.isFinite(event.stepIdx) ? Math.trunc(event.stepIdx) : 0;
    let matching = byStepIndex.get(stepIdx);
    if (matching && !matching.hasResult) {
      const startIndex = ops.indexOf(matching);
      for (let n = startIndex + 1; n < ops.length; n += 1) {
        const nextOp = ops[n];
        if (!nextOp) continue;
        const delta = nextOp.stepIndex - matching.stepIndex;
        if (delta < 1) continue;
        if (delta > 2) break;
        if (
          nextOp.attachedResult &&
          compareToolName(nextOp.toolName) === compareToolName(matching.toolName)
        ) {
          matching = nextOp;
          break;
        }
      }
    }
    if (matching) {
      const eventTool = (event.toolName || "").trim();
      if (!matching.toolName && eventTool) matching.toolName = eventTool;
      const eventCommand = (event.commandSummary || "").trim();
      if (!matching.command && eventCommand) matching.command = eventCommand;
      if (event.isError) {
        matching.toolEventIsError = true;
        matching.toolEventSuccess = false;
        if (event.errorSnippet) {
          matching.errorText = event.errorSnippet;
          if (!matching.content) matching.content = event.errorSnippet;
        }
      } else {
        matching.toolEventSuccess = true;
        matching.toolEventIsError = false;
      }
      matching.hasResult = true;
      continue;
    }

    const toolName = (event.toolName || "").trim();
    const command = (event.commandSummary || "").trim();
    const created: TimelineOp = {
      stepIndex: stepIdx,
      order,
      toolName,
      toolCalls: [],
      command,
      argsKey: `toolEvent:${toolName}:${command}`,
      status: "",
      content: event.errorSnippet || "",
      errorText: event.errorSnippet || "",
      hasResult: true,
      fromToolEvent: true,
      toolEventIsError: event.isError,
      toolEventSuccess: !event.isError,
      attachedResult: false,
      isError: false,
      isCommand: false,
      isEdit: false,
      isConfig: false,
      isReadOnly: false,
    };
    ops.push(created);
    byStepIndex.set(stepIdx, created);
    order += 1;
  }

  ops.sort((a, b) => (a.stepIndex !== b.stepIndex ? a.stepIndex - b.stepIndex : a.order - b.order));
  for (const op of ops) finalizeOp(op);
  return ops;
}

function isBoilerplateFailureLine(line: string): boolean {
  return /^(?:exit\s+(?:code|status)\s*[:=]?\s*\d+|process exited with (?:code|status)\s*[:=]?\s*\d+|command failed(?: with exit code\s*\d+)?|failed(?: with)? exit code\s*\d+|error code\s*[:=]?\s*\d+|exited with (?:code|status)\s*\d+)$/i.test(
    line.trim(),
  );
}

function hasMeaningfulErrorText(text: string): boolean {
  if (!text) return false;
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  return lines.some((line) => !isBoilerplateFailureLine(line));
}

function pickErrorLines(content: string): string {
  const raw = stripAnsi(content).trim();
  if (!raw) return "";
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const matching = lines.filter((line) => STRONG_ERROR_RE.test(line));
  return (matching.length > 0 ? matching : lines).slice(0, 4).join("\n");
}

function selectErrorRaw(op: TimelineOp): string {
  const contentCandidate = pickErrorLines(op.content);
  const candidates = [op.errorText, contentCandidate].filter(
    (value) => typeof value === "string" && value.trim().length > 0,
  );
  if (candidates.length === 0) return "";
  const meaningful = candidates.find((candidate) => hasMeaningfulErrorText(candidate));
  if (meaningful) return meaningful;
  // Prefer the transcript content when the hook snippet only says "exit code 1".
  return contentCandidate || candidates[0] || "";
}

function fallbackErrorText(op: TimelineOp): string {
  const label = op.command ? normalizeCommand(op.command) : op.toolName || "tool call";
  if (op.exitCode !== undefined && op.exitCode !== 0) {
    return `Command failed with exit code ${op.exitCode}: ${label}`;
  }
  return `${label} reported an error`;
}

function isTrivialReadCommand(command: string): boolean {
  const firstSegment = command.trim().split(/[;&|]+/)[0]?.trim() ?? "";
  if (!firstSegment) return false;
  const tokens = firstSegment.split(/\s+/);
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx] ?? "")) idx += 1;
  const executable = (tokens[idx] ?? "")
    .replace(/^.*[\\/]/, "")
    .toLowerCase()
    .replace(/\.exe$/i, "");
  if (!executable) return false;
  if (executable === "git") {
    return /^git\s+(?:status|log|diff|show|branch|remote|rev-parse|describe|ls-files|blame|grep)\b/i.test(
      firstSegment,
    );
  }
  return TRIVIAL_EXECUTABLES.has(executable);
}

function sameCommandExecution(a: TimelineOp, b: TimelineOp): boolean {
  const aCommand = normalizeCommand(a.command);
  const bCommand = normalizeCommand(b.command);
  if (aCommand && bCommand) return aCommand === bCommand;
  const aTool = compareToolName(a.toolName);
  const bTool = compareToolName(b.toolName);
  return aTool === bTool && a.argsKey === b.argsKey;
}

function isFixOperation(errorOp: TimelineOp, candidate: TimelineOp): boolean {
  if (candidate.isError) return false;
  const sameTool = compareToolName(errorOp.toolName) === compareToolName(candidate.toolName);
  const sameOperation = sameTool && sameCommandExecution(errorOp, candidate);
  const sameArgs = sameTool && errorOp.argsKey !== "" && errorOp.argsKey === candidate.argsKey;

  if (candidate.isEdit || candidate.isConfig) {
    if (sameTool && (sameArgs || (candidate.isEdit && candidate.command && sameCommandExecution(errorOp, candidate)))) {
      return false;
    }
    return true;
  }

  if (!candidate.isCommand) return false;
  if (isTrivialReadCommand(candidate.command)) return false;

  if (errorOp.isCommand && candidate.isCommand) {
    const errorCommand = normalizeCommand(errorOp.command);
    const candidateCommand = normalizeCommand(candidate.command);
    if (errorCommand && candidateCommand) return errorCommand !== candidateCommand;
    if (!errorCommand && !candidateCommand) return errorOp.argsKey !== candidate.argsKey;
    return true;
  }

  if (errorOp.isCommand) {
    if (sameOperation) return false;
    if (!normalizeCommand(candidate.command) && !candidate.argsKey) return false;
    return true;
  }

  // Non-command failures (e.g. ENOENT reads) need an explicit config/environment change.
  return CONFIG_COMMAND_RE.test(candidate.command);
}

function isPassingCommand(op: TimelineOp): boolean {
  if (!op.isCommand || op.isError) return false;
  if (op.exitCode !== undefined) return op.exitCode === 0;
  if (op.toolEventSuccess === true && op.toolEventIsError !== true) return true;
  if (!op.hasResult) return false;
  if (isErrorStatus(op.status)) return false;
  if (STRONG_ERROR_RE.test(op.content)) return false;
  if (isSuccessStatus(op.status)) return true;
  return op.content.trim().length > 0;
}

function describeOperation(op: TimelineOp): string {
  if (op.command) return `command "${redactedCompact(op.command, 120)}"`;
  if (op.toolName) {
    const target = extractTargetFromToolCalls(op.toolCalls);
    if (target) {
      return `${redactSecrets(op.toolName)} (${redactedCompact(target, 90)})`;
    }
    return redactSecrets(op.toolName);
  }
  return "tool call";
}

function describeFix(op: TimelineOp): string {
  if (op.isEdit || op.isConfig) {
    const target = extractTargetFromToolCalls(op.toolCalls);
    const tool = op.toolName ? redactSecrets(op.toolName) : "edit";
    if (target) return `edited files via ${tool} (${redactedCompact(target, 90)})`;
    if (op.command) return `updated config via ${tool}: "${redactedCompact(op.command, 100)}"`;
    return `updated files via ${tool}`;
  }
  if (op.isCommand) return `changed command to "${redactedCompact(op.command, 120)}"`;
  return `changed ${op.toolName ? redactSecrets(op.toolName) : "tool"} arguments`;
}

function stepDistance(from: TimelineOp, to: TimelineOp, fromOrdinal: number, toOrdinal: number): number {
  if (to.stepIndex > from.stepIndex) return to.stepIndex - from.stepIndex;
  return toOrdinal - fromOrdinal;
}

function parseExitCodeFromText(text: string): number | undefined {
  if (!text) return undefined;
  const match = text.match(
    /(?:exit\s+(?:code|status)|exited\s+with\s+(?:code|status)|process\s+exited\s+with\s+(?:code|status))\s*[:=]?\s*(-?\d+)/i,
  );
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function hasGrepErrorText(text: string): boolean {
  if (!hasMeaningfulErrorText(text)) return false;
  if (STRONG_ERROR_RE.test(stripAnsi(text))) return true;
  return /(?:^|\n)\s*(?:grep|egrep|fgrep|rg|ripgrep|findstr):/i.test(stripAnsi(text));
}

function detectErrorFixLoops(ops: TimelineOp[]): SniffedSignal[] {
  const signals: SniffedSignal[] = [];
  const seenSignatures = new Set<string>();

  for (let i = 0; i < ops.length; i += 1) {
    const errorOp = ops[i];
    if (!errorOp || !errorOp.isError) continue;

    const rawError = selectErrorRaw(errorOp);
    const errorSignature =
      normalizeErrorSignature(stripAnsi(rawError)) ||
      normalizeErrorSignature(fallbackErrorText(errorOp));
    if (!errorSignature) continue;

    // grep/rg/findstr exit code 1 without real error text is normal "no match" behavior.
    const detectedExitCode =
      errorOp.exitCode ??
      parseExitCodeFromText(errorOp.errorText) ??
      parseExitCodeFromText(errorOp.content);
    if (
      GREP_COMMAND_RE.test(errorOp.command) &&
      !hasGrepErrorText(rawError) &&
      (detectedExitCode === 1 || detectedExitCode === undefined)
    ) {
      continue;
    }

    const isEnoent =
      /\bENOENT\b|no such file or directory/i.test(rawError) ||
      /\bENOENT\b|no such file or directory/i.test(errorOp.content);
    const enoentRead =
      isEnoent &&
      (errorOp.isReadOnly ||
        (errorOp.isCommand && isTrivialReadCommand(errorOp.command)));

    let fixIndex = -1;
    for (let j = i + 1; j < ops.length; j += 1) {
      const candidate = ops[j];
      if (!candidate) continue;
      const distance = stepDistance(errorOp, candidate, i, j);
      if (distance > 8) break;
      if (!isFixOperation(errorOp, candidate)) continue;
      if (enoentRead) {
        const explicitFix =
          candidate.isEdit ||
          candidate.isConfig ||
          (candidate.isCommand && CONFIG_COMMAND_RE.test(candidate.command));
        if (!explicitFix) continue;
      }
      fixIndex = j;
      break;
    }
    if (fixIndex < 0) continue;

    const fixOp = ops[fixIndex];
    if (!fixOp) continue;
    let passIndex = -1;
    for (let k = fixIndex + 1; k < ops.length; k += 1) {
      const candidate = ops[k];
      if (!candidate) continue;
      if (isPassingCommand(candidate)) {
        passIndex = k;
        break;
      }
    }
    if (passIndex < 0) continue;
    const passOp = ops[passIndex];
    if (!passOp) continue;

    if (seenSignatures.has(errorSignature)) continue;
    seenSignatures.add(errorSignature);

    const exitSuffix =
      errorOp.exitCode !== undefined && errorOp.exitCode !== 0
        ? ` (exit code ${errorOp.exitCode})`
        : "";
    const errorBrief = redactedCompact(rawError || errorSignature, 220);
    const errorHeadline = redactedCompact(rawError || errorSignature, 84);
    const fixDescription = describeFix(fixOp);
    const passDescription = describeOperation(passOp);
    const errorDescription = describeOperation(errorOp);

    let confidence = 0.7;
    if (fixOp.isEdit || fixOp.isConfig) confidence += 0.1;
    if (passOp.exitCode === 0) confidence += 0.05;
    if (hasMeaningfulErrorText(rawError)) confidence += 0.05;
    confidence = Math.min(0.95, Number(confidence.toFixed(2)));

    signals.push({
      signalType: "error_fix_loop",
      confidence,
      title: truncateText(`Fix: ${errorHeadline}`, 110),
      problemSummary: truncateText(
        `${errorDescription} failed${exitSuffix}: ${errorBrief}`,
        400,
      ),
      errorSignature,
      resolutionSummary: truncateText(
        `Applied ${fixDescription} and verified with passing ${passDescription}.`,
        400,
      ),
      steps: [
        truncateText(
          `Failure: ${errorDescription} failed${exitSuffix}: ${errorBrief}`,
          260,
        ),
        truncateText(`Fix: ${fixDescription}`, 220),
        truncateText(
          `Verify: ${passDescription} passed${passOp.exitCode === 0 ? " (exit code 0)" : ""}`,
          220,
        ),
      ],
      evidence: {
        signal: "error_fix_loop",
        errorStepIndex: errorOp.stepIndex,
        fixStepIndex: fixOp.stepIndex,
        passStepIndex: passOp.stepIndex,
        errorTool: redactSecrets(errorOp.toolName),
        fixTool: redactSecrets(fixOp.toolName),
        passTool: redactSecrets(passOp.toolName),
        failingCommand: redactedCompact(errorOp.command, 160),
        fixCommand: redactedCompact(fixOp.command, 160),
        passingCommand: redactedCompact(passOp.command, 160),
        exitCode: errorOp.exitCode ?? null,
        errorSignature,
      },
    });
  }

  return signals;
}

/* -------------------------------------------------------------------------- */
/* Signal B: user corrections                                                  */
/* -------------------------------------------------------------------------- */

interface UserInputSource {
  text: string;
  stepIndex?: number;
  fromLastUserInput: boolean;
}

interface CueMatch {
  cue: string;
  weight: number;
}

const ZH_CUES: Array<{ cue: string; re: RegExp; weight: number }> = [
  { cue: "不要再", re: /不要再/, weight: 0.08 },
  { cue: "不要", re: /不要/, weight: 0.05 },
  { cue: "别用", re: /别用/, weight: 0.07 },
  { cue: "别再", re: /别再/, weight: 0.06 },
  { cue: "错了", re: /错了/, weight: 0.05 },
  { cue: "不是这样", re: /不是这样/, weight: 0.07 },
  { cue: "以后一律", re: /以后一律/, weight: 0.09 },
  { cue: "必须使用", re: /必须使用/, weight: 0.09 },
  { cue: "禁止", re: /禁止/, weight: 0.08 },
  { cue: "改用", re: /改用/, weight: 0.09 },
];

const EN_CUES: Array<{ cue: string; re: RegExp; weight: number }> = [
  { cue: "don't use", re: /\bdon['’]?t\s+use\b/i, weight: 0.07 },
  { cue: "do not use", re: /\bdo\s+not\s+use\b/i, weight: 0.07 },
  { cue: "never use", re: /\bnever\s+use\b/i, weight: 0.08 },
  { cue: "stop using", re: /\bstop\s+using\b/i, weight: 0.08 },
  { cue: "instead use", re: /\binstead\s+use\b/i, weight: 0.08 },
  { cue: "always use", re: /\balways\s+use\b/i, weight: 0.08 },
  { cue: "wrong,", re: /\bwrong\s*,/i, weight: 0.07 },
];

const KNOWN_TECH_TOKENS = [
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "npx",
  "node",
  "deno",
  "python",
  "python3",
  "pip",
  "pip3",
  "uv",
  "poetry",
  "pytest",
  "docker",
  "docker-compose",
  "podman",
  "git",
  "gh",
  "cargo",
  "rustc",
  "go",
  "make",
  "cmake",
  "ninja",
  "gradle",
  "mvn",
  "javac",
  "java",
  "dotnet",
  "tsc",
  "eslint",
  "prettier",
  "vitest",
  "jest",
  "mocha",
  "playwright",
  "cypress",
  "vite",
  "webpack",
  "rollup",
  "esbuild",
  "turbo",
  "nx",
  "curl",
  "wget",
  "ssh",
  "bash",
  "zsh",
  "powershell",
  "pwsh",
  "cmd",
  "chmod",
  "chown",
  "sudo",
  "rm",
  "cp",
  "mv",
  "mkdir",
  "grep",
  "rg",
  "sed",
  "awk",
  "jq",
  "sqlite",
  "sqlite3",
  "postgres",
  "postgresql",
  "mysql",
  "redis",
  "mongodb",
  "kubectl",
  "helm",
  "terraform",
  "aws",
  "gcloud",
  "az",
  "systemctl",
  "brew",
  "apt",
  "apt-get",
  "winget",
  "choco",
  "typescript",
  "javascript",
  "tsconfig",
  "react",
  "vue",
  "svelte",
  "next",
  "nextjs",
  "tailwind",
  "tailwindcss",
  "axios",
  "fetch",
  "lodash",
  "moment",
  "date-fns",
  "ramda",
  "zod",
  "prisma",
  "express",
  "fastify",
  "nestjs",
  "webpack",
  "eslint",
  "prettier",
  "api",
  "url",
  "uri",
  "sql",
  "json",
  "yaml",
  "toml",
  "html",
  "css",
  "http",
  "https",
  "cli",
  "sdk",
  "jwt",
  "uuid",
  "cors",
  "dom",
  "jsx",
  "tsx",
  "graphql",
  "postgresql",
  "package-lock.json",
  "env",
];

const KNOWN_TECH_TOKEN_RE = new RegExp(
  `(?:^|[^A-Za-z0-9_-])(?:${[...new Set(KNOWN_TECH_TOKENS)]
    .sort((a, b) => b.length - a.length)
    .map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|")})(?=$|[^A-Za-z0-9_-])`,
  "i",
);

const GENERIC_EN_WORDS = new Set([
  "that",
  "this",
  "it",
  "its",
  "them",
  "these",
  "those",
  "there",
  "here",
  "anything",
  "something",
  "everything",
  "nothing",
  "stuff",
  "thing",
  "things",
  "way",
  "ways",
  "such",
  "so",
  "very",
  "much",
  "more",
  "less",
  "any",
  "all",
  "some",
  "one",
  "ones",
  "do",
  "does",
  "did",
  "done",
  "make",
  "get",
  "go",
  "going",
  "be",
  "is",
  "are",
  "was",
  "were",
  "been",
  "being",
  "have",
  "has",
  "had",
  "will",
  "would",
  "can",
  "could",
  "should",
  "might",
  "may",
  "must",
  "me",
  "you",
  "we",
  "they",
  "he",
  "she",
  "him",
  "her",
  "us",
  "our",
  "your",
  "my",
  "their",
  "please",
  "thanks",
  "just",
  "really",
  "actually",
  "again",
  "still",
  "even",
  "only",
  "also",
  "too",
  "then",
  "than",
  "when",
  "where",
  "why",
  "how",
  "what",
  "which",
  "who",
  "if",
  "unless",
  "because",
  "while",
  "about",
  "into",
  "from",
  "with",
  "without",
  "for",
  "and",
  "or",
  "but",
  "not",
  "no",
  "yes",
  "ok",
  "okay",
  "sure",
  "right",
  "anymore",
  "again",
]);

function unwrapUserRequest(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const blocks: string[] = [];
  const re = /<USER_REQUEST(?:\s[^>]*)?>([\s\S]*?)<\/USER_REQUEST>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(trimmed)) !== null) {
    const inner = (match[1] ?? "").trim();
    if (inner) blocks.push(inner);
  }
  if (blocks.length > 0) return blocks.join("\n").trim();
  return trimmed
    .replace(/<ADDITIONAL_METADATA(?:\s[^>]*)?>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .trim();
}

function collectUserInputs(input: SniffSignalsInput): UserInputSource[] {
  const results: UserInputSource[] = [];
  const add = (raw: string, meta: Omit<UserInputSource, "text">) => {
    const text = unwrapUserRequest(raw);
    if (!text) return;
    for (const existing of results) {
      if (existing.text.includes(text) || text.includes(existing.text)) return;
    }
    results.push({ text, ...meta });
  };

  for (const step of input.steps ?? []) {
    if (!isUserInputStep(step)) continue;
    add(step.content, { stepIndex: step.stepIndex, fromLastUserInput: false });
  }
  if (typeof input.lastUserInput === "string" && input.lastUserInput.trim()) {
    add(input.lastUserInput, { fromLastUserInput: true });
  }
  return results;
}

function matchCues(text: string): CueMatch[] {
  const matches: CueMatch[] = [];
  for (const cue of ZH_CUES) {
    if (cue.re.test(text)) matches.push({ cue: cue.cue, weight: cue.weight });
  }
  for (const cue of EN_CUES) {
    if (cue.re.test(text)) matches.push({ cue: cue.cue, weight: cue.weight });
  }
  return matches;
}

function isQuestionText(text: string): boolean {
  if (/[?？]/.test(text)) return true;
  return /吗[\s。.!！~～]*$/.test(text.trim());
}

function hasArrowReplacement(text: string): boolean {
  return /(?:`[^`\n]+`|[A-Za-z0-9_.@/\\-]+)\s*(?:->|→|=>)\s*(?:`[^`\n]+`|[A-Za-z0-9_.@/\\-]+)/.test(
    text,
  );
}

function hasImperativeReplacement(text: string): boolean {
  if (/(?:改用|替换为|换成|改成|用\s*[^\s，。,!?？]+\s*(?:代替|替代))/.test(text)) return true;
  if (/\b(?:instead\s+use|use\s+[^,.;!?]+\s+instead)\b/i.test(text)) return true;
  return hasArrowReplacement(text);
}

function hasConcreteTechnicalEntity(text: string): boolean {
  if (/`[^`\n]+`/.test(text)) return true;
  if (hasArrowReplacement(text)) return true;
  if (/[A-Za-z]:[\\/]/.test(text) || /\\\\[^\s]+\\[^\s]+/.test(text)) return true;
  if (/(?:^|[\s"'(（])(?:\.{0,2}\/|~\/)[^\s"'()（）,，。;；]+/.test(text)) return true;
  if (/\b[\w.-]+\/[\w./@-]+/.test(text)) return true;
  if (
    /\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|mdx|py|go|rs|java|kt|kts|cs|cpp|cc|c|h|hpp|rb|php|swift|css|scss|less|html|vue|svelte|yml|yaml|toml|lock|env|sh|bash|zsh|ps1|bat|cmd|sql|txt|ini|conf|cfg|xml|gradle|properties)\b/i.test(
      text,
    )
  ) {
    return true;
  }
  if (/(?:^|\s)--?[A-Za-z][\w-]*/.test(text)) return true;
  if (/(?:^|\s)@[a-z0-9][\w.-]*\/[\w.-]+/i.test(text)) return true;
  if (/\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b/.test(text)) return true;
  if (/\b[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*\b/.test(text)) return true;
  if (/\b[a-z][a-z0-9]*_[a-z0-9_]+\b/i.test(text)) return true;
  if (/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/.test(text)) return true;
  if (/\b[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+\b/.test(text)) return true;
  if (/\b[A-Za-z_][\w]*\([^)\n]*\)/.test(text)) return true;
  if (/\b[a-z][\w-]*@\d+(?:\.\d+)*\b/i.test(text)) return true;
  if (/\b(?:v|版本\s*)\d+(?:\.\d+)+\b/i.test(text)) return true;
  if (KNOWN_TECH_TOKEN_RE.test(text)) return true;

  const quotedRe = /[`"“'‘]([^`"”'’\n]{2,})[`"”'’]/g;
  let quoted: RegExpExecArray | null;
  while ((quoted = quotedRe.exec(text)) !== null) {
    const token = (quoted[1] ?? "").trim();
    if (!token) continue;
    if (/^[A-Za-z0-9_.@/\\:+-]{2,}$/.test(token) && !GENERIC_EN_WORDS.has(token.toLowerCase())) {
      return true;
    }
  }

  const directiveRe =
    /(?:改用|必须使用|禁止(?:使用)?|不要(?:再)?(?:用|使用)?|别(?:再)?(?:用|使用)?|instead\s+use|always\s+use|never\s+use|stop\s+using|do\s+not\s+use|don['’]?t\s+use|use)\s+[`"'“]?([A-Za-z][A-Za-z0-9_./@-]{1,})/gi;
  let directive: RegExpExecArray | null;
  while ((directive = directiveRe.exec(text)) !== null) {
    const token = (directive[1] ?? "").trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (!GENERIC_EN_WORDS.has(lower)) return true;
  }

  return false;
}

function extractReplacementSummary(text: string): string {
  const arrow = text.match(
    /(`[^`\n]+`|[A-Za-z0-9_.@/\\-]+)\s*(?:->|→|=>)\s*(`[^`\n]+`|[A-Za-z0-9_.@/\\-]+)/,
  );
  if (arrow) {
    return `${(arrow[1] ?? "").replace(/[`]/g, "")} -> ${(arrow[2] ?? "").replace(/[`]/g, "")}`;
  }
  const english = text.match(/\binstead\s+use\s+([^,.;!?]+)/i);
  if (english) return truncateText(compactText(english[1] ?? ""), 120);
  const chinese = text.match(/改用\s*([^，。,.!?？\s]+)/);
  if (chinese) return truncateText(compactText(chinese[1] ?? ""), 120);
  const always = text.match(/\b(?:always|never|do not|don['’]?t|stop)\s+use\s+([^,.;!?]+)/i);
  if (always) return truncateText(compactText(always[1] ?? ""), 120);
  return "";
}

function detectUserCorrections(input: SniffSignalsInput): SniffedSignal[] {
  const signals: SniffedSignal[] = [];
  const userInputs = collectUserInputs(input);
  for (const source of userInputs) {
    const text = source.text;
    const cues = matchCues(text);
    if (cues.length === 0) continue;

    const question = isQuestionText(text);
    const imperative = hasImperativeReplacement(text);
    if (question && !imperative) continue;

    const compactLength = Array.from(text.replace(/\s+/g, "")).length;
    const hasEntity = hasConcreteTechnicalEntity(text);
    if (compactLength < 10 && !hasEntity) continue;
    if (!hasEntity) continue;

    const redactedText = redactSecrets(text);
    const preview = redactedCompact(redactedText, 260);
    if (!preview) continue;

    const replacement = extractReplacementSummary(text);
    const cueWeight = Math.min(
      0.12,
      cues.reduce((sum, cue) => sum + cue.weight, 0),
    );
    let confidence = 0.78 + cueWeight;
    if (imperative) confidence += 0.04;
    if (hasArrowReplacement(text)) confidence += 0.03;
    if (/`[^`\n]+`/.test(text)) confidence += 0.02;
    confidence = Math.min(0.95, Number(confidence.toFixed(2)));

    const directive = replacement
      ? `Replace/avoid as requested (${redactedCompact(replacement, 120)})`
      : `Follow the user's correction: ${preview}`;

    signals.push({
      signalType: "user_correction",
      confidence,
      title: truncateText(`User correction: ${preview}`, 110),
      problemSummary: truncateText(`User corrected the approach: ${preview}`, 400),
      errorSignature: "",
      resolutionSummary: truncateText(directive, 400),
      steps: [truncateText(`Apply directive: ${preview}`, 260)],
      evidence: {
        signal: "user_correction",
        cues: cues.map((cue) => cue.cue),
        stepIndex: source.stepIndex ?? null,
        fromLastUserInput: source.fromLastUserInput,
        messagePreview: preview,
        messageLength: Array.from(text).length,
        hasReplacement: imperative,
        replacement: redactedCompact(replacement, 120),
      },
    });
  }
  return signals;
}

/* -------------------------------------------------------------------------- */
/* Signal C: multi-step workflows                                              */
/* -------------------------------------------------------------------------- */

interface WorkflowOp {
  stepIndex: number;
  key: string;
  toolName: string;
  command: string;
  isEdit: boolean;
  isCommand: boolean;
  isVerification: boolean;
  passing: boolean;
  hasResult: boolean;
  target: string;
}

function isExplicitCaptureRequest(text: string): boolean {
  if (
    /(?:不要|别|无需|不需要).{0,12}(?:保存|记录|沉淀|整理|总结|创建|生成|做成|捕获|提炼|写成|输出)/.test(
      text,
    ) ||
    /\b(?:don['’]?t|do\s+not|never)\s+(?:create|save|record|capture|make|generate)\b/i.test(text)
  ) {
    return false;
  }
  const zhVerb = /(?:保存|记录|沉淀|整理|总结|生成|创建|做成|提炼|捕获|写成|输出)/;
  const zhNoun = /(?:工作流|流程|过程|技能|skill|runbook|操作手册|playbook|sop|指南|步骤)/i;
  if (zhVerb.test(text) && zhNoun.test(text)) return true;
  if (/(?:工作流|流程|过程|步骤).{0,12}(?:记下来|记一下|保存|记录|沉淀|做成|整理成|整理为)/.test(text)) {
    return true;
  }
  const enVerb = /\b(?:capture|save|record|create|make|turn|convert|summari[sz]e|extract|document|write)\b/i;
  const enNoun = /\b(?:workflow|skill|runbook|playbook|sop|procedure|guide|checklist)\b/i;
  return enVerb.test(text) && enNoun.test(text);
}

function hasNoToolCallMarker(steps: TranscriptStep[], terminationReason?: string): boolean {
  if (typeof terminationReason === "string" && NO_TOOL_CALL_RE.test(terminationReason)) {
    return true;
  }
  return steps.some((step) => NO_TOOL_CALL_RE.test(`${step.type} ${step.source} ${step.status}`));
}

function isWorkflowResultStep(step: TranscriptStep): boolean {
  if (step.toolCalls.length > 0) return false;
  if (isUserInputStep(step) || NO_TOOL_CALL_RE.test(`${step.source} ${step.type}`)) return false;
  return (
    step.exitCode !== undefined ||
    isErrorStatus(step.status) ||
    isSuccessStatus(step.status) ||
    hasToolTypeMarker(step) ||
    STRONG_ERROR_RE.test(step.content)
  );
}

function collectWorkflowOps(steps: TranscriptStep[], toolEvents: ToolEventRecord[]): WorkflowOp[] {
  const ordered = [...steps].sort((a, b) => a.stepIndex - b.stepIndex);
  const eventsByStep = new Map<number, Array<{ event: ToolEventRecord; index: number }>>();
  for (let index = 0; index < toolEvents.length; index += 1) {
    const event = toolEvents[index];
    if (!event) continue;
    const stepIdx = Number.isFinite(event.stepIdx) ? Math.trunc(event.stepIdx) : 0;
    const list = eventsByStep.get(stepIdx) ?? [];
    list.push({ event, index });
    eventsByStep.set(stepIdx, list);
  }

  const ops: WorkflowOp[] = [];
  const usedEventIndices = new Set<number>();
  for (let i = 0; i < ordered.length; i += 1) {
    const step = ordered[i];
    if (!step || step.toolCalls.length === 0) continue;

    const next = ordered[i + 1];
    const resultStep =
      next && isWorkflowResultStep(next) && next.stepIndex - step.stepIndex <= 2 ? next : undefined;
    const events = eventsByStep.get(step.stepIndex) ?? [];

    for (const call of step.toolCalls) {
      const toolName = call.name.trim();
      const edit = isEditTool(toolName);
      const command = extractCommandFromToolCalls([call]);
      const commandTool = isCommandTool(toolName) || (command.length > 0 && !edit);
      if (!edit && !commandTool) continue;
      if (commandTool && isTrivialReadCommand(command)) continue;

      const isVerification = commandTool && VERIFY_COMMAND_RE.test(command);
      const target = extractTargetFromToolCalls([call]);
      const key = edit
        ? `edit:${compareToolName(toolName)}:${target || stableStringify(call.args)}`
        : `cmd:${normalizeCommand(command) || stableStringify(call.args ?? {})}`;

      let exitCode: number | undefined;
      let status = "";
      let content = "";
      let hasResult = false;
      let toolError: boolean | undefined;
      let toolSuccess: boolean | undefined;

      if (step.exitCode !== undefined || step.content.trim() || isErrorStatus(step.status) || isSuccessStatus(step.status)) {
        exitCode = step.exitCode;
        status = step.status;
        content = step.content;
        hasResult = step.exitCode !== undefined || step.content.trim().length > 0 || isErrorStatus(step.status) || isSuccessStatus(step.status);
      }
      if (resultStep) {
        if (resultStep.exitCode !== undefined) exitCode = resultStep.exitCode;
        if (resultStep.status) status = resultStep.status;
        if (resultStep.content.trim()) content = `${content}\n${resultStep.content}`.trim();
        hasResult = true;
        if (isErrorStatus(resultStep.status)) toolError = true;
        if (isSuccessStatus(resultStep.status)) toolSuccess = true;
      }
      for (const entry of events) {
        const event = entry.event;
        usedEventIndices.add(entry.index);
        hasResult = true;
        if (event.isError) {
          toolError = true;
          if (event.errorSnippet) content = `${content}\n${event.errorSnippet}`.trim();
        } else {
          toolSuccess = true;
        }
      }

      const statusErr = isErrorStatus(status);
      const exitNonZero = exitCode !== undefined && exitCode !== 0;
      const contentErr = hasResult && STRONG_ERROR_RE.test(content);
      let failed = false;
      if (toolError === true) failed = true;
      else if (exitNonZero || statusErr) failed = true;
      else if (exitCode === 0) failed = false;
      else if (toolSuccess === true && !statusErr) failed = false;
      else if (contentErr) failed = true;

      const passing =
        !failed &&
        hasResult &&
        (exitCode === 0 ||
          toolSuccess === true ||
          (exitCode === undefined && !statusErr && (isSuccessStatus(status) || content.trim().length > 0)));

      ops.push({
        stepIndex: step.stepIndex,
        key,
        toolName: redactSecrets(toolName),
        command: redactSecrets(command),
        isEdit: edit,
        isCommand: commandTool,
        isVerification,
        passing,
        hasResult,
        target: redactSecrets(target),
      });
    }
  }

  for (let index = 0; index < toolEvents.length; index += 1) {
    if (usedEventIndices.has(index)) continue;
    const event = toolEvents[index];
    if (!event) continue;
    const stepIdx = Number.isFinite(event.stepIdx) ? Math.trunc(event.stepIdx) : 0;
    const toolName = (event.toolName || "").trim();
    const edit = isEditTool(toolName);
    const command = (event.commandSummary || "").trim();
    const commandTool = isCommandTool(toolName) || (command.length > 0 && !edit);
    if (!edit && !commandTool) continue;
    if (commandTool && isTrivialReadCommand(command)) continue;
    const isVerification = commandTool && VERIFY_COMMAND_RE.test(command);
    const key = edit
      ? `edit:${compareToolName(toolName)}:${command || `event:${event.id ?? index}`}`
      : `cmd:${normalizeCommand(command) || `event:${event.id ?? index}`}`;
    const failed = event.isError;
    ops.push({
      stepIndex: stepIdx,
      key,
      toolName: redactSecrets(toolName),
      command: redactSecrets(command),
      isEdit: edit,
      isCommand: commandTool,
      isVerification,
      passing: !failed,
      hasResult: true,
      target: redactSecrets(edit ? command : ""),
    });
  }
  ops.sort((a, b) => a.stepIndex - b.stepIndex);
  return ops;
}

function describeWorkflowOp(op: WorkflowOp): string {
  if (op.isEdit) {
    return truncateText(
      `Edit ${op.target ? redactedCompact(op.target, 90) : "files"} via ${op.toolName || "edit"}`,
      180,
    );
  }
  return truncateText(
    `${op.isVerification ? "Verify" : "Run"}: ${redactedCompact(op.command || op.toolName, 140)}`,
    180,
  );
}

function detectMultiStepWorkflows(input: SniffSignalsInput): SniffedSignal[] {
  const steps = input.steps ?? [];
  if (!hasNoToolCallMarker(steps, input.terminationReason)) return [];

  const userInputs = collectUserInputs(input);
  const captureSource = userInputs.find((source) => isExplicitCaptureRequest(source.text));
  const requestedCapture = captureSource !== undefined;

  const allOps = collectWorkflowOps(steps, input.toolEvents ?? []);
  if (allOps.length === 0) return [];

  const distinctKeys = new Set(allOps.map((op) => op.key));
  const lastOp = allOps[allOps.length - 1];
  const lastVerification = lastOp?.isVerification === true;
  const endsWithPassingVerify = lastVerification && lastOp?.passing === true;
  const structuredWorkflow = distinctKeys.size >= 4 && endsWithPassingVerify;
  if (!structuredWorkflow && !requestedCapture) return [];

  const displayOps = allOps.slice(0, 12);
  const verifyOp = [...allOps].reverse().find((op) => op.isVerification) ?? lastOp;
  const requestedPreview = captureSource
    ? redactedCompact(captureSource.text, 160)
    : "";

  let confidence = 0.68;
  if (requestedCapture) {
    confidence = 0.74 + Math.min(allOps.length, 4) * 0.03;
  } else {
    confidence = 0.68 + Math.min(distinctKeys.size, 8) * 0.02;
  }
  if (endsWithPassingVerify) confidence += 0.04;
  confidence = Math.min(0.94, Number(confidence.toFixed(2)));

  const verifyCommand = verifyOp?.command || verifyOp?.toolName || "";
  const titleSubject = verifyCommand
    ? redactedCompact(verifyCommand, 72)
    : requestedCapture && requestedPreview
      ? requestedPreview
      : describeWorkflowOp(allOps[0] as WorkflowOp);
  const title = truncateText(`Workflow: ${titleSubject}`, 110);

  const problemSummary = requestedCapture
    ? truncateText(
        `User requested capturing this workflow ("${requestedPreview}") with ${allOps.length} recorded edit/command steps.`,
        400,
      )
    : truncateText(
        `Reusable ${allOps.length}-step workflow (${distinctKeys.size} distinct edit/command/verify steps) ending in a passing verification command.`,
        400,
      );

  const resolutionSummary = endsWithPassingVerify
    ? truncateText(
        `Follow the ${allOps.length} ordered steps; verified by passing command "${redactedCompact(verifyCommand, 120)}".`,
        400,
      )
    : truncateText(
        `Follow the ${allOps.length} ordered steps captured from the session.`,
        400,
      );

  return [
    {
      signalType: "multi_step_workflow",
      confidence,
      title,
      problemSummary,
      errorSignature: "",
      resolutionSummary,
      steps: displayOps.map((op) => describeWorkflowOp(op)),
      evidence: {
        signal: "multi_step_workflow",
        trigger: requestedCapture ? "explicit_request" : "verified_workflow",
        requestedCapture,
        userRequestPreview: requestedPreview,
        operationCount: allOps.length,
        distinctOperationCount: distinctKeys.size,
        verifyCommand: redactedCompact(verifyCommand, 160),
        verifyStepIndex: verifyOp?.stepIndex ?? null,
        endsWithPassingVerify,
        stepIndices: displayOps.map((op) => op.stepIndex),
      },
    },
  ];
}

/* -------------------------------------------------------------------------- */
/* Public entry                                                                */
/* -------------------------------------------------------------------------- */

function normalizeTranscriptSteps(rawSteps: unknown): TranscriptStep[] {
  if (!Array.isArray(rawSteps)) return [];
  const normalized: TranscriptStep[] = [];
  rawSteps.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") return;
    const record = raw as Record<string, unknown>;
    const stepIndex =
      typeof record.stepIndex === "number" && Number.isFinite(record.stepIndex)
        ? record.stepIndex
        : index;
    const toolCalls: TranscriptStep["toolCalls"] = [];
    if (Array.isArray(record.toolCalls)) {
      for (const entry of record.toolCalls) {
        if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name.trim()) continue;
        toolCalls.push({ name: entry.name, args: isRecord(entry.args) ? entry.args : {} });
      }
    }
    const step: TranscriptStep = {
      stepIndex,
      source: typeof record.source === "string" ? record.source : "",
      type: typeof record.type === "string" ? record.type : "",
      status: typeof record.status === "string" ? record.status : "",
      createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
      content: typeof record.content === "string" ? record.content : "",
      toolCalls,
      truncated: record.truncated === true,
    };
    if (typeof record.exitCode === "number" && Number.isFinite(record.exitCode)) {
      step.exitCode = record.exitCode;
    }
    normalized.push(step);
  });
  return normalized;
}

export function sniffSignals(input: SniffSignalsInput): SniffedSignal[] {
  if (!input || typeof input !== "object") return [];
  const steps = normalizeTranscriptSteps(input.steps);
  const toolEvents: ToolEventRecord[] = Array.isArray(input.toolEvents)
    ? input.toolEvents
        .filter((event) => isRecord(event))
        .map((event) => event as unknown as ToolEventRecord)
    : [];
  const normalizedInput: SniffSignalsInput = {
    steps,
    toolEvents,
    terminationReason: input.terminationReason,
    lastUserInput: input.lastUserInput,
  };

  const signals: SniffedSignal[] = [];
  try {
    const ops = buildTimelineOps(steps, toolEvents);
    signals.push(...detectErrorFixLoops(ops));
  } catch {
    // Heuristics are best-effort and must never break hook processing.
  }
  try {
    signals.push(...detectUserCorrections(normalizedInput));
  } catch {
    // Ignore detector failures.
  }
  try {
    signals.push(...detectMultiStepWorkflows(normalizedInput));
  } catch {
    // Ignore detector failures.
  }

  return signals
    .filter((signal) => Number.isFinite(signal.confidence) && signal.confidence >= MIN_CONFIDENCE)
    .map((signal) => ({
      ...signal,
      confidence: Math.min(0.99, Math.max(0, signal.confidence)),
    }))
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, MAX_CANDIDATES_PER_SESSION);
}
