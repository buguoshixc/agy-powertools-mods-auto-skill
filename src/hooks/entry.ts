import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Keep this module dependency-free apart from Node built-ins: hooks must stay < 20ms.
const PLUGIN_ID = "agy-powertools-mods-auto-skill";
const MAX_COMMAND_SUMMARY_CHARS = 400;
const MAX_ERROR_CHARS = 600;
const MAX_USER_INPUT_CHARS = 1200;

type HookEventType = "PostToolUse" | "Stop";

interface CompactSpoolEvent {
  eventType: HookEventType;
  ts: string;
  conversationId: string;
  workspacePaths: string[];
  cwd: string;
  transcriptPath: string;
  lastUserInput?: string;
  toolName?: string;
  toolCallId?: string;
  stepIdx?: number;
  commandSummary?: string;
  error?: string;
  terminationReason?: string;
  fullyIdle?: boolean;
}

export interface HookResult {
  output: string;
  spooled: boolean;
}

export interface HandleHookOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
}

const SPOOL_WORTHY_TOOLS = new Set([
  "run_command",
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "call_mcp_tool",
]);

const SUMMARY_ARG_KEYS = [
  "CommandLine",
  "commandLine",
  "command_line",
  "commandline",
  "command",
  "Command",
  "cmd",
  "script",
  "filePath",
  "file_path",
  "TargetFile",
  "targetFile",
  "AbsolutePath",
  "absolutePath",
  "Path",
  "path",
  "Query",
  "query",
  "Pattern",
  "pattern",
  "ToolName",
  "toolName",
  "ServerName",
  "serverName",
  "Method",
  "method",
  "Url",
  "url",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return value.slice(0, maxChars);
}

function normalizeEventType(value: unknown): HookEventType | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (key === "posttooluse") return "PostToolUse";
  if (key === "stop") return "Stop";
  return null;
}

function resolveDataDir(opts?: HandleHookOptions): string {
  const env = opts?.env ?? process.env;
  const fromEnv = typeof env.PLUGIN_DATA === "string" ? env.PLUGIN_DATA.trim() : "";
  if (fromEnv) return resolve(fromEnv);

  const homeOverride = typeof opts?.home === "string" ? opts.home.trim() : "";
  if (homeOverride) return join(resolve(homeOverride), ".gemini", "antigravity", "plugin_data", PLUGIN_ID);

  const envHome =
    (typeof env.USERPROFILE === "string" && env.USERPROFILE.trim()) ||
    (typeof env.HOME === "string" && env.HOME.trim()) ||
    "";
  const home = envHome || homedir() || ".";
  return join(resolve(home), ".gemini", "antigravity", "plugin_data", PLUGIN_ID);
}

function normalizeWorkspacePaths(value: unknown): string[] {
  if (Array.isArray(value)) {
    const paths: string[] = [];
    for (const entry of value) {
      if (typeof entry !== "string") continue;
      const path = entry.trim();
      if (path) paths.push(path);
    }
    return paths;
  }
  return typeof value === "string" && value.trim() ? [value.trim()] : [];
}

function normalizeStepIdx(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return undefined;
}

function summarizeArgValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((entry) => summarizeArgValue(entry))
      .filter(Boolean)
      .join(" ");
  }
  if (isRecord(value)) {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return "";
}

function summarizeToolCall(toolCall: Record<string, unknown> | undefined): string {
  if (!toolCall) return "";
  const args = toolCall.arguments ?? toolCall.args ?? toolCall.input ?? toolCall.parameters;
  if (isRecord(args)) {
    for (const key of SUMMARY_ARG_KEYS) {
      if (key in args) {
        const summary = summarizeArgValue(args[key]);
        if (summary) return summary;
      }
    }
    try {
      const serialized = JSON.stringify(args);
      if (serialized && serialized !== "{}") return serialized;
    } catch {
      // Fall through to the flat summary fields below.
    }
  } else if (typeof args === "string" && args.trim()) {
    return args.trim();
  }
  for (const key of ["summary", "commandSummary", "description", "name"]) {
    const summary = trimmedString(toolCall[key]);
    if (summary && key !== "name") return summary;
  }
  return trimmedString(toolCall.name);
}

