/**
 * Minimal Ollama native chat adapter (`/api/chat`).
 *
 * Non-streaming path implemented for parity with the OpenAI-compatible
 * `complete()` contract; streaming honors Ollama's newline-delimited JSON.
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

export interface OllamaAdapterConfig {
  readonly id: string;
  readonly baseUrl: string;
  readonly fetch?: FetchLike | undefined;
  readonly capabilities?: ProviderCapabilities | undefined;
}

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  supportsStreaming: true,
  supportsTools: false,
  contextWindowTokens: 4096,
};

export class OllamaProvider implements ProviderAdapter {
  readonly id: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly capabilityHints: ProviderCapabilities | undefined;

  constructor(config: OllamaAdapterConfig) {
    this.id = config.id;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = config.fetch;
    this.capabilityHints = config.capabilities;
  }

  capabilities(): ProviderCapabilities {
    return this.capabilityHints ?? DEFAULT_CAPABILITIES;
  }

  async complete(request: ChatRequest): Promise<ChatResponse> {
    const payload = {
      model: request.model,
      stream: false,
      messages: request.messages.map(message => ({ role: message.role, content: message.content })),
      options: { num_predict: request.maxOutputTokens },
    };

    const response = await this.doFetch('/api/chat', payload, request.signal);
    if (!response.ok) {
      throw new Error(`provider ${this.id} failed with HTTP ${response.status}`);
    }

    const parsed = parseOllamaResponse(await response.text());
    return { text: parsed.text, finishReason: parsed.finishReason };
  }

  async *stream(request: ChatRequest): AsyncGenerator<ChatChunk, void, void> {
    const payload = {
      model: request.model,
      stream: true,
      messages: request.messages.map(message => ({ role: message.role, content: message.content })),
      options: { num_predict: request.maxOutputTokens },
    };

    const response = await this.doFetch('/api/chat', payload, request.signal);
    if (!response.ok) {
      throw new Error(`provider ${this.id} failed with HTTP ${response.status}`);
    }

    const body = await response.text();
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed === '') {
        continue;
      }
      const parsedLine = parseOllamaLine(trimmed);
      if (parsedLine) {
        yield { delta: parsedLine.delta, done: parsedLine.done };
      }
    }
    yield { delta: '', done: true };
  }

  private doFetch(path: string, payload: unknown, signal?: AbortSignal) {
    if (!this.fetchImpl) {
      throw new Error(`provider ${this.id} requires an injected fetch implementation`);
    }
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      ...(signal !== undefined ? { signal } : {}),
    });
  }
}

function parseOllamaResponse(body: string): { text: string; finishReason: ChatResponse['finishReason'] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw new Error(`invalid JSON from Ollama provider: ${errorMessage(error)}`);
  }
  const root = asRecord(parsed);
  const message = asRecord(root['message']);
  const done = root['done'] === true;
  return {
    text: typeof message['content'] === 'string' ? message['content'] : '',
    finishReason: done ? 'stop' : 'stop',
  };
}

function parseOllamaLine(line: string): { delta: string; done: boolean } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  const message = asRecord(root['message']);
  const delta = typeof message['content'] === 'string' ? message['content'] : '';
  return { delta, done: root['done'] === true };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function errorMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}
