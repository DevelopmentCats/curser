/**
 * Minimal Anthropic Messages API adapter (`/v1/messages`).
 *
 * Non-streaming path implemented for parity with the OpenAI-compatible
 * `complete()` contract; streaming is left out of this surface until the
 * recorded fixtures for the Anthropic SSE format are settled.
 */

import type {
  ChatChunk,
  ChatRequest,
  ChatResponse,
  ProviderAdapter,
  ProviderCapabilities,
} from '../gateway.ts';
import { redactSecrets } from '../redact.ts';
import type { FetchLike } from './openai-compatible.ts';

export interface AnthropicAdapterConfig {
  readonly id: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly anthropicVersion?: string;
  readonly fetch?: FetchLike | undefined;
  readonly capabilities?: ProviderCapabilities | undefined;
}

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  supportsStreaming: false,
  supportsTools: true,
  contextWindowTokens: 200000,
};

export class AnthropicProvider implements ProviderAdapter {
  readonly id: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly anthropicVersion: string;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly capabilityHints: ProviderCapabilities | undefined;

  constructor(config: AnthropicAdapterConfig) {
    this.id = config.id;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.anthropicVersion = config.anthropicVersion ?? '2023-06-01';
    this.fetchImpl = config.fetch;
    this.capabilityHints = config.capabilities;
  }

  capabilities(): ProviderCapabilities {
    return this.capabilityHints ?? DEFAULT_CAPABILITIES;
  }

  async complete(request: ChatRequest): Promise<ChatResponse> {
    const payload = {
      model: request.model,
      max_tokens: request.maxOutputTokens,
      temperature: request.temperature ?? 0,
      messages: request.messages.map(message => ({
        role: message.role === 'tool' ? 'user' : message.role,
        content: [{ type: 'text', text: message.content }],
      })),
    };

    const response = await this.doFetch('/v1/messages', payload, request.signal);
    if (!response.ok) {
      throw new Error(`provider ${this.id} failed with HTTP ${response.status}`);
    }

    const parsed = parseMessagesResponse(await response.text());
    return { text: parsed.text, finishReason: parsed.finishReason };
  }

  async *stream(request: ChatRequest): AsyncGenerator<ChatChunk, void, void> {
    // Deliberately unimplemented until recorded fixtures land in tests.
    const response = await this.complete(request);
    yield { delta: response.text, done: false };
    yield { delta: '', done: true };
  }

  private doFetch(path: string, payload: unknown, signal?: AbortSignal) {
    if (!this.fetchImpl) {
      throw new Error(`provider ${this.id} requires an injected fetch implementation`);
    }
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': this.anthropicVersion,
      },
      body: JSON.stringify(payload),
      ...(signal !== undefined ? { signal } : {}),
    });
  }
}

function parseMessagesResponse(body: string): { text: string; finishReason: ChatResponse['finishReason'] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw new Error(`invalid JSON from Anthropic provider: ${errorMessage(error)}`);
  }
  const root = asRecord(parsed);
  const content = asArray(root['content']);
  const text = content
    .map(block => asRecord(block))
    .filter(block => block['type'] === 'text' && typeof block['text'] === 'string')
    .map(block => String(block['text']))
    .join('');
  const stopReason = typeof root['stop_reason'] === 'string' ? root['stop_reason'] : 'end_turn';
  return {
    text,
    finishReason: normalizeFinishReason(stopReason),
  };
}

function normalizeFinishReason(reason: string): ChatResponse['finishReason'] {
  switch (reason) {
    case 'max_tokens':
      return 'length';
    case 'stop_sequence':
    case 'end_turn':
      return 'stop';
    default:
      return 'stop';
  }
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function errorMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}