function shouldSpoolPostToolUse(toolName: string, error: string): boolean {
  if (error.length > 0) return true;
  const normalized = toolName.trim().toLowerCase();
  if (!normalized) return false;
  if (SPOOL_WORTHY_TOOLS.has(normalized)) return true;
  return /(?:command|edit|write)/.test(normalized);
}

function isDirectExecution(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const entryPath = realpathSync(fileURLToPath(import.meta.url));
    let invokedPath: string;
    try {
      invokedPath = realpathSync(argv1);
    } catch {
      invokedPath = resolve(argv1);
    }
    if (process.platform === "win32") {
      return entryPath.toLowerCase() === invokedPath.toLowerCase();
    }
    return entryPath === invokedPath;
  } catch {
    return false;
  }
}

export function handleHookPayload(
  rawStdin: string,
  eventArg?: string,
  opts?: HandleHookOptions,
): HookResult {
  const failOpen: HookResult = { output: "{}", spooled: false };
  try {
    const raw = typeof rawStdin === "string" ? rawStdin.trim() : "";
    if (!raw) return failOpen;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return failOpen;
    }
    if (!isRecord(parsed)) return failOpen;

    const eventType =
      normalizeEventType(parsed.hookEventName) ?? normalizeEventType(eventArg);
    if (!eventType) return failOpen;

    const cwd = trimmedString(parsed.cwd);
    const transcriptPath = trimmedString(parsed.transcriptPath);
    const conversationId = trimmedString(parsed.conversationId);
    const workspacePaths = normalizeWorkspacePaths(parsed.workspacePaths);
    const rawUserInput = trimmedString(parsed.lastUserInput);
    const lastUserInput = rawUserInput
      ? truncate(rawUserInput, MAX_USER_INPUT_CHARS)
      : "";
    const toolCall = isRecord(parsed.toolCall) ? parsed.toolCall : undefined;
    const toolName =
      trimmedString(toolCall?.name) || trimmedString(parsed.toolName);
    const toolCallId =
      trimmedString(toolCall?.id) ||
      trimmedString(toolCall?.toolCallId) ||
      trimmedString(parsed.toolCallId);
    const error = truncate(trimmedString(parsed.error), MAX_ERROR_CHARS);

    const base: CompactSpoolEvent = {
      eventType,
      ts: new Date().toISOString(),
      conversationId,
      workspacePaths,
      cwd,
      transcriptPath,
    };

    let event: CompactSpoolEvent;
    if (eventType === "Stop") {
      event = base;
      if (lastUserInput) event.lastUserInput = lastUserInput;
      const terminationReason = trimmedString(parsed.terminationReason);
      if (terminationReason) event.terminationReason = terminationReason;
      if (typeof parsed.fullyIdle === "boolean") event.fullyIdle = parsed.fullyIdle;
    } else {
      if (!shouldSpoolPostToolUse(toolName, error)) return failOpen;
      event = base;
      if (lastUserInput) event.lastUserInput = lastUserInput;
      if (toolName) event.toolName = toolName;
      if (toolCallId) event.toolCallId = toolCallId;
      const stepIdx = normalizeStepIdx(parsed.stepIdx);
      if (stepIdx !== undefined) event.stepIdx = stepIdx;
      const rawSummary =
        summarizeToolCall(toolCall) || trimmedString(parsed.commandSummary);
      if (rawSummary) {
        event.commandSummary = truncate(rawSummary, MAX_COMMAND_SUMMARY_CHARS);
      }
      if (error) event.error = error;
    }

    const dataDir = resolveDataDir(opts);
    const spoolPath = join(dataDir, "spool", "events.jsonl");
    mkdirSync(dirname(spoolPath), { recursive: true });
    appendFileSync(spoolPath, `${JSON.stringify(event)}\n`, "utf8");
    return { output: "{}", spooled: true };
  } catch {
    return failOpen;
  }
}

function runCliEntry(): void {
  let output = "{}";
  try {
    let rawStdin = "";
    try {
      rawStdin = readFileSync(0, "utf8");
    } catch {
      rawStdin = "";
    }
    const result = handleHookPayload(rawStdin, process.argv[2]);
    output = result.output || "{}";
  } catch {
    output = "{}";
  }
  try {
    writeSync(1, output);
  } catch {
    try {
      process.stdout.write(output);
    } catch {
      // Fail-open: never crash a hook invocation.
    }
  }
  process.exit(0);
}

if (isDirectExecution()) {
  runCliEntry();
}
