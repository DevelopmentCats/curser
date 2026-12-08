/**
 * Read-only git inspection for the harness.
 *
 * Uses child_process.execFile with argument arrays (never a shell) and an
 * absolute cwd. `root` must resolve inside the workspace root supplied by the
 * caller. Output is redacted before it leaves this module. No mutating git
 * commands are exposed.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { redactSecrets } from '../redact.ts';

const execFileAsync = promisify(execFile);

export type GitChangeStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'conflicted'
  | 'typechange'
  | 'unknown';

export interface GitChangedFile {
  readonly path: string;
  readonly status: GitChangeStatus;
  /** Workspace-relative POSIX paths: [oldPath, newPath] for renames/copies. */
  readonly originalPath?: string;
  readonly staged: boolean;
}

export interface StageSummary {
  readonly raw: string;
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
}

const TRUNCATED_MARKER = '… [diff truncated]';

function capUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return input;
  }
  let used = 0;
  let out = '';
  for (const ch of input) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > maxBytes) {
      break;
    }
    out += ch;
    used += len;
  }
  return `${out}\n${TRUNCATED_MARKER}`;
}

function assertUnderRoot(root: string, workspaceRoot: string): string {
  const absoluteWorkspace = path.resolve(workspaceRoot);
  const absoluteRoot = path.resolve(root);
  const relative = path.relative(absoluteWorkspace, absoluteRoot);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`git-status: cwd is not under the workspace root: ${root}`);
  }
  return absoluteRoot;
}

interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
}

async function runGit(root: string, workspaceRoot: string, args: readonly string[]): Promise<ExecResult> {
  const cwd = assertUnderRoot(root, workspaceRoot);
  const { stdout, stderr } = await execFileAsync('git', [...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout: redactSecrets(stdout), stderr: redactSecrets(stderr) };
}

function mapStatusCode(code: string): GitChangeStatus {
  switch (code) {
    case 'M': return 'modified';
    case 'A': return 'added';
    case 'D': return 'deleted';
    case 'R': return 'renamed';
    case 'C': return 'copied';
    case '?': return 'untracked';
    case 'U': return 'conflicted';
    case 'T': return 'typechange';
    default: return 'unknown';
  }
}

/**
 * Parses `git status --porcelain=v1 -z` output. Records are NUL-separated;
 * rename/copy records carry the destination first, then the source as the
 * following record.
 */
export function parsePorcelainZ(output: string): GitChangedFile[] {
  const records = output.split('\0');
  const files: GitChangedFile[] = [];
  let index = 0;
  while (index < records.length) {
    const record = records[index];
    if (record === undefined || record === '') {
      index += 1;
      continue;
    }
    const xy = record.slice(0, 2);
    const rest = record.slice(3);
    const staged = xy[0] !== ' ' && xy[0] !== '?';
    const stagedCode = xy[0] ?? ' ';
    const worktreeCode = xy[1] ?? ' ';
    const primaryCode = staged ? stagedCode : worktreeCode;
    const status = mapStatusCode(primaryCode);
    if (status === 'renamed' || status === 'copied') {
      // With -z, porcelain emits "R  <new>\0<old>\0".
      const oldPath = records[index + 1];
      if (oldPath !== undefined && oldPath !== '') {
        files.push({
          path: toPosixPath(rest),
          status,
          originalPath: toPosixPath(oldPath),
          staged,
        });
        index += 2;
        continue;
      }
    }
    files.push({ path: toPosixPath(rest), status, staged });
    index += 1;
  }
  return files;
}

function toPosixPath(input: string): string {
  return input.split(path.sep).join('/');
}

export class GitStatus {
  private readonly workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = path.resolve(workspaceRoot);
  }

  async isGitRepo(root: string): Promise<boolean> {
    try {
      const { stdout } = await runGit(root, this.workspaceRoot, ['rev-parse', '--is-inside-work-tree']);
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  async changedFiles(root: string): Promise<GitChangedFile[]> {
    const { stdout } = await runGit(root, this.workspaceRoot, ['status', '--porcelain=v1', '-z']);
    return parsePorcelainZ(stdout);
  }

  async stageSummary(root: string): Promise<StageSummary> {
    const { stdout } = await runGit(root, this.workspaceRoot, ['diff', '--cached', '--stat']);
    const summaryLine = stdout.trim().split('\n').filter(line => line.trim() !== '').pop() ?? '';
    const filesMatch = /(\d+)\s+files? changed/.exec(summaryLine);
    const insertMatch = /(\d+)\s+insertions?\(\+\)/.exec(summaryLine);
    const deleteMatch = /(\d+)\s+deletions?\(-\)/.exec(summaryLine);
    return {
      raw: stdout,
      filesChanged: filesMatch ? Number(filesMatch[1]) : 0,
      insertions: insertMatch ? Number(insertMatch[1]) : 0,
      deletions: deleteMatch ? Number(deleteMatch[1]) : 0,
    };
  }

  /**
   * Returns `git diff HEAD --` output for `root`, redacted, capped to
   * maxBytes bytes (default 32768) of the UTF-8 output. If the output
   * exceeds the cap, the returned string ends with a marker line
   * `… [diff truncated]` and contains at most maxBytes bytes of diff content
   * plus the marker. Throws if root is not under the workspace root.
   */
  async workingTreeDiff(root: string, options?: { maxBytes?: number }): Promise<string> {
    const maxBytes = options?.maxBytes ?? 32768;
    const { stdout } = await runGit(root, this.workspaceRoot, ['diff', 'HEAD', '--']);
    return capUtf8Bytes(stdout, maxBytes);
  }

  async currentBranch(root: string): Promise<string> {
    const { stdout } = await runGit(root, this.workspaceRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    return stdout.trim();
  }
}
