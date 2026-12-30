import { createHash } from "node:crypto";
import { slugify } from "../shared/paths.js";
import { redactSecrets } from "../shared/redact.js";
import type { CandidateInput, LessonTier } from "../shared/types.js";
import type { SniffedSignal } from "./heuristics.js";

const SHORT_CONSTRAINT_MAX_CHARS = 600;
const DEFAULT_CANDIDATE_TITLE_MAX_CHARS = 76;
const TITLE_PREFIX_RE = /^((?:User correction|Fix|Workflow)\s*:\s*)/i;
const REDACTED_TOKEN = "[REDACTED]";
const STACK_FRAME_RE = /(?:^|\n)\s*at\s+[^\n]+(?:\([^)]*:\d+:\d+\)|[^\s():]+:\d+:\d+)/;
const TRACEBACK_RE = /Traceback \(most recent call last\)/;
const ENV_PITFALL_RE =
  /(?:environment|\benv\b|\bPATH\b|ENOENT|EACCES|EPERM|permission denied|version|cache|proxy|\bport\b|windows|macos|linux|shell|环境|版本|缓存|权限|代理|端口|路径)/i;

export interface ClassifyOptions {
  repoId: string;
  conversationId: string;
  existingOccurrenceCount?: number;
}

function cleanInline(text: string | undefined, fallback: string): string {
  if (typeof text !== "string") return fallback;
  const cleaned = redactSecrets(text).replace(/\s+/g, " ").trim();
  return cleaned || fallback;
}

interface TextSpan {
  start: number;
  end: number;
}

function findRedactedSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const index = text.indexOf(REDACTED_TOKEN, cursor);
    if (index < 0) break;
    spans.push({ start: index, end: index + REDACTED_TOKEN.length });
    cursor = index + REDACTED_TOKEN.length;
  }
  return spans;
}

function isInsideSpan(index: number, spans: readonly TextSpan[]): boolean {
  for (const span of spans) {
    if (index > span.start && index < span.end) return true;
  }
  return false;
}

function clampCutIndex(text: string, index: number, spans: readonly TextSpan[]): number {
  let cut = Math.max(0, Math.min(text.length, index));
  for (const span of spans) {
    if (cut > span.start && cut < span.end) {
      cut = span.start;
      break;
    }
  }
  if (cut > 0 && cut < text.length) {
    const prevCode = text.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return cut;
}

function findFirstSentenceEnd(body: string, spans: readonly TextSpan[]): number {
  const minClauseLen = 12;
  for (let i = minClauseLen; i < body.length; i += 1) {
    if (isInsideSpan(i, spans)) continue;
    const ch = body[i]!;
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；") {
      return i;
    }
    if (
      (ch === "." || ch === "!" || ch === "?" || ch === ";") &&
      i + 1 < body.length &&
      /\s/.test(body[i + 1]!)
    ) {
      return i;
    }
  }
  return -1;
}

