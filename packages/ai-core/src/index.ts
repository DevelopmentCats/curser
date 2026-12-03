// Public surface of @developmentcats/ai-core.
export type {
  IDE,
  Disposable,
  TextDocumentRef,
  WorkspacePath,
  AuditEvent,
  AuditEventKind,
} from './ide.ts';
export { AppendOnlyAuditLog, InMemoryAuditSink, type AuditSink } from './audit.ts';
export { PermissionEngine, defaultPermissionPolicy } from './permission.ts';
export type {
  PermissionRequest,
  PermissionDecision,
  PermissionPolicy,
  ToolKind,
  PermissionScope,
} from './permission.ts';
export { redactSecrets, containsSecret } from './redact.ts';
export type {
  ChatMessage,
  ChatRole,
  ChatRequest,
  ChatChunk,
  ChatResponse,
  ProviderAdapter,
  ProviderCapabilities,
} from './gateway.ts';
