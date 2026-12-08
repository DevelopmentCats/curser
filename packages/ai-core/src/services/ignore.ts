/**
 * .curserignore parsing and matching — dependency-free gitignore-lite.
 *
 * Supported subset (case-sensitive, POSIX workspace-relative paths only):
 *   - Blank / whitespace-only lines and lines starting with '#' are skipped.
 *   - A single leading '!' marks a negation rule; the rest of the line is the
 *     pattern. '!!' is not supported: a line whose pattern would itself start
 *     with '!' is skipped as invalid.
 *   - A trailing '/' makes the rule directory-only: the directory itself and
 *     every file beneath it is ignored when the directory segments match.
 *   - A leading '/' anchors the rule against the full relPath.
 *   - Any other pattern containing '/' is likewise anchored against the full
 *     relPath. A pattern with no '/' (other than a trailing '/') matches any
 *     segment sequence at any depth.
 *   - Segment globs: '*' matches any run of non-slash characters, '?' matches
 *     exactly one non-slash character. '**' is treated as two adjacent '*'
 *     (i.e. equivalent to '*'); there are no recursive quantifiers.
 *   - Negation is last-match-wins: once any rule matches, the final matching
 *     rule decides ignored vs. not-ignored.
 *   - directoryOnly rules also match when their segments are consumed by a
 *     prefix of the relPath (the matched prefix is the ancestor directory).
 *
 * Not supported (documented, intentionally):
 *   - Character classes ('[...]') and escape sequences: brackets are treated
 *     as literal characters.
 *   - Trailing-space handling: lines are not trimmed beyond the
 *     whitespace-only check; trailing spaces in a pattern are literal.
 *   - Lines longer than MAX_IGNORE_LINE_BYTES (512 bytes, UTF-8) are skipped
 *     entirely. At most MAX_SEGMENTS (32) segments per pattern.
 *   - Middle slashes with empty segments ('a//b'), '.', '..' segments,
 *     leading '/' combined with nothing else, and other malformed lines are
 *     skipped as invalid.
 *
 * Directory pruning caveat: walkers that prune ignored directories never look
 * inside them, so a later '!' negation rule cannot re-include a path whose
 * ancestor directory was ignored. Negation only works among paths the walker
 * actually inspects (or when negation targets a non-ancestor itself).
 *
 * Matching is performed without regular expressions: relPaths are split on
 * '/' and compared segment-wise with a two-pointer wildcard matcher.
 *
 * Case-sensitive. Dependency-free: node:fs only.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface CurserIgnore {
  /** relPath must be a POSIX workspace-relative path (no leading /, no empty/dot/dotdot segments, not absolute). Throws TypeError on invalid input. */
  readonly isIgnored: (relPath: string, isDirectory?: boolean) => boolean;
}

export interface IgnoreRule {
  readonly negation: boolean;
  readonly directoryOnly: boolean;
  readonly anchored: boolean;
  readonly segments: readonly string[];
}

export const CURSERIGNORE_RELATIVE_PATH = '.curserignore';
export const MAX_IGNORE_LINE_BYTES = 512;
const MAX_SEGMENTS = 32;

function splitRelPath(relPath: string): string[] {
  return relPath.split('/');
}

export function isValidIgnoreRelPath(relPath: string): boolean {
  if (typeof relPath !== 'string') return false;
  if (relPath.length === 0) return false;
  if (relPath.startsWith('/')) return false;
  // Reject Windows-style absolute paths (drive letters and UNC) as well.
  if (/^[A-Za-z]:[\\/]/.test(relPath) || relPath.startsWith('\\\\')) return false;
  if (path.isAbsolute(relPath)) return false;
  const segments = splitRelPath(relPath);
  for (const segment of segments) {
    if (segment.length === 0) return false;
    if (segment === '.' || segment === '..') return false;
  }
  return true;
}

