/**
 * Search-and-replace edit parser with exact and fuzzy application.
 *
 * v0.1 deliberately avoids embeddings or apply-models. This layer only
 * handles a single marker-delimited block per edit.
 */

export interface EditHunk {
  readonly search: string;
  readonly replace: string;
}

export type ApplyStatus = 'applied' | 'fuzzy' | 'not_found' | 'ambiguous' | 'no_op';

export interface ApplyResult {
  readonly contents: string;
  readonly status: ApplyStatus;
  readonly matchCount: number;
}

const SEARCH_MARKER = '<<<<<<< SEARCH';
const SEPARATOR_MARKER = '=======';
const REPLACE_MARKER = '>>>>>>> REPLACE';

export function parseEditBlocks(text: string): EditHunk[] {
  const hunks: EditHunk[] = [];
  let index = 0;
  while (true) {
    const start = text.indexOf(SEARCH_MARKER, index);
    if (start === -1) {
      break;
    }
    const searchStart = start + SEARCH_MARKER.length;
    const separator = text.indexOf(SEPARATOR_MARKER, searchStart);
    if (separator === -1) {
      break;
    }
    const replaceStart = separator + SEPARATOR_MARKER.length;
    const end = text.indexOf(REPLACE_MARKER, replaceStart);
    if (end === -1) {
      break;
    }
    hunks.push({
      search: trimEdges(text.slice(searchStart, separator)),
      replace: trimEdges(text.slice(replaceStart, end)),
    });
    index = end + REPLACE_MARKER.length;
  }
  return hunks;
}

export function applyHunks(original: string, hunks: readonly EditHunk[]): ApplyResult {
  if (hunks.length === 0) {
    return { contents: original, status: 'no_op', matchCount: 0 };
  }

  let result = original;
  let applied = 0;
  let sawNotFound = false;
  let sawAmbiguous = false;
  let usedFuzzy = false;

  for (const hunk of hunks) {
    if (hunk.search === hunk.replace) {
      applied += 1;
      continue;
    }
    const exact = countOccurrences(result, hunk.search);
    if (exact >= 1) {
      result = result.split(hunk.search).join(hunk.replace);
      applied += 1;
      if (exact > 1) {
        sawAmbiguous = true;
      }
      continue;
    }
    const fuzzy = fuzzyFind(result, hunk.search);
    if (fuzzy) {
      result = applyLineRange(result, fuzzy.startLine, fuzzy.endLine, hunk.replace);
      usedFuzzy = true;
      applied += 1;
      continue;
    }
    sawNotFound = true;
  }

  if (applied === 0) {
    return { contents: original, status: 'not_found', matchCount: 0 };
  }
  if (sawNotFound) {
    return { contents: result, status: 'not_found', matchCount: applied };
  }
  if (sawAmbiguous) {
    return { contents: result, status: 'ambiguous', matchCount: applied };
  }
  if (usedFuzzy) {
    return { contents: result, status: 'fuzzy', matchCount: applied };
  }
  return { contents: result, status: 'applied', matchCount: applied };
}

function trimEdges(text: string): string {
  return text.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') {
    return 0;
  }
  let count = 0;
  let at = 0;
  while (true) {
    const found = haystack.indexOf(needle, at);
    if (found === -1) {
      return count;
    }
    count += 1;
    at = found + needle.length;
  }
}

interface LineRange {
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * Fuzzy match ignoring leading/trailing whitespace per line and blank lines
 * inside the needle. Returns a 0-based inclusive line range or null.
 */
function fuzzyFind(haystack: string, needle: string): LineRange | null {
  const compactNeedleLines = needle
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  if (compactNeedleLines.length === 0) {
    return null;
  }

  const haystackLines = haystack.split('\n');
  for (let start = 0; start < haystackLines.length; start += 1) {
    let needleIndex = 0;
    let end = start;
    while (end < haystackLines.length && needleIndex < compactNeedleLines.length) {
      const line = (haystackLines[end] ?? '').trim();
      if (line === '') {
        end += 1;
        continue;
      }
      if (line !== compactNeedleLines[needleIndex]) {
        break;
      }
      needleIndex += 1;
      end += 1;
    }
    if (needleIndex === compactNeedleLines.length) {
      return { startLine: start, endLine: end - 1 };
    }
  }
  return null;
}

function applyLineRange(original: string, startLine: number, endLine: number, replacement: string): string {
  const lines = original.split('\n');
  lines.splice(startLine, endLine - startLine + 1, ...replacement.split('\n'));
  return lines.join('\n');
}
