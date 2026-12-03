/**
 * Gateway types shared by all provider adapters.
 *
 * This file defines the canonical request/response shape only. Adapters
 * live in `providers/` and translate to/from provider-specific wire formats.
 */

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  readonly role: ChatRole;
  readonly content: string;
  /** Present when role === 'tool'. */
  readonly toolCallId?: string;
}

export interface ChatRequest {
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  /** Explicit token budget for the completion; adapters must not exceed it. */
  readonly maxOutputTokens: number;
  /** 0 = deterministic as the provider allows. */
  readonly temperature?: number;
  readonly signal?: AbortSignal;
}

export interface ChatChunk {
  readonly delta: string;
  readonly done: boolean;
}

export interface ChatResponse {
  readonly text: string;
  readonly finishReason: 'stop' | 'length' | 'cancelled' | 'error';
}

export interface ProviderCapabilities {
  readonly supportsStreaming: boolean;
  readonly supportsTools: boolean;
  readonly contextWindowTokens: number;
}

export interface ProviderAdapter {
  readonly id: string;
  capabilities(): ProviderCapabilities;
  complete(request: ChatRequest): Promise<ChatResponse>;
  stream(request: ChatRequest): AsyncGenerator<ChatChunk, void, void>;
}
