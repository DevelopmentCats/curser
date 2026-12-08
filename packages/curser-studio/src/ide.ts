/**
 * Studio IDE adapter.
 *
 * Implements the ai-core IDE contract against the local workspace root.
 * `StudioProviderAdapter` maps the studio's local provider config onto the
 * ai-core adapters so the agent session can run against the same provider
 * selection as the REPL; it never logs or serializes key material.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

import type {
  IDE,
  AuditEvent,
  TextDocumentRef,
  WorkspacePath,
} from '../../ai-core/src/ide.ts';
import type {
  ChatChunk,
  ChatRequest,
  ChatResponse,
  ProviderAdapter,
  ProviderCapabilities,
} from '../../ai-core/src/gateway.ts';
import { redactSecrets } from '../../ai-core/src/redact.ts';
import {
  loadCurserignore,
  type CurserIgnore,
} from '../../ai-core/src/services/ignore.ts';
import {
  AnthropicProvider,
} from '../../ai-core/src/providers/anthropic.ts';
import {
  OllamaProvider,
} from '../../ai-core/src/providers/ollama.ts';
import {
  OpenAICompatibleProvider,
  type FetchLike,
} from '../../ai-core/src/providers/openai-compatible.ts';
import { withoutAuthHeaders } from './provider.ts';
import type { StudioConfigProvider } from './types.ts';

const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const SEARCH_MAX_RESULTS_DEFAULT = 20;
const SKIP_DIRS = new Set(['node_modules', '.git', '.curser']);

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

export class StudioIDE implements IDE {
  private readonly root: string;
  private readonly ignore: CurserIgnore;
  private auditEvents = 0;

  constructor(workspaceRoot: string) {
    if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0) {
      throw new TypeError('workspaceRoot must be a non-empty string');
    }
    this.root = resolve(workspaceRoot);
    this.ignore = loadCurserignore(this.root);
  }

  get auditCount(): number {
    return this.auditEvents;
  }

  async workspaceRoots(): Promise<WorkspacePath[]> {
    return [{ absolute: this.root, relative: '.' }];
  }

  async readFile(path: WorkspacePath): Promise<string | null> {
    const absolute = this.resolveInside(path, false);
    let contents: string;
    try {
      contents = readFileSync(absolute, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw new Error(redactSecrets(error instanceof Error ? error.message : String(error)));
    }
    return redactSecrets(contents);
  }

  async writeFile(path: WorkspacePath, contents: string): Promise<void> {
    const absolute = this.resolveInside(path, true);
    this.confineWrite(absolute, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, contents, 'utf8');
  }

  async searchText(
    query: string,
    options?: { maxResults?: number },
  ): Promise<WorkspacePath[]> {
    if (typeof query !== 'string' || query.length === 0) {
      return [];
    }
    const requested = options?.maxResults;
    const maxResults =
      requested !== undefined && Number.isInteger(requested) && requested > 0
        ? Math.min(requested, 50)
        : SEARCH_MAX_RESULTS_DEFAULT;
    const needle = query.toLowerCase();
    const matches: WorkspacePath[] = [];

    const walk = (dir: string): void => {
      if (matches.length >= maxResults) {
        return;
      }
      let entries: string[];
      try {
        entries = readdirSync(dir).sort();
      } catch {
        return;
      }
      for (const name of entries) {
        if (matches.length >= maxResults) {
          return;
        }
        const full = join(dir, name);
        let stats;
        try {
          stats = statSync(full);
        } catch {
          continue;
        }
        if (stats.isDirectory()) {
          if (SKIP_DIRS.has(name)) {
            continue;
          }
          const relDir = toPosix(relative(this.root, full));
          if (relDir !== '' && relDir !== '.' && this.ignore.isIgnored(relDir, true)) {
            continue;
          }
          walk(full);
          continue;
        }
        if (!stats.isFile() || stats.size > MAX_SEARCH_FILE_BYTES) {
          continue;
        }
        const relFile = toPosix(relative(this.root, full));
        if (this.ignore.isIgnored(relFile, false)) {
          continue;
        }
        let text: string;
        try {
          text = readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        if (text.toLowerCase().includes(needle)) {
          matches.push(this.toWorkspacePath(full));
        }
      }
    };

    walk(this.root);
    return matches;
  }

  async activeDocument(): Promise<TextDocumentRef | null> {
    return null;
  }

  audit(_event: AuditEvent): void {
    this.auditEvents += 1;
  }

  private confineWrite(absolute: string, path: WorkspacePath): void {
    const rootReal = realpathSync(this.root);
    const check = (candidate: string): void => {
      let real: string;
      try {
        real = realpathSync(candidate);
      } catch {
        return; // not resolvable yet; lexical containment already enforced by resolveInside
      }
      const rel = relative(rootReal, real);
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`write escapes the workspace: ${path.relative}`);
      }
    };
    if (path.absolute.trim() === '') {
      throw new Error('write target must not be empty');
    }
    if (existsSync(absolute)) {
      // Symlinked target inside the workspace is fine; outside is refused.
      if (lstatSync(absolute).isSymbolicLink()) {
        check(absolute);
        return;
      }
      check(absolute);
      return;
    }
    // Walk up to the nearest existing ancestor before mkdir creates directories.
    let cursor = absolute;
    while (!existsSync(cursor)) {
      const parent = resolve(cursor, '..');
      if (parent === cursor) {
        break;
      }
      cursor = parent;
    }
    check(cursor);
  }

  private resolveInside(path: WorkspacePath, forWrite: boolean): string {
    const absolute = isAbsolute(path.absolute)
      ? resolve(path.absolute)
      : resolve(this.root, path.absolute);
    const relativeToRoot = relative(this.root, absolute);
    if (
      relativeToRoot === '..' ||
      relativeToRoot.startsWith(`..${sep}`) ||
      isAbsolute(relativeToRoot)
    ) {
      throw new Error(`path "${toPosix(relativeToRoot)}" escapes the workspace root`);
    }
    const posixRelative = toPosix(relativeToRoot);
    const segments = posixRelative === '' ? [] : posixRelative.split('/');
    for (const segment of segments) {
      if (segment === '..') {
        throw new Error(`path "${posixRelative}" contains traversal segments`);
      }
      if (forWrite && (segment === '.git' || segment === '.vscode')) {
        throw new Error(`writes to ${segment} directories are not allowed`);
      }
    }
    return absolute;
  }

  private toWorkspacePath(absolute: string): WorkspacePath {
    const rel = relative(this.root, absolute);
    return {
      absolute,
      relative: toPosix(rel === '' ? '.' : rel),
    };
  }
}

const AGENT_TIMEOUT_MS = 10_000;

const defaultAgentFetch: FetchLike = (url, init) =>
  globalThis.fetch(url, {
    method: 'POST',
    headers: { ...init.headers },
    body: init.body,
    signal: init.signal ?? AbortSignal.timeout(AGENT_TIMEOUT_MS),
  }) as unknown as ReturnType<FetchLike>;

/**
 * Adapter bridging the studio's local provider config to the ai-core
 * provider adapters. Reads the API key (when any) from the env var named by
 * `envName` at request time; never stores or prints key material. Errors are
 * redacted before being re-thrown.
 */
