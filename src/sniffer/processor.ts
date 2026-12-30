import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { MAX_CANDIDATES_PER_SESSION, TOOL_EVENT_RETENTION_DAYS } from "../shared/constants.js";
import { fileUriToPath, resolveSpoolPath } from "../shared/paths.js";
import { redactSecrets } from "../shared/redact.js";
import type { ToolEventRecord } from "../shared/types.js";
import type { AutoSkillRepository } from "../storage/repository.js";
import { classifyAndDraft } from "./classifier.js";
import { sniffSignals } from "./heuristics.js";
import { readTranscriptIncremental, type TranscriptStep } from "./transcript-reader.js";

const DEFAULT_MAX_LINES = 1000;
const MAX_SPOOL_BYTES = 5 * 1024 * 1024;
const MAX_TOOL_EVENTS_PER_CONVERSATION = 1000;

export interface DrainSpoolOptions {
  dataDir: string;
  repo: AutoSkillRepository;
  maxLines?: number;
}

export interface DrainSpoolResult {
  processedEvents: number;
  createdCandidates: number;
  mergedCandidates: number;
  suppressedCandidates: number;
}

export interface SpoolStatus {
  spoolPath: string;
  exists: boolean;
  fileSizeBytes: number;
  consumedBytes: number;
  pendingBytes: number;
  offsetUpdatedAt: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeMaxLines(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_LINES;
  return Math.max(0, Math.floor(value));
}

function normalizeTimestamp(value: unknown): string {
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
    return value.trim();
  }
  return new Date().toISOString();
}

function normalizeSpoolEventType(value: unknown): "PostToolUse" | "Stop" | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (key === "posttooluse") return "PostToolUse";
  if (key === "stop") return "Stop";
  return null;
}

function offsetFilePath(dataDir: string): string {
  return join(dataDir, "spool", "events.offset.json");
}

function readOffsetMetadata(offsetPath: string): { offset: number; updatedAt: string | null } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(offsetPath, "utf8"));
    if (typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0) {
      return { offset: Math.floor(parsed), updatedAt: null };
    }
    if (!isRecord(parsed)) return { offset: 0, updatedAt: null };
    const raw = parsed.byteOffset ?? parsed.offset ?? parsed.consumedBytes;
    const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    const offset = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    const updatedAt =
      typeof parsed.updatedAt === "string" && parsed.updatedAt.trim()
        ? parsed.updatedAt.trim()
        : null;
    return { offset, updatedAt };
  } catch {
    // Missing or malformed offset metadata means no bytes have been consumed yet.
  }
  return { offset: 0, updatedAt: null };
}

function readConsumedOffset(offsetPath: string): number {
  return readOffsetMetadata(offsetPath).offset;
}

export function getSpoolStatus(dataDir: string): SpoolStatus {
  const spoolPath = resolveSpoolPath(dataDir);
  const offsetPath = offsetFilePath(dataDir);
  let exists = false;
  let fileSizeBytes = 0;
  try {
    const stats = statSync(spoolPath);
    if (stats.isFile()) {
      exists = true;
      fileSizeBytes = Math.max(0, stats.size);
    }
  } catch {
    exists = false;
    fileSizeBytes = 0;
  }
  const meta = readOffsetMetadata(offsetPath);
  const consumedBytes = exists ? Math.min(meta.offset, fileSizeBytes) : 0;
  const pendingBytes = exists ? Math.max(0, fileSizeBytes - consumedBytes) : 0;
  return {
    spoolPath,
    exists,
    fileSizeBytes,
    consumedBytes,
    pendingBytes,
    offsetUpdatedAt: meta.updatedAt,
  };
}

function writeConsumedOffset(offsetPath: string, offset: number): void {
  const payload = JSON.stringify(
    {
      offset,
      byteOffset: offset,
      updatedAt: new Date().toISOString(),
    },
    null,
    2,
  );
  mkdirSync(dirname(offsetPath), { recursive: true });
  const tempPath = `${offsetPath}.${process.pid}.tmp`;
  try {
    writeFileSync(tempPath, payload, "utf8");
    try {
      renameSync(tempPath, offsetPath);
      return;
    } catch {
      // Fall through to a direct write when rename is not permitted.
    }
    writeFileSync(offsetPath, payload, "utf8");
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore leftover temp cleanup errors.
    }
  } catch {
    try {
      writeFileSync(offsetPath, payload, "utf8");
    } catch {
      // Offset tracking is best-effort; unread events will be retried next drain.
    }
  }
}

