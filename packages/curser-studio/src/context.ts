/**
 * Workspace context collection for Curser Studio prompts.
 *
 * Parses `@file:` / `@search:` / `@git:` mentions out of raw prompts, validates the
 * referenced relative paths, reads file contents (capped and redacted), and
 * renders a provider-ready prompt with a context block. When a filesystem
 * search backend is supplied via `options.searchText` (e.g. StudioIDE's
 * searchText), `@search:` mentions run a real workspace search and the
 * matched files are included as capped, redacted context blocks; otherwise
 * the mention is carried as a plain-text search note fallback.
 * `@git:` (or `@git:diff`, case-insensitive) requests the working-tree diff
 * vs HEAD; it is fetched once per request via `options.gitDiff` when such a
 * backend is supplied, capped to MAX_CONTEXT_FILE_BYTES and redacted. Any
 * other `@git:<value>` is ignored silently, like invalid `@file:` paths.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { redactSecrets } from '../../ai-core/src/redact.ts';
import { loadCurserignore } from '../../ai-core/src/services/ignore.ts';
import type { IDE, WorkspacePath } from '../../ai-core/src/ide.ts';

export interface FileMention {
  readonly kind: 'file';
  readonly target: string;
}

export interface SearchMention {
  readonly kind: 'search';
  readonly query: string;
}

export interface GitMention {
  readonly kind: 'git';
}

export type Mention = FileMention | SearchMention | GitMention;

export interface ParseResult {
  readonly prompt: string;
  readonly mentions: readonly Mention[];
}

export interface ContextBundle {
  readonly files: readonly { path: string; content: string; truncated: boolean }[];
  readonly searchNote: string | null;
  readonly gitDiff: string | null;
  readonly gitNote: string | null;
}

export interface CollectContextOptions {
  readonly readFile?: (absPath: string) => Promise<string>;
  readonly maxBytesPerFile?: number;
  /**
   * Filesystem-backed search implementation (structurally compatible with
   * `IDE['searchText']`, e.g. `StudioIDE.prototype.searchText` bound to an
   * instance). When omitted, `@search:` mentions fall back to a plain-text
   * note instead of performing a search.
   */
  readonly searchText?: IDE['searchText'];
  /**
   * Working-tree diff backend (e.g. `new GitStatus(root).workingTreeDiff`).
   * When omitted, `@git:` mentions are reported via
   * `ContextBundle.gitNote` instead of performing a diff.
   */
  readonly gitDiff?: (workspaceRoot: string) => Promise<string>;
}

export const MAX_CONTEXT_FILE_BYTES = 8192;
/** Maximum number of files a single @search: mention contributes to the prompt. */
export const MAX_SEARCH_CONTEXT_FILES = 5;
/** Maximum number of matches requested from the search backend per @search: mention. */
export const MAX_SEARCH_BACKEND_RESULTS = 20;

const TOKEN_START = /@(file|search|git):/g;
const WHITESPACE = /\s/;

function isTokenTerminator(ch: string): boolean {
  return ch === '@' || WHITESPACE.test(ch);
}

/**
 * Consumes `@file:<path>`, `@search:<query>` and `@git:` tokens from `raw`.
 * Token values extend until the next whitespace character, the next `@`, or
 * the end of the string. An unterminated token at end-of-input absorbs
 * everything after the colon as its target/query. For `@git:` the value is
 * optional and must be empty or `diff` (case-insensitive); anything else is
 * ignored silently. Remaining text is whitespace-normalized (runs of
 * whitespace collapse to single spaces, result is trimmed). When no
 * mentions are present the prompt is returned unchanged.
 */
