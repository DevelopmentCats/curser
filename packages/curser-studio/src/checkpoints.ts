/**
 * Checkpoint helpers for Curser Studio sessions.
 *
 * Wires ai-core's CheckpointStore into the reviewed `:apply` flow and the
 * `:checkpoint` / `:undo` commands. Ordering guarantees:
 *
 * - A checkpoint of the target file is created BEFORE any reviewed edit is
 *   committed; if checkpoint creation fails, the file is left untouched.
 * - `:undo` rolls back via CheckpointStore's conflict detection and refuses
 *   to overwrite files that changed since the checkpoint.
 *
 * No checkpoint contents are ever printed; only metadata (id, label,
 * createdAt, fileCount, totalBytes) is surfaced, with secret-like strings
 * redacted.
 */

import {
  CheckpointStore,
  CheckpointConflictError,
  type CheckpointMetadata,
} from '../../ai-core/src/services/checkpoint-store.ts';
import { redactSecrets } from '../../ai-core/src/redact.ts';
import { commitEdit, type EditProposal } from './editor.ts';

export interface AppliedCheckpoint {
  /** Full checkpoint id (a UUID). Safe to print; it is not a secret. */
  readonly checkpointId: string;
  /** Workspace-relative POSIX path of the file that was checkpointed. */
  readonly relativeFile: string;
}

export interface UndoOutcome {
  /** Full id of the checkpoint that was rolled back. */
  readonly checkpointId: string;
  /** Workspace-relative POSIX paths restored by the rollback. */
  readonly restored: readonly string[];
}

export interface UndoOptions {
  /**
   * Bytes expected on disk after the reviewed apply that created this checkpoint.
   * When provided and every file currently matches, rollback restores the pre-apply
   * bytes without further confirmation. When a file differs, UndoConflictError is thrown.
   */
  readonly expectedPostWrite?: ReadonlyMap<string, Buffer>;
}

/** Raised when a rollback would overwrite files that no longer match the expected post-apply bytes. */
export class UndoConflictError extends Error {
  readonly conflicts: readonly string[];
  readonly checkpointId: string;

  constructor(checkpointId: string, conflicts: readonly string[]) {
    super(
      `checkpoint rollback refused: file(s) changed since checkpoint ${checkpointId}: ${conflicts.join(', ')}`,
    );
    this.name = 'UndoConflictError';
    this.conflicts = conflicts;
    this.checkpointId = checkpointId;
  }
}

function createStore(workspaceRoot: string): CheckpointStore {
  return new CheckpointStore(workspaceRoot);
}

/**
 * Checkpoints `proposal.relativeFile`, then commits the reviewed proposal.
 * The checkpoint captures the PRE-EDIT contents; if creation fails, the
 * file is not written and the error propagates.
 */
export async function applyWithCheckpoint(
  workspaceRoot: string,
  proposal: EditProposal,
): Promise<AppliedCheckpoint> {
  const store = createStore(workspaceRoot);
  const checkpointId = await store.createCheckpoint(
    `pre-apply ${proposal.relativeFile}`,
    [proposal.relativeFile],
  );
  commitEdit(workspaceRoot, proposal);
  return { checkpointId, relativeFile: proposal.relativeFile };
}

/** Records the expected post-apply bytes for :undo; keyed by workspace-relative path. */
export function expectedPostApplyBytes(proposal: EditProposal): ReadonlyMap<string, Buffer> {
  return new Map([[proposal.relativeFile, Buffer.from(proposal.proposed, 'utf8')]]);
}

/** Lists checkpoint metadata, oldest first. Contents are never read. */
export async function listCheckpointEntries(
  workspaceRoot: string,
): Promise<CheckpointMetadata[]> {
  return createStore(workspaceRoot).list();
}

/**
 * Rolls back a checkpoint. When `checkpointId` is omitted, the most recent
 * checkpoint is used. Pass `options.expectedPostWrite` (the bytes the reviewed apply
 * produced, keyed by workspace-relative path) to restore deterministically; undo then
 * fails closed if the file was touched after apply. Without it, plain conflict
 * semantics apply (bytes must still match the pre-apply checkpoint to restore).
 */
export async function undoCheckpoint(
  workspaceRoot: string,
  checkpointId?: string,
  options?: UndoOptions,
): Promise<UndoOutcome> {
  const store = createStore(workspaceRoot);
  let id = checkpointId;
  if (id === undefined) {
    const entries = await store.list();
    const mostRecent = entries[entries.length - 1];
    if (mostRecent === undefined) {
      throw new Error('no checkpoints recorded — nothing to undo');
    }
    id = mostRecent.id;
  }
  try {
    if (options?.expectedPostWrite !== undefined) {
      const result = await store.rollbackIfUnmodified(id, entry => {
        const expected = options.expectedPostWrite?.get(entry.relativePath);
        return expected ?? null;
      });
      return { checkpointId: id, restored: result.restored };
    }
    const result = await store.rollback(id);
    return { checkpointId: id, restored: result.restored };
  } catch (error) {
    if (error instanceof CheckpointConflictError) {
      throw new UndoConflictError(id, error.conflicts);
    }
    throw error;
  }
}

/** Formats one metadata line for `:checkpoint`. No secrets are included. */
export function formatCheckpointEntry(entry: CheckpointMetadata): string {
  return (
    `  ${entry.id} label=${redactSecrets(entry.label)}`
    + ` createdAt=${entry.createdAt}`
    + ` fileCount=${entry.fileCount}`
    + ` totalBytes=${entry.totalBytes}`
  );
}
