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
export { CheckpointStore, CheckpointConflictError } from './services/checkpoint-store.ts';
export type { CheckpointMetadata } from './services/checkpoint-store.ts';
export { PatchEngine, parseUnifiedDiff, applyUnifiedDiff } from './services/patch-engine.ts';
export type { RollbackResult, CheckpointFileEntry, CheckpointManifest, CheckpointStoreOptions } from './services/checkpoint-store.ts';
export type { AgentToolCallRecord, AgentRunStep, AgentRunOptions } from './runtime/agent-runtime.ts';
export type { RuntimeTool, ToolExecuteContext, ToolInvocationResult, ToolHandler, ToolParameterType, ToolParameterProperty, ToolParametersSchema } from './runtime/tools.ts';
export type { ParsedUnifiedDiff, UnifiedHunk, UnifiedHunkLine } from './services/patch-engine.ts';
export type { CheckpointManifest as PatchCheckpointManifest } from './services/checkpoint-store.ts';
export { parsePorcelainZ } from './services/git-status.ts';
export { GitStatus } from './services/git-status.ts';
export type { GitChangedFile, GitChangeStatus, StageSummary } from './services/git-status.ts';
export { AgentRuntime } from './runtime/agent-runtime.ts';
export type { AgentRuntimeConfig, AgentRunResult, AgentRunStatus } from './runtime/agent-runtime.ts';
export { defaultToolDefs, validateToolDefinitions, resolveInsideRoots } from './runtime/tools.ts';
export { RepoMap } from './services/repo-map.ts';
export type { RepoMapEntry } from './services/repo-map.ts';
export { createIgnoreMatcher, loadCurserignore, parseIgnoreLines, isValidIgnoreRelPath, CURSERIGNORE_RELATIVE_PATH, MAX_IGNORE_LINE_BYTES } from './services/ignore.ts';
export type { CurserIgnore, IgnoreRule } from './services/ignore.ts';
export { McpApprovals } from './services/mcp-approvals.ts';
export type { McpServerRegistration, McpApprovalSummary, McpAccessKind } from './services/mcp-approvals.ts';
export { LocalEmbeddings } from './services/embeddings.ts';
export type { CorpusItem, ScoredId } from './services/embeddings.ts';
