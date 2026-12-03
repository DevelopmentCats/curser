/**
 * Editor-facing contract for the AI harness.
 *
 * `ai-core` never imports an editor API. Instead the host (fork editor, Monaco
 * shell, CLI, or test harness) implements these interfaces and passes them in.
 */

export interface Disposable {
  dispose(): void;
}

export interface WorkspacePath {
  /** Absolute filesystem path. */
  readonly absolute: string;
  /** Workspace-relative path, using POSIX separators. */
  readonly relative: string;
}

export interface TextDocumentRef {
  readonly path: WorkspacePath;
  readonly languageId: string;
  /** Version number that changes on every edit; used to reject stale approvals. */
  readonly version: number;
}

export interface IDE {
  /** Root paths of the current workspace folders. */
  workspaceRoots(): Promise<WorkspacePath[]>;

  readFile(path: WorkspacePath): Promise<string | null>;

  /**
   * Applies a full-file replacement. The host is responsible for showing a
   * diff preview to the user before committing the change when in
   * propose-and-apply mode; hosts in auto-apply mode should still honor
   * {@link PermissionDecision}.
   */
  writeFile(path: WorkspacePath, contents: string): Promise<void>;

  /** Runs a read-only text search across the workspace. */
  searchText(query: string, options?: { maxResults?: number }): Promise<WorkspacePath[]>;

  /** Reads the currently selected/active document, if any. */
  activeDocument(): Promise<TextDocumentRef | null>;

  /** Emits an audit event; implementation may write to a local log. */
  audit(event: AuditEvent): void;
}

export type AuditEventKind =
  | 'model.request'
  | 'model.response'
  | 'tool.call'
  | 'tool.result'
  | 'permission.decision'
  | 'edit.apply'
  | 'error';

export interface AuditEvent {
  readonly kind: AuditEventKind;
  readonly timestamp: string; // ISO 8601 UTC
  readonly summary: string;
  /** Already redacted; never contains secrets. */
  readonly data?: Record<string, string | number | boolean>;
}
