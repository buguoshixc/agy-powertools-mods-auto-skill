import { closeSync, openSync, readSync, statSync } from "node:fs";

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

export interface TranscriptStep {
  stepIndex: number;
  source: string;
  type: string;
  status: string;
  createdAt: string;
  content: string;
  exitCode?: number;
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
  truncated: boolean;
}

export interface ReadTranscriptResult {
  steps: TranscriptStep[];
  nextByteOffset: number;
  lastStepIndex: number;
  fileReset: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickString(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return "";
}

function pickNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function toContentString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const entry of value) {
      const text = toContentString(entry);
      if (text) parts.push(text);
    }
    return parts.join("\n");
  }
  if (isRecord(value)) {
    for (const key of ["text", "content", "message", "output", "result"]) {
      if (key in value) {
        const text = toContentString(value[key]);
        if (text) return text;
      }
    }
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return "";
}

function pickContent(record: Record<string, unknown>): string {
  const keys = [
    "content",
    "text",
    "message",
    "output",
    "result",
    "response",
    "error",
    "errorMessage",
    "error_message",
    "errorSnippet",
    "error_snippet",
  ] as const;
  const parts: string[] = [];
  for (const key of keys) {
    if (!(key in record)) continue;
    const value = record[key];
    if (value === undefined || value === null) continue;
    const text = toContentString(value);
    if (!text) continue;
    if (!parts.some((existing) => existing.includes(text))) {
      parts.push(text);
    }
    if (key === "content" || key === "text") {
      // Still scan error fields so an explicit error message is never lost.
      continue;
    }
  }
  return parts.join("\n");
}

function normalizeArgs(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Non-JSON argument strings are ignored rather than breaking the step.
    }
  }
  return {};
}

function extractToolCalls(record: Record<string, unknown>): TranscriptStep["toolCalls"] {
  const raw = record.toolCalls ?? record.tool_calls ?? record.toolCall ?? record.tool_call;
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const result: TranscriptStep["toolCalls"] = [];
  for (const entry of list) {
    if (typeof entry === "string") {
      const name = entry.trim();
      if (name) result.push({ name, args: {} });
      continue;
    }
    if (!isRecord(entry)) continue;
    const fn = isRecord(entry.function) ? entry.function : undefined;
    const name =
      pickString(entry, ["name", "toolName", "tool_name", "tool"]) ||
      (fn ? pickString(fn, ["name"]) : "");
    if (!name) continue;
    const argsRaw =
      entry.args ??
      entry.arguments ??
      entry.input ??
      entry.parameters ??
      entry.params ??
      fn?.arguments ??
      fn?.args;
    result.push({ name, args: normalizeArgs(argsRaw) });
  }
  return result;
}

function extractExitCode(record: Record<string, unknown>): number | undefined {
  const direct = pickNumber(record, [
    "exitCode",
    "exit_code",
    "returnCode",
    "return_code",
    "statusCode",
    "status_code",
  ]);
  if (direct !== undefined) return direct;
  for (const key of ["toolResult", "tool_result", "result", "toolResponse", "tool_response"]) {
    const nested = record[key];
    if (isRecord(nested)) {
      const nestedCode = pickNumber(nested, [
        "exitCode",
        "exit_code",
        "returnCode",
        "return_code",
        "statusCode",
        "status_code",
      ]);
      if (nestedCode !== undefined) return nestedCode;
    }
  }
  return undefined;
}

