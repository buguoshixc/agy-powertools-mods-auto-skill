import type { LessonRecord } from "./types.js";

export const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const MIXED_TOKEN_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+|[^\s\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\p{P}\p{S}]+/gu;
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g;

const EN_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "your",
  "have",
  "will",
  "when",
  "then",
  "not",
  "are",
  "was",
  "has",
  "had",
  "been",
  "were",
  "can",
  "use",
  "using",
  "used",
  "only",
  "file",
  "files",
]);

export function containsCjk(text: string): boolean {
  return CJK_CHAR_RE.test(text);
}

/**
 * Tokenize a query while splitting boundaries between CJK runs and Latin/ASCII
 * alphanumeric runs (e.g. "Windows卸载占用" -> ["Windows", "卸载占用"]).
 */
export function tokenizeMixedQuery(query: string, maxTokens = 16): string[] {
  if (typeof query !== "string" || !query.trim()) return [];
  const matches = query.match(MIXED_TOKEN_RE);
  if (!matches) return [];
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const raw of matches) {
    const token = raw.trim();
    if (!token) continue;
    // Strip any leftover non-letter/non-number characters just in case.
    const cleaned = token.replace(/[^\p{L}\p{N}]+/gu, "");
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(cleaned);
    if (tokens.length >= maxTokens) break;
  }
  return tokens;
}

/**
 * Extract deduplicated CJK bigrams (2-grams) from text.
 * Single-character CJK runs are retained as 1-grams so short queries still match.
 */
export function extractCjkBigrams(text: string, maxBigrams = 64): string[] {
  if (typeof text !== "string" || !text) return [];
  const runs = text.match(CJK_RUN_RE);
  if (!runs) return [];
  const bigrams: string[] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    if (run.length === 1) {
      if (!seen.has(run)) {
        seen.add(run);
        bigrams.push(run);
        if (bigrams.length >= maxBigrams) return bigrams;
      }
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const gram = run.slice(i, i + 2);
      if (seen.has(gram)) continue;
      seen.add(gram);
      bigrams.push(gram);
      if (bigrams.length >= maxBigrams) return bigrams;
    }
  }
  return bigrams;
}

/**
 * Build a local TF feature vector combining normalized Latin/digit tokens and CJK bigrams.
 */
export function extractFeatureVector(text: string): Map<string, number> {
  const vector = new Map<string, number>();
  if (typeof text !== "string" || !text.trim()) return vector;

  const matches = text.match(MIXED_TOKEN_RE);
  if (!matches) return vector;

  for (const raw of matches) {
    if (containsCjk(raw)) {
      if (raw.length === 1) {
        vector.set(raw, (vector.get(raw) ?? 0) + 1);
      } else {
        for (let i = 0; i < raw.length - 1; i += 1) {
          const gram = raw.slice(i, i + 2);
          vector.set(gram, (vector.get(gram) ?? 0) + 1);
        }
      }
    } else {
      const word = raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
      if (word.length < 2 || EN_STOP_WORDS.has(word)) continue;
      vector.set(word, (vector.get(word) ?? 0) + 1);
    }
  }
  return vector;
}

export function computeCosineSimilarity(
  a: ReadonlyMap<string, number>,
  b: ReadonlyMap<string, number>,
): number {
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const value of a.values()) normA += value * value;
  for (const value of b.values()) normB += value * value;
  if (normA === 0 || normB === 0) return 0;

  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const [term, weight] of smaller.entries()) {
    const other = larger.get(term);
    if (other !== undefined) dot += weight * other;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function computeTextSimilarity(a: string, b: string): number {
  return computeCosineSimilarity(extractFeatureVector(a), extractFeatureVector(b));
}

export interface SimilarityQueryInput {
  title?: string;
  problem?: string;
  solution?: string;
  errorSignature?: string;
  tags?: string[];
}

export interface LessonSimilarityScore {
  similarity: number;
  reason: "error_signature" | "similar_text";
}

function normalizeComparable(value: string | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function computeLessonSimilarity(
  query: SimilarityQueryInput,
  lesson: Pick<LessonRecord, "title" | "problem" | "solution" | "errorSignature" | "tags">,
): LessonSimilarityScore {
  const qSig = normalizeComparable(query.errorSignature);
  const lSig = normalizeComparable(lesson.errorSignature);
  const sigExact = qSig.length >= 8 && lSig.length >= 8 && qSig === lSig;

  const qTitle = query.title ?? "";
  const lTitle = lesson.title ?? "";
  const titleSim = qTitle && lTitle ? computeTextSimilarity(qTitle, lTitle) : 0;

  const qFull = [
    query.title ?? "",
    query.problem ?? "",
    query.errorSignature ?? "",
    query.solution ?? "",
    ...(query.tags ?? []),
  ].join("\n");
  const lFull = [
    lesson.title,
    lesson.problem,
    lesson.errorSignature,
    lesson.solution,
    ...lesson.tags,
  ].join("\n");
  const fullSim = computeTextSimilarity(qFull, lFull);

  const blended = titleSim > 0 ? 0.45 * titleSim + 0.55 * fullSim : fullSim;
  if (sigExact) {
    return {
      similarity: Math.min(1, Number(Math.max(blended, 0.85).toFixed(4))),
      reason: "error_signature",
    };
  }
  return {
    similarity: Math.min(1, Number(blended.toFixed(4))),
    reason: "similar_text",
  };
}
