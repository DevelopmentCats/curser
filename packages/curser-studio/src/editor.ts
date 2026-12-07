/**
 * Edit-block parsing and reviewed application for Curser Studio.
 *
 * Edit blocks use the `@@ SEARCH` / `@@ REPLACE` line format:
 *
 *     @@ SEARCH
 *     original lines...
 *     @@ REPLACE
 *     replacement lines...
 *     @@
 *
 * Multiple blocks may be provided for the same file. Nothing is written until
 * the user explicitly issues `:apply`; `:discard` drops the proposal.
 */

import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { ChangedFile } from './types.ts';
import { redactSecrets } from '../../ai-core/src/redact.ts';
import { renderUnifiedDiff } from './diff-review.ts';

export interface EditSpec {
  readonly search: string;
  readonly replace: string;
}

export interface EditProposal {
  readonly relativeFile: string;
  readonly targetPath: string;
  readonly original: string;
  readonly proposed: string;
  readonly diff: string;
}

export const PROTECTED_SEGMENTS: readonly string[] = ['.git', '.vscode'];

/** Parses the @@ SEARCH / REPLACE format. Throws on malformed input. */
export function parseEditSpec(input: string): EditSpec[] {
  const lines = input.split('\n');
  const specs: EditSpec[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.trim() === '') {
      index += 1;
      continue;
    }
    if (line !== '@@ SEARCH') {
      throw new Error(`expected '@@ SEARCH' but found '${truncate(line)}'`);
    }
    index += 1;
    const searchLines: string[] = [];
    while (index < lines.length && lines[index] !== '@@ REPLACE') {
      searchLines.push(lines[index] as string);
      index += 1;
    }
    if (index >= lines.length) {
      throw new Error("unterminated edit block: missing '@@ REPLACE'");
    }
    index += 1; // consume @@ REPLACE
    const replaceLines: string[] = [];
    while (index < lines.length && lines[index] !== '@@') {
      replaceLines.push(lines[index] as string);
      index += 1;
    }
    if (index >= lines.length) {
      throw new Error("unterminated edit block: missing trailing '@@'");
    }
    index += 1; // consume @@
    specs.push({ search: searchLines.join('\n'), replace: replaceLines.join('\n') });
  }
  return specs;
}

/**
 * Resolves `relativeFile` against the workspace root, rejecting absolute
 * paths, traversal outside the root, and any .git/.vscode segment.
 */
export function resolveTargetPath(workspaceRoot: string, relativeFile: string): string {
  if (relativeFile.trim() === '') {
    throw new Error('relative file path must not be empty');
  }
  if (isAbsolute(relativeFile)) {
    throw new Error('relative file path must not be absolute');
  }
  const segments = relativeFile.split('/').filter(segment => segment !== '');
  for (const segment of segments) {
    if (segment === '..') {
      throw new Error(`relative file path must not traverse outside the workspace: ${relativeFile}`);
    }
    if (PROTECTED_SEGMENTS.includes(segment)) {
      throw new Error(`refusing to touch protected path segment '${segment}': ${relativeFile}`);
    }
  }
  const root = resolve(workspaceRoot);
  const target = normalize(resolve(root, relativeFile));
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (target !== root && !target.startsWith(rootPrefix)) {
    throw new Error(`relative file path escapes the workspace root: ${relativeFile}`);
  }
  return target;
}

/** Applies literal search/replace specs to `original`. All blocks must match. */
export function applyEditSpecs(original: string, specs: readonly EditSpec[]): string {
  if (specs.length === 0) {
    throw new Error('no edit blocks provided');
  }
  let result = original;
  for (const [index, spec] of specs.entries()) {
    if (spec.search === '') {
      throw new Error(`edit block ${index + 1} has an empty SEARCH section`);
    }
    const first = result.indexOf(spec.search);
    if (first === -1) {
      throw new Error(`edit block ${index + 1}: SEARCH text not found in file`);
    }
    const second = result.indexOf(spec.search, first + spec.search.length);
    if (second !== -1) {
      throw new Error(`edit block ${index + 1}: SEARCH text is ambiguous (multiple matches)`);
    }
    result = result.slice(0, first) + spec.replace + result.slice(first + spec.search.length);
  }
  return result;
}

/**
 * Builds a pending proposal for review. Performs all safety checks and the
 * diff computation but never touches the filesystem beyond reading.
 */
export function proposeEdit(
  workspaceRoot: string,
  relativeFile: string,
  editInput: string,
): EditProposal {
  const targetPath = resolveTargetPath(workspaceRoot, relativeFile);
  if (!existsSync(targetPath)) {
    throw new Error(`file does not exist: ${relativeFile}`);
  }
  const original = readFileSync(targetPath, 'utf8');
  const specs = parseEditSpec(editInput);
  const proposed = applyEditSpecs(original, specs);
  return {
    relativeFile,
    targetPath,
    original,
    proposed,
    diff: renderUnifiedDiff(relativeFile, original, proposed),
  };
}