function readFileRange(path: string, start: number, maxBytes?: number): Buffer {
  const stats = statSync(path);
  if (!stats.isFile()) return Buffer.alloc(0);
  const available = stats.size - start;
  if (available <= 0) return Buffer.alloc(0);
  const toRead = maxBytes === undefined ? available : Math.min(available, maxBytes);
  if (toRead <= 0) return Buffer.alloc(0);
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(toRead);
    let total = 0;
    while (total < toRead) {
      const read = readSync(fd, buffer, total, toRead - total, start + total);
      if (read <= 0) break;
      total += read;
    }
    return total === toRead ? buffer : buffer.subarray(0, total);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors; read bytes are already captured.
    }
  }
}

function resolveTranscriptPath(raw: string, cwd: string, rootPath: string): string {
  if (!raw) return "";
  const local = /^file:/i.test(raw) ? fileUriToPath(raw) : raw;
  if (isAbsolute(local)) return local;
  const base = cwd || rootPath;
  return base ? resolve(base, local) : local;
}

function pruneToolEventsSafely(repo: AutoSkillRepository): void {
  try {
    repo.pruneToolEvents(TOOL_EVENT_RETENTION_DAYS);
  } catch {
    // Retention pruning must not abort spool draining.
  }
}

function processSpoolEvent(
  raw: Record<string, unknown>,
  repo: AutoSkillRepository,
  counters: DrainSpoolResult,
): void {
  const eventType = normalizeSpoolEventType(raw.eventType ?? raw.hookEventName);
  if (!eventType) return;

  const ts = normalizeTimestamp(raw.ts);
  const workspacePaths = Array.isArray(raw.workspacePaths)
    ? raw.workspacePaths
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
    : typeof raw.workspacePaths === "string" && raw.workspacePaths.trim()
      ? [raw.workspacePaths.trim()]
    : [];
  const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
  const rootPath = workspacePaths[0] ?? cwd;
  if (!rootPath) return;

  const conversationId =
    typeof raw.conversationId === "string" && raw.conversationId.trim()
      ? raw.conversationId.trim()
      : "unknown";
  const rawTranscriptPath =
    typeof raw.transcriptPath === "string" ? raw.transcriptPath.trim() : "";
  const transcriptPath = resolveTranscriptPath(rawTranscriptPath, cwd, rootPath);

  let repoId: string;
  try {
    repoId = repo.upsertRepo({ rootPath, lastSeenAt: ts }).repoId;
  } catch {
    return;
  }

  if (eventType === "PostToolUse") {
    const toolName =
      typeof raw.toolName === "string" && raw.toolName.trim()
        ? raw.toolName.trim().slice(0, 120)
        : "unknown";
    const stepIdx =
      typeof raw.stepIdx === "number" && Number.isFinite(raw.stepIdx)
        ? Math.trunc(raw.stepIdx)
        : typeof raw.stepIdx === "string" && raw.stepIdx.trim() && Number.isFinite(Number(raw.stepIdx))
          ? Math.trunc(Number(raw.stepIdx))
        : 0;
    const commandSummary = redactSecrets(
      typeof raw.commandSummary === "string" ? raw.commandSummary : "",
    ).slice(0, 400);
    const errorText = typeof raw.error === "string" ? raw.error.trim() : "";
    const errorSnippet = errorText ? redactSecrets(errorText).slice(0, 600) : "";
    repo.insertToolEvent({
      repoId,
      conversationId,
      stepIdx,
      toolName,
      commandSummary,
      isError: errorText.length > 0,
      errorSnippet,
      createdAt: ts,
    });
    counters.processedEvents += 1;
    return;
  }

  counters.processedEvents += 1;
  const lastUserInput =
    typeof raw.lastUserInput === "string" && raw.lastUserInput.trim()
      ? raw.lastUserInput.slice(0, 1200)
      : undefined;
  const terminationReason =
    typeof raw.terminationReason === "string" ? raw.terminationReason : undefined;

  let steps: TranscriptStep[] = [];
  let nextByteOffset: number | undefined;
  let lastStepIndex = -1;
  if (transcriptPath) {
    let cursor = null;
    try {
      cursor = repo.getCursor(conversationId, transcriptPath);
    } catch {
      cursor = null;
    }
    const fromOffset = cursor?.byteOffset ?? 0;
    const readResult = readTranscriptIncremental(transcriptPath, fromOffset);
    steps = readResult.steps;
    nextByteOffset = readResult.nextByteOffset;
    if (readResult.steps.length > 0) {
      lastStepIndex = readResult.lastStepIndex;
    } else if (!readResult.fileReset && cursor) {
      lastStepIndex = cursor.lastStepIndex;
    } else {
      lastStepIndex = -1;
    }
  }

  let toolEvents: ToolEventRecord[] = [];
  try {
    toolEvents = repo.listToolEvents({
      repoId,
      conversationId,
      limit: MAX_TOOL_EVENTS_PER_CONVERSATION,
    });
  } catch {
    toolEvents = [];
  }

  const signals = sniffSignals({
    steps,
    toolEvents,
    terminationReason,
    lastUserInput,
  });

  let sessionCandidateCount =
    conversationId !== "unknown"
      ? repo.countCandidatesByConversation(repoId, conversationId)
      : 0;

  for (const signal of signals) {
    let candidateInput = classifyAndDraft(signal, { repoId, conversationId });
    const existing = repo.findCandidateByFingerprint(repoId, candidateInput.fingerprint);
    if (existing) {
      candidateInput = classifyAndDraft(signal, {
        repoId,
        conversationId,
        existingOccurrenceCount: existing.occurrenceCount,
      });
    } else if (
      conversationId !== "unknown" &&
      sessionCandidateCount >= MAX_CANDIDATES_PER_SESSION
    ) {
      // Respect the per-session candidate cap across multiple Stop turns in the same conversation.
      counters.suppressedCandidates += 1;
      continue;
    }
    const result = repo.upsertCandidate(candidateInput);
    if (result.created) {
      counters.createdCandidates += 1;
      sessionCandidateCount += 1;
    } else if (result.suppressed) counters.suppressedCandidates += 1;
    else counters.mergedCandidates += 1;
  }

  if (transcriptPath && nextByteOffset !== undefined) {
    repo.upsertCursor({
      conversationId,
      transcriptPath,
      byteOffset: nextByteOffset,
      lastStepIndex,
      updatedAt: ts,
    });
  }
}