export function parseMentions(raw: string): ParseResult {
  const mentions: Mention[] = [];
  const spans: Array<{ start: number; end: number }> = [];

  TOKEN_START.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_START.exec(raw)) !== null) {
    const kind = match[1];
    const valueStart = match.index + match[0].length;
    let valueEnd = valueStart;
    while (valueEnd < raw.length && !isTokenTerminator(raw.charAt(valueEnd))) {
      valueEnd += 1;
    }
    const value = raw.slice(valueStart, valueEnd).trim();
    if (value === '') {
      if (kind === 'git') {
        mentions.push({ kind: 'git' });
      }
      TOKEN_START.lastIndex = valueEnd;
      spans.push({ start: match.index, end: valueEnd });
      continue;
    }
    if (kind === 'file') {
      mentions.push({ kind: 'file', target: value });
    } else if (kind === 'search') {
      mentions.push({ kind: 'search', query: value });
    } else if (value.toLowerCase() === 'diff') {
      mentions.push({ kind: 'git' });
    }
    spans.push({ start: match.index, end: valueEnd });
    TOKEN_START.lastIndex = valueEnd;
  }

  if (mentions.length === 0) {
    return { prompt: raw, mentions: [] };
  }

  let remainder = '';
  let cursor = 0;
  for (const span of spans) {
    remainder += `${raw.slice(cursor, span.start)} `;
    cursor = span.end;
  }
  remainder += raw.slice(cursor);
  const prompt = remainder.split(/\s+/).filter(Boolean).join(' ');
  return { prompt, mentions };
}

/**
 * Validates that `candidate` is a relative posix-style path that stays inside
 * the workspace: non-empty, no leading separator or drive letter, and no `.`,
 * `..`, empty, `.git` or `.vscode` segments.
 */
function isValidRelativePath(candidate: string): boolean {
  if (candidate === '') {
    return false;
  }
  if (candidate.startsWith('/') || candidate.startsWith('\\')) {
    return false;
  }
  if (/^[A-Za-z]:/.test(candidate)) {
    return false;
  }
  const segments = candidate.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return false;
    }
    if (segment === '.git' || segment === '.vscode') {
      return false;
    }
  }
  return true;
}

function truncateToBytes(content: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(content, 'utf8');
  if (buffer.length <= maxBytes) {
    return { text: content, truncated: false };
  }
  let boundary = maxBytes;
  // Back off to a UTF-8 code-point boundary so mojibake is never emitted.
  while (boundary > 0 && ((buffer[boundary] ?? 0) & 0xc0) === 0x80) {
    boundary -= 1;
  }
  const text = buffer.subarray(0, boundary).toString('utf8');
  return { text: `${text}… [truncated]`, truncated: true };
}

/**
 * Builds a ContextBundle for the given mentions. `@file` mentions are read
 * (via `options.readFile` or `fs/promises.readFile`), capped to
 * `options.maxBytesPerFile` (default MAX_CONTEXT_FILE_BYTES) and redacted.
 * Paths that are invalid, missing or unreadable are skipped silently.
 * `@search` mentions: when `options.searchText` is provided, a real search is
 * run and each matched workspace-relative path that passes the same relative
 * path validation is read, capped and redacted into the bundle (at most
 * MAX_SEARCH_CONTEXT_FILES per mention); a note summarizing the search is
 * emitted alongside. When no search backend is provided, or the search finds
 * no usable match, a plain-text fallback note is emitted instead.
 * `@git:` mentions: when `options.gitDiff` is provided, the working-tree diff
 * is fetched once (regardless of how many `@git:` mentions are present),
 * capped to MAX_CONTEXT_FILE_BYTES and redacted into `bundle.gitDiff`. When
 * no diff backend is provided, or the backend throws, `bundle.gitDiff` is
 * null and `bundle.gitNote` describes the problem (redacted).
 */