/** Writes the proposed contents to disk. Callers must hold a reviewed proposal. */
export function commitEdit(workspaceRoot: string, proposal: EditProposal): void {
  // Re-check safety at write time in case the session was built elsewhere.
  const target = resolveTargetPath(workspaceRoot, proposal.relativeFile);
  // Confine the write: if the existing target (or nearest existing ancestor) is a
  // symlink out of the workspace, refuse rather than write through it.
  const rootReal = realpathSync(resolve(workspaceRoot));
  const checkInside = (candidate: string): boolean => {
    try {
      const real = realpathSync(candidate);
      const rel = relative(rootReal, real);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    } catch {
      // Not resolvable; lexical containment already verified.
      return true;
    }
  };
  if (existsSync(target)) {
    if (lstatSync(target).isSymbolicLink() && !checkInside(target)) {
      throw new Error(`target is a symlink escaping the workspace: ${proposal.relativeFile}`);
    }
    if (!checkInside(target)) {
      throw new Error(`target resolves outside the workspace: ${proposal.relativeFile}`);
    }
  } else {
    // Walk up to the nearest existing ancestor.
    let cursor = target;
    while (!existsSync(cursor)) {
      const parent = resolve(cursor, '..');
      if (parent === cursor) break;
      cursor = parent;
    }
    if (!checkInside(cursor)) {
      throw new Error(`nearest existing ancestor resolves outside the workspace: ${proposal.relativeFile}`);
    }
  }
  writeFileSync(target, proposal.proposed, 'utf8');
}

// ---------------------------------------------------------------------------
// Read-only git inspection. Git is invoked with argument arrays only and only
// with `status --porcelain=v1 -z` and `rev-parse`. Studio implements its own
// porcelain parser; no external git libraries and no shell.
// ---------------------------------------------------------------------------

const execFileAsync = promisify(execFile);

export interface GitStatusResult {
  readonly isRepo: boolean;
  readonly files: readonly ChangedFile[];
}

export async function isGitWorkTree(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--is-inside-work-tree'],
      { cwd, encoding: 'utf8', maxBuffer: 1024 * 1024 },
    );
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

export async function listChangedFiles(cwd: string): Promise<ChangedFile[]> {
  const { stdout } = await execFileAsync(
    'git',
    ['status', '--porcelain=v1', '-z'],
    { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  return parsePorcelainZ(stdout);
}

/**
 * Parses `git status --porcelain=v1 -z` output. Records are NUL-separated as
 * `XY<space>path\0`; rename/copy records add a second NUL field carrying the
 * original path.
 */
export function parsePorcelainZ(output: string): ChangedFile[] {
  const records = output.split('\0');
  const files: ChangedFile[] = [];
  let index = 0;
  while (index < records.length) {
    const record = records[index];
    if (record === undefined || record === '') {
      index += 1;
      continue;
    }
    const porcelain = record.slice(0, 2);
    const path = record.slice(3);
    const status = classifyPorcelain(porcelain);
    const staged = porcelain[0] !== undefined && porcelain[0] !== ' ' && porcelain[0] !== '?';
    if (status === 'renamed' || status === 'copied') {
      const original = records[index + 1];
      if (original !== undefined && original !== '') {
        files.push({ path: redactSecrets(path), status, staged, porcelain });
        index += 2;
        continue;
      }
    }
    files.push({ path: redactSecrets(path), status, staged, porcelain });
    index += 1;
  }
  return files;
}

export function classifyPorcelain(code: string): ChangedFile['status'] {
  if (code === '??') {
    return 'untracked';
  }
  if (code.includes('U') || code === 'AA' || code === 'DD') {
    return 'unmerged';
  }
  const x = code[0] ?? ' ';
  const y = code[1] ?? ' ';
  const primary = x !== ' ' ? x : y;
  switch (primary) {
    case 'M': return 'modified';
    case 'A': return 'added';
    case 'D': return 'deleted';
    case 'R': return 'renamed';
    case 'C': return 'copied';
    default: return 'other';
  }
}

export async function gitStatusSummary(cwd: string): Promise<GitStatusResult> {
  if (!(await isGitWorkTree(cwd))) {
    return { isRepo: false, files: [] };
  }
  return { isRepo: true, files: await listChangedFiles(cwd) };
}

function truncate(value: string): string {
  const limit = 40;
  return value.length <= limit ? value : `${value.slice(0, limit)}...`;
}
