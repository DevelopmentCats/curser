/**
 * Read-only workspace file listing for /api/files.
 *
 * Walks the workspace root, skipping VCS/build directories, and returns
 * relative posix paths. Paths are redacted for display only; nothing on
 * disk is modified.
 */

import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { redactSecrets } from '../../ai-core/src/redact.ts';
import { loadCurserignore } from '../../ai-core/src/services/ignore.ts';

export const MAX_FILE_ENTRIES = 500;

const SKIPPED_DIRECTORIES = new Set([
  '.git',
  '.curser',
  'node_modules',
  'out',
  'dist',
  'build',
]);

export interface ListFilesResult {
  readonly files: readonly string[];
  readonly truncated: boolean;
}

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

/**
 * Lists files under `root`. Skips .git/.curser/node_modules/out/dist/build
 * directories at any depth. Returned paths are relative posix paths, redacted
 * for display. Entries are capped at MAX_FILE_ENTRIES.
 */
export async function listWorkspaceFiles(root: string): Promise<ListFilesResult> {
  const ignore = loadCurserignore(root);
  const collected: string[] = [];
  let truncated = false;

  async function walk(directory: string): Promise<void> {
    if (truncated) {
      return;
    }
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const relRaw = toPosix(relative(root, directory));
    const rel = relRaw === '' ? '.' : relRaw;
    for (const entry of entries) {
      if (truncated) {
        return;
      }
      const relPath = rel === '.' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) {
          continue;
        }
        if (ignore.isIgnored(relPath, true)) {
          continue;
        }
        await walk(join(directory, entry.name));
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) {
        continue;
      }
      if (ignore.isIgnored(relPath, false)) {
        continue;
      }
      const absolute = join(directory, entry.name);
      const relativePath = toPosix(relative(root, absolute));
      if (relativePath === '' || relativePath.startsWith('..')) {
        continue;
      }
      collected.push(redactSecrets(relativePath));
      if (collected.length >= MAX_FILE_ENTRIES) {
        truncated = true;
        return;
      }
    }
  }

  await walk(root);
  collected.sort();
  return { files: collected, truncated };
}
