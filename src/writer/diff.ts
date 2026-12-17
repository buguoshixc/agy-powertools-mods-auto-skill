export interface UnifiedDiffOptions {
  filePath?: string;
  contextLines?: number;
}

type DiffOpType = " " | "-" | "+";

interface DiffOp {
  type: DiffOpType;
  line: string;
}

const DEFAULT_CONTEXT_LINES = 3;
const MAX_LCS_CELLS = 25_000_000;

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized) return [];
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function appendFallbackDiff(ops: DiffOp[], oldLines: string[], newLines: string[]): void {
  for (const line of oldLines) ops.push({ type: "-", line });
  for (const line of newLines) ops.push({ type: "+", line });
}

function buildDiffOps(oldLines: string[], newLines: string[]): DiffOp[] {
  const oldCount = oldLines.length;
  const newCount = newLines.length;
  let prefix = 0;
  while (prefix < oldCount && prefix < newCount && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let oldEnd = oldCount;
  let newEnd = newCount;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: " ", line: oldLines[i]! });
  }

  const oldMiddle = oldLines.slice(prefix, oldEnd);
  const newMiddle = newLines.slice(prefix, newEnd);
  const n = oldMiddle.length;
  const m = newMiddle.length;

  if (n > 0 && m > 0) {
    if (n * m > MAX_LCS_CELLS) {
      // Avoid pathological memory use on very large unrelated inputs while still emitting a valid diff.
      appendFallbackDiff(ops, oldMiddle, newMiddle);
    } else {
      const width = m + 1;
      const dp = new Int32Array((n + 1) * width);
      for (let i = n - 1; i >= 0; i -= 1) {
        const row = i * width;
        const nextRow = (i + 1) * width;
        for (let j = m - 1; j >= 0; j -= 1) {
          if (oldMiddle[i] === newMiddle[j]) {
            dp[row + j] = dp[nextRow + j + 1]! + 1;
          } else {
            const skipOld = dp[nextRow + j]!;
            const skipNew = dp[row + j + 1]!;
            dp[row + j] = skipOld >= skipNew ? skipOld : skipNew;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (oldMiddle[i] === newMiddle[j]) {
          ops.push({ type: " ", line: oldMiddle[i]! });
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
          ops.push({ type: "-", line: oldMiddle[i]! });
          i += 1;
        } else {
          ops.push({ type: "+", line: newMiddle[j]! });
          j += 1;
        }
      }
      while (i < n) {
        ops.push({ type: "-", line: oldMiddle[i]! });
        i += 1;
      }
      while (j < m) {
        ops.push({ type: "+", line: newMiddle[j]! });
        j += 1;
      }
    }
  } else {
    appendFallbackDiff(ops, oldMiddle, newMiddle);
  }

  for (let i = oldEnd; i < oldCount; i += 1) {
    ops.push({ type: " ", line: oldLines[i]! });
  }
  return ops;
}

function countLines(ops: DiffOp[], start: number, end: number): { oldCount: number; newCount: number } {
  let oldCount = 0;
  let newCount = 0;
  for (let i = start; i < end; i += 1) {
    const type = ops[i]!.type;
    if (type !== "+") oldCount += 1;
    if (type !== "-") newCount += 1;
  }
  return { oldCount, newCount };
}

function buildHunkLines(ops: DiffOp[], contextLines: number): string[] {
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.type !== " ") changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const ranges: Array<{ start: number; end: number }> = [];
  let rangeStart = Math.max(0, changeIndices[0]! - contextLines);
  let rangeEnd = Math.min(ops.length, changeIndices[0]! + contextLines + 1);
  for (let k = 1; k < changeIndices.length; k += 1) {
    const changeIndex = changeIndices[k]!;
    const nextStart = Math.max(0, changeIndex - contextLines);
    const nextEnd = Math.min(ops.length, changeIndex + contextLines + 1);
    if (nextStart <= rangeEnd) {
      rangeEnd = Math.max(rangeEnd, nextEnd);
    } else {
      ranges.push({ start: rangeStart, end: rangeEnd });
      rangeStart = nextStart;
      rangeEnd = nextEnd;
    }
  }
  ranges.push({ start: rangeStart, end: rangeEnd });

  const lines: string[] = [];
  for (const range of ranges) {
    const before = countLines(ops, 0, range.start);
    const inside = countLines(ops, range.start, range.end);
    const oldStart = inside.oldCount === 0 ? before.oldCount : before.oldCount + 1;
    const newStart = inside.newCount === 0 ? before.newCount : before.newCount + 1;
    lines.push(`@@ -${oldStart},${inside.oldCount} +${newStart},${inside.newCount} @@`);
    for (let i = range.start; i < range.end; i += 1) {
      const op = ops[i]!;
      lines.push(`${op.type}${op.line}`);
    }
  }
  return lines;
}

/**
 * Generates a line-level unified diff using LCS alignment.
 * Returns an empty string when both inputs are identical.
 */
export function createUnifiedDiff(
  oldText: string,
  newText: string,
  opts: UnifiedDiffOptions = {},
): string {
  if (oldText === newText) return "";
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  if (
    oldLines.length === newLines.length &&
    oldLines.every((line, index) => line === newLines[index])
  ) {
    return "";
  }

  const ops = buildDiffOps(oldLines, newLines);
  const contextLines =
    opts.contextLines === undefined
      ? DEFAULT_CONTEXT_LINES
      : Number.isFinite(opts.contextLines)
        ? Math.max(0, Math.floor(opts.contextLines))
        : DEFAULT_CONTEXT_LINES;
  const hunkLines = buildHunkLines(ops, contextLines);
  if (hunkLines.length === 0) return "";

  const filePath = (opts.filePath ?? "file").replace(/\\/g, "/").replace(/^\.\//, "");
  return [`--- a/${filePath}`, `+++ b/${filePath}`, ...hunkLines].join("\n") + "\n";
}
