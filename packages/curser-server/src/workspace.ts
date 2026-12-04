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
    for (const entry of entries) {
      if (truncated) {
        return;
      }
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) {
          continue;
        }
        await walk(join(directory, entry.name));
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) {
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