/** Two-pointer wildcard matcher for a single segment. '*' and '?' only. */
function matchSegment(pattern: string, segment: string): boolean {
  let p = 0;
  let s = 0;
  let starP = -1;
  let starS = 0;
  while (s < segment.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === segment[s])) {
      p += 1;
      s += 1;
      continue;
    }
    if (p < pattern.length && pattern[p] === '*') {
      starP = p;
      starS = s;
      p += 1;
      continue;
    }
    if (starP !== -1) {
      p = starP + 1;
      starS += 1;
      s = starS;
      continue;
    }
    return false;
  }
  while (p < pattern.length && pattern[p] === '*') p += 1;
  return p === pattern.length;
}

function ruleMatches(rule: IgnoreRule, segments: readonly string[], isDirectory: boolean): boolean {
  const patternLength = rule.segments.length;
  const lastStart = segments.length - patternLength;
  if (lastStart < 0) {
    // Even a prefix match needs at least patternLength segments available.
    return false;
  }
  const starts = rule.anchored ? [0] : range(0, lastStart);
  for (const start of starts) {
    if (rule.anchored && start !== 0) return false;
    let ok = true;
    for (let i = 0; i < patternLength; i += 1) {
      if (!matchSegment(rule.segments[i]!, segments[start + i]!)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const consumed = start + patternLength;
    if (consumed === segments.length) {
      if (rule.directoryOnly && !isDirectory) continue;
      return true;
    }
    if (rule.directoryOnly) return true;
  }
  return false;
}

function range(start: number, endInclusive: number): number[] {
  const out: number[] = [];
  for (let i = start; i <= endInclusive; i += 1) out.push(i);
  return out;
}

export function parseIgnoreLines(lines: readonly string[]): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of lines) {
    if (Buffer.byteLength(rawLine, 'utf8') > MAX_IGNORE_LINE_BYTES) continue;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) continue;
    if (line.startsWith('#')) continue;

    let body = line;
    let negation = false;
    if (body.startsWith('!')) {
      negation = true;
      body = body.slice(1);
      if (body.length === 0 || body.startsWith('!')) continue; // '!!' unsupported
    }

    let directoryOnly = false;
    while (body.endsWith('/')) {
      directoryOnly = true;
      body = body.slice(0, -1);
    }
    if (body.length === 0) continue;

    let anchored = false;
    if (body.startsWith('/')) {
      anchored = true;
      body = body.slice(1);
      if (body.length === 0 || body.startsWith('/')) continue;
    }
    if (body.includes('/')) anchored = true;

    const segments = body.split('/');
    if (segments.length > MAX_SEGMENTS) continue;
    let valid = true;
    for (const segment of segments) {
      if (segment.length === 0) { valid = false; break; }
      if (segment === '.' || segment === '..') { valid = false; break; }
    }
    if (!valid) continue;

    rules.push({ negation, directoryOnly, anchored, segments });
  }
  return rules;
}

export function createIgnoreMatcher(lines: readonly string[]): CurserIgnore {
  const rules = parseIgnoreLines(lines);
  return {
    isIgnored(relPath: string, isDirectory: boolean = false): boolean {
      if (!isValidIgnoreRelPath(relPath)) {
        throw new TypeError(`Invalid workspace-relative path: ${JSON.stringify(relPath)}`);
      }
      const segments = splitRelPath(relPath);
      let ignored = false;
      for (const rule of rules) {
        if (ruleMatches(rule, segments, isDirectory)) {
          ignored = !rule.negation;
        }
      }
      return ignored;
    },
  };
}

const EMPTY_MATCHER: CurserIgnore = createIgnoreMatcher([]);

export function loadCurserignore(workspaceRoot: string): CurserIgnore {
  try {
    const content = fs.readFileSync(path.join(workspaceRoot, CURSERIGNORE_RELATIVE_PATH), 'utf8');
    return createIgnoreMatcher(content.split('\n'));
  } catch {
    return EMPTY_MATCHER;
  }
}