export class StudioProviderAdapter implements ProviderAdapter {
  readonly id: string;
  private readonly entry: StudioConfigProvider;
  private readonly envName: string | null;
  private readonly fetchImpl: FetchLike | undefined;
  private inner: ProviderAdapter | null = null;

  constructor(
    configEntry: StudioConfigProvider,
    envName: string | null,
    fetchImpl?: FetchLike,
  ) {
    this.id = configEntry.id;
    this.entry = configEntry;
    this.envName = envName;
    this.fetchImpl = fetchImpl;
  }

  capabilities(): ProviderCapabilities {
    return this.target().capabilities();
  }

  async complete(request: ChatRequest): Promise<ChatResponse> {
    try {
      return await this.target().complete(request);
    } catch (error) {
      throw new Error(redactSecrets(error instanceof Error ? error.message : String(error)));
    }
  }

  async *stream(request: ChatRequest): AsyncGenerator<ChatChunk, void, void> {
    try {
      for await (const chunk of this.target().stream(request)) {
        yield chunk;
      }
    } catch (error) {
      throw new Error(redactSecrets(error instanceof Error ? error.message : String(error)));
    }
  }

  private target(): ProviderAdapter {
    if (this.inner === null) {
      this.inner = this.buildInner();
    }
    return this.inner;
  }

  private buildInner(): ProviderAdapter {
    const base: FetchLike = this.fetchImpl ?? defaultAgentFetch;
    if (this.entry.id === 'ollama') {
      return new OllamaProvider({ id: 'ollama', baseUrl: this.entry.baseUrl, fetch: base });
    }
    const apiKey = this.envName !== null ? process.env[this.envName] : undefined;
    const hasKey = apiKey !== undefined && apiKey !== '';
    const wire = hasKey ? base : withoutAuthHeaders(base);
    const key = apiKey ?? '';
    if (this.entry.id === 'openai') {
      return new OpenAICompatibleProvider({
        id: 'openai',
        baseUrl: this.entry.baseUrl,
        apiKey: key,
        fetch: wire,
      });
    }
    return new AnthropicProvider({
      id: 'anthropic',
      baseUrl: this.entry.baseUrl,
      apiKey: key,
      fetch: wire,
    });
  }
}
