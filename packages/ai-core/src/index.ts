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
export { OpenAICompatibleProvider } from './providers/openai-compatible.ts';
export type { FetchLike, OpenAICompatibleConfig } from './providers/openai-compatible.ts';
export { parseEditBlocks, applyHunks } from './edit.ts';
export type { EditHunk, ApplyResult, ApplyStatus } from './edit.ts';
export { AnthropicProvider } from './providers/anthropic.ts';
export type { AnthropicAdapterConfig } from './providers/anthropic.ts';
export { OllamaProvider } from './providers/ollama.ts';
export type { OllamaAdapterConfig } from './providers/ollama.ts';
