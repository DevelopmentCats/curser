/**
 * Line-based diff engine for Curser Studio. Implemented from scratch; no
 * external diff libraries. Comparisons are exact and whitespace-sensitive.
 */

export interface DiffOp {
  readonly type: 'equal' | 'delete' | 'insert';
  readonly line: string;
}

const CONTEXT_LINES = 3;
const LCS_CELL_BUDGET = 4_000_000;

/**
 * Returns the operation stream that transforms `original` into `proposed`.
 * Lines are compared exactly (including leading/trailing whitespace).
 */
export function computeLineDiff(original: string, proposed: string): DiffOp[] {
  const a = original.split('\n');
  const b = proposed.split('\n');

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: DiffOp[] = [];
  for (let index = 0; index < prefix; index += 1) {
    ops.push({ type: 'equal', line: a[index] as string });
  }
  ops.push(
    ...lcsOps(
      a.slice(prefix, a.length - suffix),
      b.slice(prefix, b.length - suffix),
    ),
  );
  for (let index = a.length - suffix; index < a.length; index += 1) {
    ops.push({ type: 'equal', line: a[index] as string });
  }
  return ops;
}

/**
 * Renders a unified-style diff. Every line is prefixed with ' ', '-' or '+';
 * line contents are preserved verbatim so whitespace-only changes show up.
 */
export function renderUnifiedDiff(
  relativeFile: string,
  original: string,
  proposed: string,
): string {
  const ops = computeLineDiff(original, proposed);
  const out: string[] = [`--- a/${relativeFile}`, `+++ b/${relativeFile}`];

  const changeIndices: number[] = [];
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index]?.type !== 'equal') {
      changeIndices.push(index);
    }
  }
  if (changeIndices.length === 0) {
    return `${out.join('\n')}\n`;
  }

  // Cluster changes that are close enough to share context, then emit hunks.
  const clusters: Array<{ first: number; last: number }> = [];
  for (const index of changeIndices) {
    const last = clusters[clusters.length - 1];
    if (last && index - last.last <= CONTEXT_LINES * 2 + 1) {
      clusters[clusters.length - 1] = { first: last.first, last: index };
    } else {
      clusters.push({ first: index, last: index });
    }
  }

  // Track 0-based line counters while walking the op stream per hunk.
  let oldLine = 0;
  let newLine = 0;
  let cursor = 0;
  for (const cluster of clusters) {
    const rangeFirst = Math.max(0, cluster.first - CONTEXT_LINES);
    const rangeLast = Math.min(ops.length - 1, cluster.last + CONTEXT_LINES);
    while (cursor < rangeFirst) {
      const op = ops[cursor];
      if (op) {
        if (op.type === 'equal' || op.type === 'delete') {
          oldLine += 1;
        }
        if (op.type === 'equal' || op.type === 'insert') {
          newLine += 1;
        }
      }
      cursor += 1;
    }
    const oldStart = oldLine + 1;
    const newStart = newLine + 1;
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let index = rangeFirst; index <= rangeLast; index += 1) {
      const op = ops[index];
      if (!op) {
        continue;
      }
      body.push(formatOp(op));
      if (op.type === 'equal') {
        oldCount += 1;
        newCount += 1;
        oldLine += 1;
        newLine += 1;
      } else if (op.type === 'delete') {
        oldCount += 1;
        oldLine += 1;
      } else {
        newCount += 1;
        newLine += 1;
      }
    }
    cursor = rangeLast + 1;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }

  return `${out.join('\n')}\n`;
}

function formatOp(op: DiffOp): string {
  switch (op.type) {
    case 'equal':
      return ` ${op.line}`;
    case 'delete':
      return `-${op.line}`;
    case 'insert':
      return `+${op.line}`;
  }
}

/**
 * Classic LCS via dynamic programming. Falls back to a whole-block
 * replacement when the token budget would be exceeded.
 */
function lcsOps(midA: readonly string[], midB: readonly string[]): DiffOp[] {
  const m = midA.length;
  const n = midB.length;
  if (m === 0) {
    return midB.map(line => ({ type: 'insert' as const, line }));
  }
  if (n === 0) {
    return midA.map(line => ({ type: 'delete' as const, line }));
  }
  if ((m + 1) * (n + 1) > LCS_CELL_BUDGET) {
    return [
      ...midA.map(line => ({ type: 'delete' as const, line })),
      ...midB.map(line => ({ type: 'insert' as const, line })),
    ];
  }

  const width = n + 1;
  const table = new Int32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      const here = i * width + j;
      if (midA[i] === midB[j]) {
        table[here] = (table[(i + 1) * width + (j + 1)] ?? 0) + 1;
      } else {
        const down = table[(i + 1) * width + j] ?? 0;
        const right = table[i * width + (j + 1)] ?? 0;
        table[here] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    const aLine = midA[i] as string;
    const bLine = midB[j] as string;
    if (aLine === bLine) {
      ops.push({ type: 'equal', line: aLine });
      i += 1;
      j += 1;
      continue;
    }
    const down = table[(i + 1) * width + j] ?? 0;
    const right = table[i * width + (j + 1)] ?? 0;
    if (down >= right) {
      ops.push({ type: 'delete', line: aLine });
      i += 1;
    } else {
      ops.push({ type: 'insert', line: bLine });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: 'delete', line: midA[i] as string });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'insert', line: midB[j] as string });
    j += 1;
  }
  return ops;
}
