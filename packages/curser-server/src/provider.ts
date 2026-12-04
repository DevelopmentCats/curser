/**
 * Provider adapter selection for the server. Keys come from CURSER_API_KEY
 * only; values are never logged or serialized. When CURSER_API_KEY is unset,
 * requests are sent without authorization headers (Ollama needs none).
 */

import {
  AnthropicProvider,
} from '../../ai-core/src/providers/anthropic.ts';
import {
  OllamaProvider,
} from '../../ai-core/src/providers/ollama.ts';
import {
  OpenAICompatibleProvider,
  type FetchLike,
} from '../../ai-core/src/providers/openai-compatible.ts';
import type { ProviderAdapter } from '../../ai-core/src/gateway.ts';
import type { ServerConfig } from './types.ts';
import { readProviderApiKey } from './config.ts';

export const globalFetch: FetchLike = (url, init) =>
  globalThis.fetch(url, init as Parameters<typeof fetch>[1]) as ReturnType<FetchLike>;

export interface AdapterOptions {
  readonly fetch?: FetchLike | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/** Builds the adapter for the configured provider. */
export function createProviderAdapter(
  config: ServerConfig,
  options: AdapterOptions = {},
): ProviderAdapter {
  const env = options.env ?? process.env;
  const base = options.fetch ?? globalFetch;

  if (config.provider === 'ollama') {
    return new OllamaProvider({ id: 'ollama', baseUrl: config.baseUrl, fetch: base });
  }

  const apiKey = readProviderApiKey(env);
  if (config.provider === 'openai-compatible') {
    return new OpenAICompatibleProvider({
      id: 'openai-compatible',
      baseUrl: config.baseUrl,
      apiKey: apiKey ?? '',
      fetch: apiKey === undefined ? withoutAuthHeaders(base) : base,
    });
  }
  return new AnthropicProvider({
    id: 'anthropic',
    baseUrl: config.baseUrl,
    apiKey: apiKey ?? '',
    fetch: apiKey === undefined ? withoutAuthHeaders(base) : base,
  });
}

/** Strips credential headers so no placeholder is sent upstream. */
export function withoutAuthHeaders(base: FetchLike): FetchLike {
  return (url, init) => {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(init.headers)) {
      if (key.toLowerCase() === 'authorization' || key.toLowerCase() === 'x-api-key') {
        continue;
      }
      headers[key] = value;
    }
    return base(url, { ...init, headers });
  };
}
