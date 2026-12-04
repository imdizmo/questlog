/** Line and word diffs for the text history (the History tab and the MCP tool get_card_version). */

export interface DiffOp { op: 'same' | 'del' | 'add'; text: string }

// ponytail: an LCS table over the part between the common ends; past this many cells that part is one removal plus
// one addition. Myers' algorithm if texts that differ in thousands of lines need a fine diff.
const MAX_CELLS = 1_000_000;

export function diffTokens(a: string[], b: string[]): DiffOp[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const n = endA - start, m = endB - start;
  const out: DiffOp[] = a.slice(0, start).map((text) => ({ op: 'same', text }));
  if (n * m > MAX_CELLS) {
    for (let i = start; i < endA; i++) out.push({ op: 'del', text: a[i] });
    for (let j = start; j < endB; j++) out.push({ op: 'add', text: b[j] });
  } else {
    // lcs[i*w+j]: length of the longest common subsequence of a[start+i..] and b[start+j..].
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = a[start + i] === b[start + j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) { out.push({ op: 'same', text: a[start + i] }); i++; j++; }
      else if (i < n && (j === m || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) out.push({ op: 'del', text: a[start + i++] });
      else out.push({ op: 'add', text: b[start + j++] });
    }
  }
  for (let i = endA; i < a.length; i++) out.push({ op: 'same', text: a[i] });
  return out;
}

export const diffLines = (before: string, after: string): DiffOp[] => diffTokens(before.split('\n'), after.split('\n'));

const words = (s: string): string[] => s.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
/** Word-level diff of two lines. */
export const diffWords = (before: string, after: string): DiffOp[] => diffTokens(words(before), words(after));

export interface DiffHunk { beforeLine: number; afterLine: number; ops: DiffOp[] }

/** The changed stretches of a line diff, each with `context` unchanged lines around it (1-based start lines). */
export function diffHunks(before: string, after: string, context = 2): DiffHunk[] {
  const ops = diffLines(before, after);
  // Kept: every changed line and the `context` lines on each side of it. A hunk is a run of kept lines.
  const keep = new Uint8Array(ops.length);
  ops.forEach((o, i) => { if (o.op !== 'same') keep.fill(1, Math.max(0, i - context), i + context + 1); });
  const hunks: DiffHunk[] = [];
  let aLine = 1, bLine = 1;
  ops.forEach((o, i) => {
    if (keep[i]) {
      if (i === 0 || !keep[i - 1]) hunks.push({ beforeLine: aLine, afterLine: bLine, ops: [] });
      hunks[hunks.length - 1].ops.push(o);
    }
    if (o.op !== 'add') aLine++;
    if (o.op !== 'del') bLine++;
  });
  return hunks;
}

/** A unified-style diff: "@@ -line +line @@" per hunk, then lines starting with " ", "-" or "+". Empty when nothing changed. */
export function unifiedDiff(before: string, after: string, context = 2): string {
  return diffHunks(before, after, context)
    .map((h) => [`@@ -${h.beforeLine} +${h.afterLine} @@`, ...h.ops.map((o) => (o.op === 'same' ? ' ' : o.op === 'del' ? '-' : '+') + o.text)].join('\n'))
    .join('\n');
}
