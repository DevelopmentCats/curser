/**
 * Binary-safe local checkpoints of workspace files.
 *
 * Checkpoints live under `.curser/checkpoints` inside the workspace (or a
 * caller-provided root). Each checkpoint is a directory containing blobs of
 * the captured files plus a `manifest.json`. All writes go through a
 * tmp-file + fsync + rename dance so a crashed process never leaves a
 * half-written checkpoint behind.
 *
 * Conflict detection: the manifest stores the sha256 of every captured file
 * at checkpoint time. Rollback refuses to overwrite a file whose current
 * hash differs from the recorded one unless `force: true` is passed.
 */

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export interface CheckpointFileEntry {
  /** POSIX, workspace-relative path of the captured file. */
  readonly relativePath: string;
  readonly sha256: string;
  readonly size: number;
  readonly blob: string;
}

export interface CheckpointManifest {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string; // ISO 8601 UTC
  readonly files: readonly CheckpointFileEntry[];
}

export interface CheckpointMetadata {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly files: readonly string[];
}

export interface RollbackResult {
  readonly id: string;
  readonly restored: readonly string[];
  readonly forced: boolean;
}

export interface CheckpointStoreOptions {
  /** Overrides the default `<workspaceRoot>/.curser/checkpoints`. */
  readonly checkpointRoot?: string;
}

export class CheckpointConflictError extends Error {
  readonly conflicts: readonly string[];
  constructor(conflicts: readonly string[]) {
    super(`checkpoint rollback refused: ${conflicts.length} file(s) changed since checkpoint: ${conflicts.join(', ')}`);
    this.name = 'CheckpointConflictError';
    this.conflicts = conflicts;
  }
}

const MANIFEST_NAME = 'manifest.json';
const ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

function hashBuffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function toPosix(input: string): string {
  return input.split(path.sep).join('/');
}

export class CheckpointStore {
  private readonly workspaceRoot: string;
  private readonly checkpointRoot: string;

