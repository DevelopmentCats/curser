/**
 * Unified-diff and search/replace patch engine.
 *
 * `applyPatch(original, patch)` accepts a patch that is either:
 *  - unified-diff text (`---`/`+++` headers plus `@@ -a,b +c,d @@` hunks), or
 *  - an array of search/replace hunks from ../edit.ts.
 *
 * Unified hunks are validated strictly: the context/removed lines must match
 * the original exactly (after newline normalization), and hunk ranges must be
 * consistent. Any mismatch yields status 'not_found' and the original text
 * unchanged — nothing is written.
 *
 * CRLF handling: input is normalized to LF for matching, then rejoined with
 * the dominant newline style of the original text.
 */

import { applyHunks, type ApplyResult, type ApplyStatus, type EditHunk } from '../edit.ts';

export interface UnifiedHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly UnifiedHunkLine[];
}

export interface UnifiedHunkLine {
  readonly kind: 'context' | 'add' | 'remove';
  readonly text: string;
}

export interface ParsedUnifiedDiff {
  readonly oldPath: string | null;
  readonly newPath: string | null;
  readonly hunks: readonly UnifiedHunk[];
}

export function parseUnifiedDiff(patch: string): ParsedUnifiedDiff {
  const lines = patch.split('\n');
  // A trailing newline produces a final empty element; it is not a diff line.
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  let oldPath: string | null = null;
  let newPath: string | null = null;
  const hunks: UnifiedHunk[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.startsWith('--- ')) {
      oldPath = line.slice(4).trim();
      index += 1;
      continue;
    }
    if (line.startsWith('+++ ')) {
      newPath = line.slice(4).trim();
      index += 1;
      continue;
    }
    const header = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
    if (header) {
      const oldStart = Number(header[1]);
      const oldLines = header[2] === undefined ? 1 : Number(header[2]);
      const newStart = Number(header[3]);
      const newLines = header[4] === undefined ? 1 : Number(header[4]);
      if (!Number.isFinite(oldStart) || !Number.isFinite(newStart) || oldStart < 0 || newStart < 0) {
        throw new Error(`invalid hunk header: ${line}`);
      }
      index += 1;
      const hunkLines: UnifiedHunkLine[] = [];
      while (index < lines.length) {
        const body = lines[index] ?? '';
        if (body.startsWith('@@') || body.startsWith('--- ') || body.startsWith('+++ ')) {
          break;
        }
        if (body.startsWith('\\')) {
          // "\ No newline at end of file" marker — skip.
          index += 1;
          continue;
        }
        const marker = body[0];
        if (marker === ' ') {
          hunkLines.push({ kind: 'context', text: body.slice(1) });
        } else if (marker === '+') {
          hunkLines.push({ kind: 'add', text: body.slice(1) });
        } else if (marker === '-') {
          hunkLines.push({ kind: 'remove', text: body.slice(1) });
        } else if (body === '') {
          // Tolerate unprefixed empty lines as empty context.
          hunkLines.push({ kind: 'context', text: '' });
        } else {
          throw new Error(`malformed hunk line: ${body}`);
        }
        index += 1;
      }
      const counts = countHunkLines(hunkLines);
      if (counts.remove + counts.context !== oldLines || counts.add + counts.context !== newLines) {
        throw new Error(`hunk header counts do not match hunk body: ${line}`);
      }
      hunks.push({ oldStart, oldLines, newStart, newLines, lines: hunkLines });
      continue;
    }
    index += 1;
  }
  if (hunks.length === 0) {
    throw new Error('patch contains no hunks');
  }
  return { oldPath, newPath, hunks };
}

function countHunkLines(lines: readonly UnifiedHunkLine[]): { add: number; remove: number; context: number } {
  let add = 0;
  let remove = 0;
  let context = 0;
  for (const line of lines) {
    if (line.kind === 'add') add += 1;
    else if (line.kind === 'remove') remove += 1;
    else context += 1;
  }
  return { add, remove, context };
}

type NewlineStyle = '\n' | '\r\n';

function dominantNewline(text: string): NewlineStyle {
  const crlf = text.split('\r\n').length - 1;
  const lfOnly = (text.replace(/\r\n/g, '').split('\n').length - 1);
  return crlf > lfOnly ? '\r\n' : '\n';
}

function normalizeToLf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function splitLines(text: string): string[] {
  if (text === '') {
    return [];
  }
  const lines = text.split('\n');
  // A trailing newline yields a final empty element which is not a real line.
  if (text.endsWith('\n')) {
    lines.pop();
  }
  return lines;
}

function joinLines(lines: readonly string[], trailingNewline: boolean, style: NewlineStyle): string {
  const body = lines.join(style);
  return trailingNewline ? body + style : body;
}

export function applyUnifiedDiff(original: string, patch: string): ApplyResult {
  const style = dominantNewline(original);
  const normalized = normalizeToLf(original);
  const hadTrailingNewline = normalized.endsWith('\n');
  const originalLines = splitLines(normalized);

  let parsed: ParsedUnifiedDiff;
  try {
    parsed = parseUnifiedDiff(normalizeToLf(patch));
  } catch {
    return { contents: original, status: 'not_found', matchCount: 0 };
  }

  // Apply hunks from the bottom up so earlier offsets stay valid.
  const ordered = [...parsed.hunks].sort((a, b) => b.oldStart - a.oldStart);
  const working = [...originalLines];
  let matchCount = 0;

  for (const hunk of ordered) {
    // For a pure insertion (oldLines === 0) the unified header refers to the
    // line *after* which content is inserted, so don't subtract one.
    const contextOrRemove = hunk.lines.filter(l => l.kind !== 'add').length;
    const start = contextOrRemove === 0 ? hunk.oldStart : Math.max(hunk.oldStart - 1, 0);
    const removeCount = hunk.lines.filter(l => l.kind === 'remove').length;
    const contextCount = hunk.lines.filter(l => l.kind === 'context').length;
    const take = removeCount + contextCount;
    if (start + take > working.length) {
      return { contents: original, status: 'not_found', matchCount: 0 };
    }
    // Validate context and removed lines against the original slice.
    let offset = start;
    for (const line of hunk.lines) {
      if (line.kind === 'add') {
        continue;
      }
      const current = working[offset];
      if (current !== line.text) {
        return { contents: original, status: 'not_found', matchCount: 0 };
      }
      offset += 1;
    }
    // Replacement: emit context lines merged with additions, in order.
    const replacement: string[] = [];
    for (const line of hunk.lines) {
      if (line.kind === 'remove') {
        continue;
      }
      replacement.push(line.text);
    }
    working.splice(start, take, ...replacement);
    matchCount += 1;
  }

  const joined = joinLines(working, hadTrailingNewline, style);
  return { contents: joined, status: 'applied', matchCount };
}

function isEditHunkArray(patch: readonly EditHunk[] | string): patch is readonly EditHunk[] {
  return Array.isArray(patch);
}

export class PatchEngine {
  /**
   * Applies either a unified-diff string or an array of search/replace hunks.
   * Search/replace hunks reuse applyHunks (including its fuzzy fallback).
   */
  applyPatch(original: string, patch: string | readonly EditHunk[]): ApplyResult {
    if (isEditHunkArray(patch)) {
      return applyHunks(original, patch);
    }
    return applyUnifiedDiff(original, patch);
  }
}

export type { ApplyResult, ApplyStatus, EditHunk };