export function drainSpool(opts: DrainSpoolOptions): DrainSpoolResult {
  const counters: DrainSpoolResult = {
    processedEvents: 0,
    createdCandidates: 0,
    mergedCandidates: 0,
    suppressedCandidates: 0,
  };
  const { dataDir, repo } = opts;
  const spoolPath = resolveSpoolPath(dataDir);
  const offsetPath = offsetFilePath(dataDir);
  const maxLines = normalizeMaxLines(opts.maxLines);

  let fileSize: number;
  try {
    const stats = statSync(spoolPath);
    if (!stats.isFile()) {
      pruneToolEventsSafely(repo);
      return counters;
    }
    fileSize = stats.size;
  } catch {
    pruneToolEventsSafely(repo);
    return counters;
  }

  const loadedOffset = readConsumedOffset(offsetPath);
  let consumedOffset = loadedOffset;
  let offsetDirty = false;
  if (consumedOffset > fileSize) {
    consumedOffset = 0;
    offsetDirty = true;
  }

  let buffer: Buffer = Buffer.alloc(0);
  if (fileSize > consumedOffset) {
    try {
      buffer = readFileRange(spoolPath, consumedOffset);
    } catch {
      buffer = Buffer.alloc(0);
    }
  }

  let position = 0;
  let linesHandled = 0;
  let newOffset = consumedOffset;
  while (position < buffer.length && linesHandled < maxLines) {
    const newlineIndex = buffer.indexOf(0x0a, position);
    if (newlineIndex < 0) break; // Incomplete trailing line; leave it for the next drain.

    const lineText = buffer
      .subarray(position, newlineIndex)
      .toString("utf8")
      .replace(/\r$/, "")
      .trim();
    let lineConsumed = true;
    if (lineText) {
      let parsed: unknown;
      let parsedOk = true;
      try {
        parsed = JSON.parse(lineText);
      } catch {
        parsedOk = false;
      }
      if (parsedOk && isRecord(parsed)) {
        try {
          processSpoolEvent(parsed, repo, counters);
        } catch {
          // Keep this line unconsumed so a transient DB failure can be retried.
          lineConsumed = false;
        }
      }
    }
    if (!lineConsumed) break;

    position = newlineIndex + 1;
    newOffset = consumedOffset + position;
    linesHandled += 1;
  }

  if (newOffset !== loadedOffset || offsetDirty) {
    writeConsumedOffset(offsetPath, newOffset);
    offsetDirty = false;
  }
  consumedOffset = newOffset;

  try {
    const currentStats = statSync(spoolPath);
    if (currentStats.size < consumedOffset) {
      // The spool was truncated or replaced externally; restart from the beginning.
      consumedOffset = 0;
      writeConsumedOffset(offsetPath, 0);
    } else if (currentStats.size > MAX_SPOOL_BYTES && consumedOffset === currentStats.size) {
      // Compact only when the spool is oversized and every byte was consumed.
      const probe = readFileRange(spoolPath, consumedOffset, 1);
      if (probe.length === 0) {
        truncateSync(spoolPath, 0);
        consumedOffset = 0;
        writeConsumedOffset(offsetPath, 0);
      }
    }
  } catch {
    // Compaction is opportunistic; ignore errors and continue.
  }

  pruneToolEventsSafely(repo);
  return counters;
}