function trimTrailingEdgePunctuation(value: string): string {
  return value.replace(/[\s,，、;；:：\-–—(（[【]+$/, "").trimEnd();
}

export function refineCandidateTitle(
  rawTitle: string | undefined,
  fallback: string,
  maxChars: number = DEFAULT_CANDIDATE_TITLE_MAX_CHARS,
): string {
  const limit = Number.isFinite(maxChars)
    ? Math.max(16, Math.floor(maxChars))
    : DEFAULT_CANDIDATE_TITLE_MAX_CHARS;
  const cleaned = cleanInline(rawTitle, fallback);
  const prefixMatch = TITLE_PREFIX_RE.exec(cleaned);
  let prefix = prefixMatch ? prefixMatch[1]! : "";
  let body = prefix ? cleaned.slice(prefix.length).trim() : cleaned;
  if (!body) {
    prefix = "";
    body = cleaned;
  }

  const bodySpans = findRedactedSpans(body);
  const firstEnd = findFirstSentenceEnd(body, bodySpans);
  if (firstEnd > 0) {
    const tail = body.slice(firstEnd + 1).trim();
    if (tail.length > 0) {
      body = body.slice(0, firstEnd).trim();
    }
  }

  const candidate = prefix ? `${prefix}${body}` : body;
  if (candidate.length <= limit) return candidate;

  const spans = findRedactedSpans(candidate);
  const target = clampCutIndex(candidate, limit - 1, spans);
  const minSentenceCut = Math.max(prefix.length + 12, Math.floor(limit * 0.45));
  const minClauseCut = Math.max(prefix.length + 12, Math.floor(limit * 0.55));
  const minSpaceCut = Math.max(prefix.length + 10, Math.floor(limit * 0.55));

  // 1. Prefer cutting cleanly at a sentence-ending punctuation mark.
  for (let i = Math.min(limit - 1, target); i >= minSentenceCut; i -= 1) {
    if (isInsideSpan(i, spans)) continue;
    const ch = candidate[i]!;
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；") {
      const sliced = candidate.slice(0, i).trimEnd();
      if (sliced.length >= minSentenceCut) return sliced;
    }
    if (
      (ch === "." || ch === "!" || ch === "?" || ch === ";") &&
      i + 1 < candidate.length &&
      /\s/.test(candidate[i + 1]!)
    ) {
      const sliced = candidate.slice(0, i).trimEnd();
      if (sliced.length >= minSentenceCut) return sliced;
    }
  }

  // 2. Next prefer cutting at a clause punctuation boundary.
  for (let i = target; i >= minClauseCut; i -= 1) {
    if (isInsideSpan(i, spans)) continue;
    const ch = candidate[i]!;
    if (ch === "，" || ch === "、" || ch === "：") {
      const sliced = trimTrailingEdgePunctuation(candidate.slice(0, i));
      if (sliced.length >= minClauseCut) return `${sliced}…`;
    }
    if ((ch === "," || ch === ":") && i + 1 < candidate.length && /\s/.test(candidate[i + 1]!)) {
      const sliced = trimTrailingEdgePunctuation(candidate.slice(0, i));
      if (sliced.length >= minClauseCut) return `${sliced}…`;
    }
  }

  // 3. Next prefer cutting at a whitespace boundary so English tokens are not split mid-word.
  for (let i = target; i >= minSpaceCut; i -= 1) {
    if (isInsideSpan(i, spans)) continue;
    if (/\s/.test(candidate[i]!)) {
      const sliced = trimTrailingEdgePunctuation(candidate.slice(0, i));
      if (sliced.length >= minSpaceCut) return `${sliced}…`;
    }
  }

  // 4. Fallback: cut safely at target without breaking [REDACTED] or surrogate pairs.
  const safeCut = target > 0 ? target : Math.max(1, limit - 1);
  const sliced = trimTrailingEdgePunctuation(candidate.slice(0, safeCut));
  return `${sliced || candidate.slice(0, safeCut)}…`;
}

function cleanBlock(text: string | undefined, fallback: string): string {
  if (typeof text !== "string") return fallback;
  const cleaned = redactSecrets(text)
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .trim();
  return cleaned || fallback;
}

function combinedSignalText(signal: SniffedSignal): string {
  return [
    signal.title ?? "",
    signal.problemSummary ?? "",
    signal.errorSignature ?? "",
    signal.resolutionSummary ?? "",
    ...(signal.steps ?? []),
  ].join("\n");
}

function hasLongStackTrace(signal: SniffedSignal): boolean {
  const combined = combinedSignalText(signal);
  if ((signal.errorSignature ?? "").length >= 200) return true;
  if (STACK_FRAME_RE.test(combined)) return true;
  if (TRACEBACK_RE.test(combined)) return true;
  const core = [signal.problemSummary ?? "", signal.errorSignature ?? ""].join("\n");
  return core.length >= SHORT_CONSTRAINT_MAX_CHARS;
}

function hasConcreteErrorSignature(signature: string | undefined): boolean {
  if (typeof signature !== "string") return false;
  const trimmed = signature.trim();
  if (trimmed.length < 6) return false;
  if (/^(?:command\s+)?failed with exit code \d+$/i.test(trimmed)) return false;
  const residual = trimmed
    .replace(
      /\b(?:error|failed|failure|command|tool|call|reported|an|with|exit|code|status|non-zero|nonzero)\b/gi,
      " ",
    )
    .replace(/[^A-Za-z0-9\u3400-\u9fff]+/g, "")
    .trim();
  return residual.length >= 3;
}

function isEnvironmentPitfall(signal: SniffedSignal): boolean {
  return ENV_PITFALL_RE.test(combinedSignalText(signal));
}

function recommendTier(signal: SniffedSignal, opts: ClassifyOptions): LessonTier {
  const combined = combinedSignalText(signal);
  const recordedLength =
    isRecord(signal.evidence) && typeof signal.evidence.messageLength === "number"
      ? signal.evidence.messageLength
      : undefined;
  const constraintLength =
    signal.signalType === "user_correction" &&
    recordedLength !== undefined &&
    Number.isFinite(recordedLength)
      ? recordedLength
      : combined.length;
  const shortConstraint = constraintLength < SHORT_CONSTRAINT_MAX_CHARS;
  const stepCount = Array.isArray(signal.steps) ? signal.steps.length : 0;
  const longStack = hasLongStackTrace(signal);
  const concreteError = hasConcreteErrorSignature(signal.errorSignature);
  const existingCount = opts.existingOccurrenceCount ?? 0;
  const recurring = Number.isFinite(existingCount) && existingCount >= 1;

  if (signal.signalType === "multi_step_workflow") return "skill";

  if (signal.signalType === "user_correction") {
    if (stepCount >= 3) return "skill";
    if (shortConstraint) return "rule";
    return "memory";
  }

  if (recurring && !longStack) return "rule";
  if (concreteError || isEnvironmentPitfall(signal)) return "memory";
  if (stepCount >= 3) return "skill";
  if (shortConstraint) return "rule";
  return "memory";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalForHash(value: string | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function computeFingerprint(signal: SniffedSignal): string {
  let material: string;
  if (signal.signalType === "error_fix_loop" && canonicalForHash(signal.errorSignature)) {
    material = ["error_fix_loop", canonicalForHash(signal.errorSignature)].join("\n");
  } else if (signal.signalType === "multi_step_workflow") {
    material = [
      "multi_step_workflow",
      canonicalForHash(signal.title),
      (signal.steps ?? []).map((step) => canonicalForHash(step)).join(" | "),
    ].join("\n");
  } else if (signal.signalType === "user_correction") {
    material = [
      "user_correction",
      canonicalForHash(signal.problemSummary || signal.title),
      canonicalForHash(signal.resolutionSummary),
    ].join("\n");
  } else {
    material = [
      signal.signalType,
      canonicalForHash(signal.errorSignature),
      canonicalForHash(signal.title),
      canonicalForHash(signal.problemSummary),
      canonicalForHash(signal.resolutionSummary),
    ].join("\n");
  }
  return createHash("sha256").update(material, "utf8").digest("hex").slice(0, 20);
}

function renderSignalSteps(signal: SniffedSignal): string[] {
  if (!Array.isArray(signal.steps)) return [];
  return signal.steps
    .map((step) => cleanBlock(step, ""))
    .filter((step) => step.length > 0);
}

export function renderRuleMarkdown(signal: SniffedSignal, _opts?: unknown): string {
  const title = refineCandidateTitle(signal.title, "Untitled rule");
  const problem = cleanBlock(signal.problemSummary, "See the recorded session evidence.");
  const resolution = cleanBlock(signal.resolutionSummary, "Apply the recorded fix.");
  const errorSignature = cleanInline(signal.errorSignature, "");
  const steps = renderSignalSteps(signal);

  const lines: string[] = [`# ${title}`, "", "## When", "", problem];
  if (errorSignature) {
    lines.push("", "## Error signature", "", `\`${errorSignature.replace(/`/g, "'")}\``);
  }
  lines.push("", "## Rule", "", resolution);
  if (steps.length > 0) {
    lines.push("", "## Steps", "");
    steps.forEach((step, index) => {
      lines.push(`${index + 1}. ${step}`);
    });
  }
  return `${lines.join("\n")}\n`;
}

export function renderSkillMarkdown(signal: SniffedSignal, _opts?: unknown): string {
  const title = refineCandidateTitle(signal.title, "Captured workflow");
  const description = refineCandidateTitle(signal.title, "Captured workflow");
  const problem = cleanBlock(signal.problemSummary, "See the recorded session evidence.");
  const resolution = cleanBlock(signal.resolutionSummary, "Follow the recorded workflow steps.");
  const errorSignature = cleanInline(signal.errorSignature, "");
  const steps = renderSignalSteps(signal);
  const slug = slugify(title);

  const lines: string[] = [
    "---",
    `name: ${slug}`,
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
    `# ${title}`,
    "",
    "## Problem",
    "",
    problem,
  ];
  if (errorSignature) {
    lines.push("", "## Error signature", "", `\`${errorSignature.replace(/`/g, "'")}\``);
  }
  lines.push("", "## Resolution", "", resolution, "", "## Workflow", "");
  if (steps.length > 0) {
    steps.forEach((step, index) => {
      lines.push(`${index + 1}. ${step}`);
    });
  } else {
    lines.push(`1. ${resolution}`);
  }
  return `${lines.join("\n")}\n`;
}

export function classifyAndDraft(
  signal: SniffedSignal,
  opts: ClassifyOptions,
): CandidateInput {
  const tier = recommendTier(signal, opts);
  const title = refineCandidateTitle(signal.title, "Untitled lesson");
  const problemSummary = cleanInline(signal.problemSummary, title).slice(0, 1200);
  const resolutionSummary = cleanInline(
    signal.resolutionSummary,
    "Apply the recorded approach.",
  ).slice(0, 1200);
  const errorSignature = cleanInline(signal.errorSignature, "").slice(0, 400);
  const confidence = Number.isFinite(signal.confidence)
    ? Math.min(1, Math.max(0, signal.confidence))
    : 0;
  const fingerprint = computeFingerprint(signal);
  const draftMarkdown =
    tier === "skill" ? renderSkillMarkdown(signal) : renderRuleMarkdown(signal);

  return {
    repoId: opts.repoId,
    conversationId: opts.conversationId,
    signalType: signal.signalType,
    recommendedTier: tier,
    confidence,
    fingerprint,
    title,
    problemSummary,
    errorSignature,
    resolutionSummary,
    draftMarkdown,
    evidence: { ...(signal.evidence ?? {}) },
  };
}
