/**
 * Shared literal types for Curser Studio.
 */

export type ProviderFlag = 'ollama' | 'openai' | 'anthropic';

export type ProviderId = ProviderFlag;

export interface StudioFlags {
  readonly workspaceRoot: string;
  readonly providerFlag: ProviderFlag | null;
  readonly help: boolean;
}

export interface StudioConfigProvider {
  /** Display name for the provider entry. */
  readonly name: string;
  /** Identifier used for selection: ollama, openai or anthropic. */
  readonly id: ProviderId;
  /** Base URL for the provider API. No credentials belong here. */
  readonly baseUrl: string;
  /** Name of the environment variable holding the API key. Never the key itself. */
  readonly apiKeyEnv: string | null;
}

export interface StudioPolicy {
  /** When true, the studio refuses to write edits via :apply. */
  readonly readOnly?: boolean;
  /** Restricts provider selection to these ids. Absent or empty means no restriction. */
  readonly allowedProviders?: readonly string[];
  /** Upper bound for StudioConfig.maxSteps. */
  readonly maxStepsLimit?: number;
  /** Upper bound for StudioConfig.maxOutputTokens. */
  readonly maxOutputTokensLimit?: number;
}

export interface StudioConfig {
  readonly providers: readonly StudioConfigProvider[];
  readonly model: string;
  readonly temperature: number;
  readonly maxOutputTokens: number;
  readonly maxSteps: number;
  /** Optional enterprise policy. Absent means safe defaults (readOnly=false). */
  readonly policy?: StudioPolicy;
}

export type ParsedCommand =
  | { readonly kind: 'help' }
  | { readonly kind: 'ls' }
  | { readonly kind: 'ask'; readonly prompt: string }
  | { readonly kind: 'edit'; readonly relativeFile: string }
  | { readonly kind: 'apply' }
  | { readonly kind: 'discard' }
  | { readonly kind: 'checkpoint' }
  | { readonly kind: 'undo'; readonly checkpointId?: string }
  | { readonly kind: 'quit' }
  | { readonly kind: 'unknown'; readonly raw: string };

export interface ChangedFile {
  readonly path: string;
  readonly status:
    | 'added'
    | 'deleted'
    | 'modified'
    | 'renamed'
    | 'copied'
    | 'untracked'
    | 'unmerged'
    | 'other';
  readonly staged: boolean;
  readonly porcelain: string;
}

export interface ReviewSession {
  readonly relativeFile: string;
  readonly targetPath: string;
  readonly original: string;
  readonly proposed: string;
}