  constructor(workspaceRoot: string, options?: CheckpointStoreOptions) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.checkpointRoot = options?.checkpointRoot !== undefined
      ? path.resolve(options.checkpointRoot)
      : path.join(this.workspaceRoot, '.curser', 'checkpoints');
  }

  /** Captures `files` (absolute or workspace-relative) into a new checkpoint. */
  async createCheckpoint(label: string, files: readonly string[]): Promise<string> {
    if (label.trim() === '') {
      throw new Error('checkpoint label must not be empty');
    }
    const id = randomUUID();
    const dir = path.join(this.checkpointRoot, id);
    await fs.mkdir(dir, { recursive: true });
    try {
      const entries: CheckpointFileEntry[] = [];
      for (let index = 0; index < files.length; index += 1) {
        const { lexical, real } = await this.resolveContained(files[index] ?? '', 'read');
        const buffer = await fs.readFile(real);
        const absolute = lexical;
        const blob = `blob-${index}`;
        await this.atomicWrite(path.join(dir, blob), buffer);
        entries.push({
          relativePath: toPosix(path.relative(this.workspaceRoot, absolute)),
          sha256: hashBuffer(buffer),
          size: buffer.length,
          blob,
        });
      }
      const createdAt = new Date().toISOString();
      const manifest: CheckpointManifest = { id, label, createdAt, files: entries };
      await this.atomicWrite(path.join(dir, MANIFEST_NAME), Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
      return id;
    } catch (error) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Restores a checkpoint. Throws CheckpointConflictError unless force is set. */
  async rollback(id: string, options?: { readonly force?: boolean }): Promise<RollbackResult> {
    const { dir, manifest } = await this.readManifest(id);
    const conflicts: string[] = [];
    const targets: Array<{ absolute: string; entry: CheckpointFileEntry; real?: string }> = [];
    for (const entry of manifest.files) {
      const { lexical, real } = await this.resolveContained(entry.relativePath, 'write');
      const absolute = lexical;
      targets.push({ absolute, entry, real });
      let current: Buffer | null = null;
      try {
        current = await fs.readFile(targets[targets.length - 1]?.real ?? absolute);
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
      if (current === null || hashBuffer(current) !== entry.sha256) {
        conflicts.push(entry.relativePath);
      }
    }
    if (conflicts.length > 0 && options?.force !== true) {
      throw new CheckpointConflictError(conflicts);
    }
    const restored: string[] = [];
    for (const target of targets) {
      const { absolute, entry, real } = target;
      const blob = await fs.readFile(path.join(dir, entry.blob));
      const writeTarget = real ?? absolute;
      if (writeTarget !== absolute) {
        const relViaLexical = path.relative(this.workspaceRoot, writeTarget);
        const relViaRealRoot = path.relative(await fs.realpath(this.workspaceRoot), writeTarget);
        const inside =
          (relViaLexical === '' || (!relViaLexical.startsWith('..') && !path.isAbsolute(relViaLexical))) &&
          (relViaRealRoot === '' || (!relViaRealRoot.startsWith('..') && !path.isAbsolute(relViaRealRoot)));
        if (!inside) {
          throw new Error(`path resolves outside the workspace: ${entry.relativePath}`);
        }
      }
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      await this.atomicWrite(writeTarget, blob);
      restored.push(entry.relativePath);
    }
    return { id, restored, forced: conflicts.length > 0 };
  }

  /** Lists checkpoint metadata, oldest first. */
  async list(): Promise<CheckpointMetadata[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.checkpointRoot);
    } catch (error) {
      if (isNotFound(error)) {
        return [];
      }
      throw error;
    }
    const metadata: CheckpointMetadata[] = [];
    for (const name of names) {
      if (!ID_PATTERN.test(name)) {
        continue;
      }
      try {
        const { manifest } = await this.readManifest(name);
        metadata.push({
          id: manifest.id,
          label: manifest.label,
          createdAt: manifest.createdAt,
          fileCount: manifest.files.length,
          totalBytes: manifest.files.reduce((sum, entry) => sum + entry.size, 0),
          files: manifest.files.map(entry => entry.relativePath),
        });
      } catch {
        // Skip unreadable or corrupt checkpoint directories.
      }
    }
    metadata.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return metadata;
  }

  /** Keeps the newest `keep` checkpoints; returns the number pruned. */
  async prune(keep: number): Promise<number> {
    if (!Number.isInteger(keep) || keep < 0) {
      throw new Error('prune(keep) requires a non-negative integer');
    }
    const metadata = await this.list();
    const removals = metadata.length <= keep ? 0 : metadata.length - keep;
    for (const entry of metadata.slice(0, removals)) {
      await fs.rm(path.join(this.checkpointRoot, entry.id), { recursive: true, force: true });
    }
    return removals;
  }

  private async readManifest(id: string): Promise<{ dir: string; manifest: CheckpointManifest }> {
    if (!ID_PATTERN.test(id)) {
      throw new Error(`invalid checkpoint id: ${id}`);
    }
    const dir = path.join(this.checkpointRoot, id);
    const raw = await fs.readFile(path.join(dir, MANIFEST_NAME), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!isManifest(parsed)) {
      throw new Error(`corrupt checkpoint manifest for id: ${id}`);
    }
    return { dir, manifest: parsed };
  }

  private resolveUnderWorkspace(input: string): string {
    if (input.trim() === '') {
      throw new Error('file path must not be empty');
    }
    const absolute = path.resolve(this.workspaceRoot, input);
    const relative = path.relative(this.workspaceRoot, absolute);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`file is not inside the workspace: ${input}`);
    }
    return absolute;
  }

  /**
   * Restores a checkpoint when every checkpointed file currently matches the bytes
   * recorded in `expectedPostWrite`. Fails closed (CheckpointConflictError) when any
   * file differs or cannot be read; writes nothing in that case. When no expected
   * bytes are supplied for a file, plain conflict semantics apply.
   */
  async rollbackIfUnmodified(
    id: string,
    expectedPostWrite: (entry: CheckpointFileEntry) => Buffer | null,
  ): Promise<RollbackResult> {
    const { dir, manifest } = await this.readManifest(id);
    const targets: Array<{ absolute: string; entry: CheckpointFileEntry; real?: string }> = [];
    for (const entry of manifest.files) {
      const { lexical, real } = await this.resolveContained(entry.relativePath, 'write');
      targets.push({ absolute: lexical, entry, real });
    }
    for (const target of targets) {
      const expected = expectedPostWrite(target.entry);
      if (expected === null) {
        return this.rollback(id);
      }
      const absolute = target.real ?? target.absolute;
      let current: Buffer | null = null;
      try {
        current = await fs.readFile(absolute);
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
      if (current === null || !current.equals(expected)) {
        throw new CheckpointConflictError([target.entry.relativePath]);
      }
    }
    const restored: string[] = [];
    for (const target of targets) {
      const blob = await fs.readFile(path.join(dir, target.entry.blob));
      await fs.mkdir(path.dirname(target.absolute), { recursive: true });
      await this.atomicWrite(target.real ?? target.absolute, blob);
      restored.push(target.entry.relativePath);
    }
    return { id, restored, forced: false };
  }

  private async resolveContained(input: string, mode: 'read' | 'write' = 'read'): Promise<{ lexical: string; real: string }> {
    const absolute = this.resolveUnderWorkspace(input);
    let real = absolute;
    try {
      real = await fs.realpath(absolute);
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
      // Target does not exist yet; use lexical containment only.
      return { lexical: absolute, real: absolute };
    }
    if (mode === 'write') {
      // Confine against the *lexical* workspace root for the real target, tolerating a
      // symlinked workspace root itself (realpath of both sides), so that a symlink
      // *target* inside the workspace is allowed while one pointing outside is refused.
      const realRoot = await fs.realpath(this.workspaceRoot);
      const relViaRealRoot = path.relative(realRoot, real);
      const relViaLexicalRoot = path.relative(this.workspaceRoot, real);
      const inside =
        (relViaRealRoot === '' || (!relViaRealRoot.startsWith('..') && !path.isAbsolute(relViaRealRoot))) &&
        (relViaLexicalRoot === '' || (!relViaLexicalRoot.startsWith('..') && !path.isAbsolute(relViaLexicalRoot)));
      if (!inside) {
        throw new Error(`path resolves outside the workspace: ${input}`);
      }
    }
    return { lexical: absolute, real };
  }

  private async atomicWrite(target: string, contents: Buffer): Promise<void> {
    const tmp = path.join(
      path.dirname(target),
      `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
    );
    const handle = await fs.open(tmp, 'w');
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, target);
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isManifest(value: unknown): value is CheckpointManifest {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || typeof candidate.label !== 'string' || typeof candidate.createdAt !== 'string') {
    return false;
  }
  if (!Array.isArray(candidate.files)) {
    return false;
  }
  return candidate.files.every(entry => {
    if (typeof entry !== 'object' || entry === null) {
      return false;
    }
    const record = entry as Record<string, unknown>;
    return (
      typeof record.relativePath === 'string' &&
      typeof record.sha256 === 'string' &&
      typeof record.size === 'number' &&
      typeof record.blob === 'string'
    );
  });
}