function extractCreatedAt(record: Record<string, unknown>): string {
  const text = pickString(record, [
    "createdAt",
    "created_at",
    "timestamp",
    "ts",
    "time",
    "created",
  ]);
  if (text) return text;
  const numeric = pickNumber(record, ["createdAt", "created_at", "timestamp", "ts", "time"]);
  if (numeric !== undefined) {
    const date = new Date(numeric);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return "";
}

function normalizeStep(record: Record<string, unknown>, fallbackStepIndex: number): TranscriptStep {
  const explicitIndex = pickNumber(record, [
    "stepIndex",
    "step_index",
    "stepIdx",
    "step_idx",
  ]);
  const stepIndex =
    explicitIndex !== undefined ? Math.trunc(explicitIndex) : fallbackStepIndex;

  let source = pickString(record, ["source", "stepSource", "step_source", "role", "author"]);
  let type = pickString(record, ["type", "stepType", "step_type", "eventType", "event_type", "kind"]);
  if (!source && type) source = type;
  if (!type && source) type = source;

  const status = pickString(record, ["status", "state"]);
  const createdAt = extractCreatedAt(record);
  const content = pickContent(record);
  const exitCode = extractExitCode(record);
  const toolCalls = extractToolCalls(record);
  const truncated = record.truncated === true || record.isTruncated === true;

  const step: TranscriptStep = {
    stepIndex,
    source,
    type,
    status,
    createdAt,
    content,
    toolCalls,
    truncated,
  };
  if (exitCode !== undefined) step.exitCode = exitCode;
  return step;
}

function emptyResult(nextByteOffset: number, fileReset: boolean): ReadTranscriptResult {
  return { steps: [], nextByteOffset, lastStepIndex: -1, fileReset };
}

export function readTranscriptIncremental(
  transcriptPath: string,
  fromByteOffset = 0,
  opts?: { maxBytes?: number },
): ReadTranscriptResult {
  const requestedOffset =
    typeof fromByteOffset === "number" && Number.isFinite(fromByteOffset)
      ? Math.max(0, Math.trunc(fromByteOffset))
      : 0;

  let size: number;
  try {
    const stats = statSync(transcriptPath);
    if (!stats.isFile()) return emptyResult(0, requestedOffset > 0);
    size = stats.size;
  } catch {
    return emptyResult(0, requestedOffset > 0);
  }

  let fileReset = false;
  let startOffset = requestedOffset;
  if (size < requestedOffset) {
    fileReset = true;
    startOffset = 0;
  }
  if (size === startOffset) return emptyResult(startOffset, fileReset);

  const rawMaxBytes = opts?.maxBytes;
  const maxBytes =
    typeof rawMaxBytes === "number" && Number.isFinite(rawMaxBytes)
      ? Math.max(0, Math.floor(rawMaxBytes))
      : DEFAULT_MAX_BYTES;
  const bytesToRead = Math.min(size - startOffset, maxBytes);
  if (bytesToRead <= 0) return emptyResult(startOffset, fileReset);

  let fd: number | undefined;
  let buffer: Buffer;
  try {
    fd = openSync(transcriptPath, "r");
    const allocated = Buffer.allocUnsafe(bytesToRead);
    let total = 0;
    while (total < bytesToRead) {
      const read = readSync(fd, allocated, total, bytesToRead - total, startOffset + total);
      if (read <= 0) break;
      total += read;
    }
    buffer = total === bytesToRead ? allocated : allocated.subarray(0, total);
  } catch {
    return emptyResult(startOffset, fileReset);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors; the read result is already determined.
      }
    }
  }

  if (buffer.length === 0) return emptyResult(startOffset, fileReset);

  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline < 0) {
    // Only a partial trailing line is present; rewind so it is parsed once complete.
    return emptyResult(startOffset, fileReset);
  }

  const completeText = buffer.subarray(0, lastNewline + 1).toString("utf8");
  const nextByteOffset = startOffset + lastNewline + 1;
  const steps: TranscriptStep[] = [];
  let lastStepIndex = -1;
  let fallbackIndex = -1;

  for (const rawLine of completeText.split("\n")) {
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Malformed JSONL lines are skipped but still consumed.
      continue;
    }
    if (!isRecord(parsed)) continue;
    const step = normalizeStep(parsed, fallbackIndex + 1);
    steps.push(step);
    fallbackIndex = Math.max(fallbackIndex, step.stepIndex);
    if (step.stepIndex > lastStepIndex) lastStepIndex = step.stepIndex;
  }

  return { steps, nextByteOffset, lastStepIndex, fileReset };
}
