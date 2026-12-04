/**
 * Shared literal types for @developmentcats/curser-server.
 */

export type ProviderKind = 'ollama' | 'openai-compatible' | 'anthropic';

export interface ServerConfig {
  /** Bearer token required for the API. Read from CURSER_SERVER_TOKEN only. */
  readonly token: string;
  /** Absolute path of the workspace root served by /api/files. */
  readonly workspaceRoot: string;
  readonly provider: ProviderKind;
  /** Base URL for the provider HTTP API. No credentials belong here. */
  readonly baseUrl: string;
  readonly model: string;
  readonly maxOutputTokens: number;
  /** When true (default) the server exposes no write surface. */
  readonly readOnly: boolean;
  /** Bind address for the HTTP listener. Defaults to 127.0.0.1. */
  readonly bind: string;
}

export interface HealthResponse {
  readonly status: 'ok';
}

export interface AskSuccessResponse {
  readonly text: string;
  readonly elapsedMs: number;
  readonly estimatedTokens: number;
}

export interface FilesResponse {
  /** Relative posix paths, redacted for display. Never absolute paths. */
  readonly files: readonly string[];
  /** True when more than the maximum number of entries matched. */
  readonly truncated: boolean;
}

export interface ErrorResponse {
  readonly error: string;
}