export async function collectContext(
  workspaceRoot: string,
  mentions: readonly Mention[],
  options?: CollectContextOptions,
): Promise<ContextBundle> {
  const reader =
    options?.readFile ?? ((absPath: string): Promise<string> => readFile(absPath, 'utf8'));
  const maxBytes = options?.maxBytesPerFile ?? MAX_CONTEXT_FILE_BYTES;
  const searchText = options?.searchText;
  const gitDiff = options?.gitDiff;
  const ignore = loadCurserignore(workspaceRoot);

  const files: { path: string; content: string; truncated: boolean }[] = [];
  const seenPaths = new Set<string>();
  const searchNotes: string[] = [];
  let gitRequested = false;

  const addFile = async (path: string): Promise<boolean> => {
    if (seenPaths.has(path)) {
      return true;
    }
    if (!isValidRelativePath(path)) {
      return false;
    }
    if (ignore.isIgnored(path, false)) {
      return false;
    }
    let content: string;
    try {
      content = await reader(join(workspaceRoot, path));
    } catch {
      return false;
    }
    seenPaths.add(path);
    const { text, truncated } = truncateToBytes(content, maxBytes);
    files.push({ path, content: redactSecrets(text), truncated });
    return true;
  };

  for (const mention of mentions) {
    if (mention.kind === 'git') {
      gitRequested = true;
      continue;
    }
    if (mention.kind === 'search') {
      if (mention.query.trim() === '') {
        continue;
      }
      if (searchText === undefined) {
        searchNotes.push(
          `Search request: ${mention.query} (user expects workspace search context in prompt)`,
        );
        continue;
      }
      let matches: readonly WorkspacePath[];
      try {
        matches = await searchText(mention.query, { maxResults: MAX_SEARCH_BACKEND_RESULTS });
      } catch (error) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        searchNotes.push(`Search failed: ${mention.query} (${message})`);
        continue;
      }
      const included: string[] = [];
      for (const match of matches) {
        if (included.length >= MAX_SEARCH_CONTEXT_FILES) {
          break;
        }
        if (await addFile(match.relative)) {
          included.push(match.relative);
        }
      }
      if (included.length === 0) {
        searchNotes.push(`Search found no matches: ${mention.query}`);
        continue;
      }
      searchNotes.push(`Search results for "${mention.query}": ${included.join(', ')}`);
      continue;
    }
    const relativePath = mention.target;
    if (!isValidRelativePath(relativePath)) {
      continue;
    }
    await addFile(relativePath);
  }

  let gitDiffText: string | null = null;
  let gitNote: string | null = null;
  if (gitRequested) {
    if (gitDiff === undefined) {
      gitNote = 'Git diff requested but unavailable (no diff backend configured)';
    } else {
      try {
        const raw = await gitDiff(workspaceRoot);
        const { text } = truncateToBytes(raw, MAX_CONTEXT_FILE_BYTES);
        gitDiffText = redactSecrets(text);
      } catch (error) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        gitNote = `Git diff unavailable: ${message}`;
      }
    }
  }

  const searchNote = searchNotes.length > 0 ? searchNotes.join('\n') : null;
  return { files, searchNote, gitDiff: gitDiffText, gitNote };
}

/**
 * Renders the context block for a bundle: one `--- context: <path> ---`
 * section per file, then the git diff block and the search/git notes when
 * present. Returns an empty string for an empty bundle. Content is assumed
 * to be already redacted.
 */
export function renderContextBlock(bundle: ContextBundle): string {
  const blocks: string[] = [];
  for (const file of bundle.files) {
    blocks.push(`--- context: ${file.path} ---\n${file.content}\n--- end context: ${file.path} ---`);
  }
  if (bundle.gitDiff !== null) {
    blocks.push(`--- context: git diff ---\n${bundle.gitDiff}\n--- end context: git diff ---`);
  }
  if (bundle.searchNote !== null) {
    blocks.push(bundle.searchNote);
  }
  if (bundle.gitNote !== null) {
    blocks.push(bundle.gitNote);
  }
  return blocks.join('\n');
}

/**
 * Combines the rendered context block with the prompt remaining after mention
 * tokens are stripped. Accepts the raw prompt (mention syntax allowed) and a
 * pre-built bundle (see collectContext); no search is performed here.
 */
export function formatAskWithContext(rawPrompt: string, bundle: ContextBundle): string {
  const cleaned = parseMentions(rawPrompt).prompt;
  return [renderContextBlock(bundle), cleaned].filter(Boolean).join('\n\n');
}

/**
 * Parses mentions from `rawPrompt`, collects the referenced context under
 * `workspaceRoot`, and returns the provider-ready prompt together with the
 * bundle it was built from. When the prompt consisted only of mentions, the
 * context block alone is returned as `finalPrompt`. Pass
 * `options.searchText` (e.g. a StudioIDE instance's `searchText` bound to
 * the workspace root) to perform real workspace search for `@search:`.
 */
export async function buildChatRequest(
  rawPrompt: string,
  workspaceRoot: string,
  options?: CollectContextOptions,
): Promise<{ finalPrompt: string; bundle: ContextBundle }> {
  const parsed = parseMentions(rawPrompt);
  const bundle = await collectContext(workspaceRoot, parsed.mentions, options);
  const finalPrompt = [renderContextBlock(bundle), parsed.prompt].filter(Boolean).join('\n\n');
  return { finalPrompt, bundle };
}
