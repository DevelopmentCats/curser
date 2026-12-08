/**
 * Dependency-free "repo map" for model context.
 *
 * Recursively walks the given workspace roots, skipping dependency and build
 * directories, and extracts up to 40 language-agnostic symbol identifiers per
 * file via conservative regex heuristics. No tree-sitter, no child_process,
 * no network. File reads are capped at 200KB. Paths are POSIX-relative to the
 * root that contains the file. Rendered output is redacted before it can
 * reach the model.
 */

import path from 'node:path';
import { promises as fs } from 'node:fs';
import { redactSecrets } from '../redact.ts';
import type { CurserIgnore } from './ignore.ts';

export interface RepoMapEntry {
  /** POSIX path relative to the workspace root that contains the file. */
  readonly relPath: string;
  /** Symbol identifiers extracted from the file, deduplicated, max 40. */
  readonly symbols: readonly string[];
  /** Number of extracted symbols; used to order the rendered map. */
  readonly score: number;
}

const MAX_FILE_BYTES = 200 * 1024;
const MAX_SYMBOLS = 40;
const SKIP_DIRECTORIES = new Set(['node_modules', '.git', '.curser', 'out', 'dist', 'build']);
const CODE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.cs',
]);
const TRUNCATION_MARKER = '… [repo-map truncated]';

const TS_PATTERN = /\bexport[ \t]+(?:default[ \t]+)?(?:declare[ \t]+)?(?:async[ \t]+)?(?:abstract[ \t]+)?(?:function|class|interface|enum|type|const|let|var)[ \t]+([A-Za-z_$][\w$]*)/g;
const PY_PATTERNS = [
  /^[ \t]*(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)/gm,
  /^[ \t]*class[ \t]+([A-Za-z_]\w*)/gm,
];
const GO_PATTERNS = [
  /\bfunc[ \t]*(?:\([^)]*\)[ \t]*)?([A-Za-z_]\w*)/g,
  /\btype[ \t]+([A-Za-z_]\w*)/g,
  /\binterface[ \t]+([A-Za-z_]\w*)/g,
];
const RS_PATTERNS = [
  /\bfn[ \t]+([A-Za-z_]\w*)/g,
  /\bimpl(?:<[^>]*>)?[ \t]+(?:(?:unsafe|default)[ \t]+)?([A-Za-z_]\w*)/g,
  /\bstruct[ \t]+([A-Za-z_]\w*)/g,
  /\benum[ \t]+([A-Za-z_]\w*)/g,
  /\btrait[ \t]+([A-Za-z_]\w*)/g,
];
const GENERIC_PATTERN = /\b([A-Za-z_]\w*)[ \t]*\(/g;
const GENERIC_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'sizeof', 'typeof', 'new', 'throw', 'using', 'lock', 'foreach',
]);

function collectSymbols(patterns: readonly RegExp[], content: string, filter?: (name: string) => boolean): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const name = match[1];
      if (name === undefined) continue;
      if (filter && !filter(name)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      out.push(name);
      if (out.length >= MAX_SYMBOLS) return out;
    }
  }
  return out;
}

function patternsForExtension(extension: string): { patterns: readonly RegExp[]; filter?: (name: string) => boolean } {
  switch (extension) {
    case '.ts':
    case '.tsx':
    case '.js':
    case '.jsx':
      return { patterns: [TS_PATTERN] };
    case '.py':
      return { patterns: PY_PATTERNS };
    case '.go':
      return { patterns: GO_PATTERNS };
    case '.rs':
      return { patterns: RS_PATTERNS };
    default:
      return { patterns: [GENERIC_PATTERN], filter: (name) => !GENERIC_KEYWORDS.has(name) };
  }
}

async function readFileLimited(file: string): Promise<string | null> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(file, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const size = Math.min(stat.size, MAX_FILE_BYTES);
    if (size <= 0) return '';
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } catch {
    return null;
  } finally {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // Ignore close failures; the buffer was either filled or not.
      }
    }
  }
}

export class RepoMap {
  private readonly workspaceRoots: readonly string[];
  private readonly ignore: CurserIgnore | null;
  private scanned: RepoMapEntry[] | null = null;

  constructor(workspaceRoots: readonly string[], ignore?: CurserIgnore | null) {
    this.workspaceRoots = [...workspaceRoots];
    this.ignore = ignore ?? null;
  }

  async scan(): Promise<RepoMapEntry[]> {
    const entries: RepoMapEntry[] = [];
    const ignore = this.ignore;
    for (const root of this.workspaceRoots) {
      const absoluteRoot = path.resolve(root);
      await this.walk(absoluteRoot, absoluteRoot, entries, ignore);
    }
    entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
    this.scanned = entries;
    return entries;
  }

  render(maxChars: number, entries?: readonly RepoMapEntry[]): string {
    if (maxChars <= 0) return '';
    const source = entries ?? this.scanned ?? [];
    const ranked = [...source].sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
    const lines = ranked.map(entry =>
      redactSecrets(`${entry.relPath}: ${entry.symbols.join(', ')} (${entry.score} symbols)`),
    );

    let output = '';
    let truncated = false;
    for (const line of lines) {
      const next = output === '' ? line : `${output}\n${line}`;
      if (next.length + TRUNCATION_MARKER.length + 1 > maxChars) {
        truncated = true;
        break;
      }
      output = next;
    }
    if (truncated) {
      output = output === '' ? TRUNCATION_MARKER.slice(0, maxChars) : `${output}\n${TRUNCATION_MARKER}`;
      if (output.length > maxChars) output = output.slice(0, maxChars);
    }
    return output;
  }

  private async walk(absoluteRoot: string, current: string, entries: RepoMapEntry[], ignore: CurserIgnore | null): Promise<void> {
    let dirents;
    try {
      dirents = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    const sorted = [...dirents].sort((a, b) => a.name.localeCompare(b.name));
    const currentRel = path.relative(absoluteRoot, current).split(path.sep).join('/') || '.';
    for (const dirent of sorted) {
      const relChild = currentRel === '.' ? dirent.name : `${currentRel}/${dirent.name}`;
      if (dirent.isDirectory()) {
        if (SKIP_DIRECTORIES.has(dirent.name)) continue;
        if (ignore?.isIgnored(relChild, true)) continue;
        await this.walk(absoluteRoot, path.join(current, dirent.name), entries, ignore);
        continue;
      }
      if (!dirent.isFile()) continue;
      if (ignore?.isIgnored(relChild, false)) continue;
      const extension = path.extname(dirent.name).toLowerCase();
      if (!CODE_EXTENSIONS.has(extension)) continue;
      const full = path.join(current, dirent.name);
      const content = await readFileLimited(full);
      if (content === null) continue;
      const { patterns, filter } = patternsForExtension(extension);
      const symbols = collectSymbols(patterns, content, filter).slice(0, MAX_SYMBOLS);
      const relPath = path.relative(absoluteRoot, full).split(path.sep).join('/');
      entries.push({ relPath, symbols, score: symbols.length });
    }
  }
}
