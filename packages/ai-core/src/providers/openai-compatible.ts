/**
 * OpenAI-compatible chat-completions adapter.
 *
 * The host supplies a fetch implementation because Node hosts may inject
 * corporate proxy/TLS clients or test doubles. This module never handles a
 * real key directly beyond placing it in the Authorization header for the
 * request being made.
 */

import type {
  ChatChunk,
  ChatRequest,
  ChatResponse,
  ProviderAdapter,
  ProviderCapabilities,
} from '../gateway.ts';
import { redactSecrets } from '../redact.ts';

export type FetchLike = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal | undefined;
  },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface OpenAICompatibleConfig {
  readonly id: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetch?: FetchLike | undefined;
  readonly capabilities?: ProviderCapabilities | undefined;
}

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  supportsStreaming: false,
  supportsTools: true,
  contextWindowTokens: 8192,
};

export class OpenAICompatibleProvider implements ProviderAdapter {
  readonly id: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly capabilityHints: ProviderCapabilities | undefined;

  constructor(config: OpenAICompatibleConfig) {
    this.id = config.id;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.fetchImpl = config.fetch;
    this.capabilityHints = config.capabilities;
  }

  capabilities(): ProviderCapabilities {
    return this.capabilityHints ?? DEFAULT_CAPABILITIES;
  }

  async complete(request: ChatRequest): Promise<ChatResponse> {
    const payload = {
      model: request.model,
      messages: request.messages,
      max_tokens: request.maxOutputTokens,
      temperature: request.temperature ?? 0,
      stream: false,
    };

    const response = await this.doFetch('/chat/completions', payload, request.signal);
    if (!response.ok) {
      throw new Error(`provider ${this.id} failed with HTTP ${response.status}`);
    }

    const parsed = parseChatCompletion(await response.text());
    return {
      text: parsed.text,
      finishReason: parsed.finishReason,
    };
  }

  async *stream(request: ChatRequest): AsyncGenerator<ChatChunk, void, void> {
    const payload = {
      model: request.model,
      messages: request.messages,
      max_tokens: request.maxOutputTokens,
      temperature: request.temperature ?? 0,
      stream: true,
    };

    const response = await this.doFetch('/chat/completions', payload, request.signal);
    if (!response.ok) {
      throw new Error(`provider ${this.id} failed with HTTP ${response.status}`);
    }

    const body = await response.text();
    for (const delta of parseChatSSE(body)) {
      yield { delta, done: false };
    }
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
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
      ...(signal !== undefined ? { signal } : {}),
    });
  }
}

function parseChatCompletion(body: string): { text: string; finishReason: ChatResponse['finishReason'] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw new Error(`invalid JSON from OpenAI-compatible provider: ${errorMessage(error)}`);
  }
  const root = asRecord(parsed);
  const choices = asArray(root['choices']);
  const first = asRecord(choices[0]);
  const message = asRecord(first['message']);
  const finish = typeof first['finish_reason'] === 'string' ? first['finish_reason'] : 'stop';
  return {
    text: typeof message['content'] === 'string' ? message['content'] : '',
    finishReason: normalizeFinishReason(finish),
  };
}

function parseChatSSE(body: string): string[] {
  const out: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) {
      continue;
    }
    const data = line.slice('data:'.length).trim();
    if (data === '[DONE]') {
      continue;
    }
    try {
      const parsed = asRecord(JSON.parse(data));
      const choices = asArray(parsed['choices']);
      const first = asRecord(choices[0]);
      const delta = asRecord(first['delta']);
      if (typeof delta['content'] === 'string') {
        out.push(delta['content']);
      }
    } catch {
      // Ignore keepalive or malformed SSE lines; hosts can surface raw errors upstream.
    }
  }
  return out;
}

function normalizeFinishReason(reason: string): ChatResponse['finishReason'] {
  switch (reason) {
    case 'length':
      return 'length';
    case 'cancelled':
      return 'cancelled';
    case 'content_filter':
    case 'error':
      return 'error';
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
