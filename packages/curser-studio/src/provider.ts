/**
 * Provider selection and chat execution for Curser Studio.
 *
 * Selection order: --provider flag, CURSER_PROVIDER env var, then the first
 * configured provider. API keys are resolved from the env-var names stored in
 * the config at request time; values are never logged, serialized or printed.
 * When the env var is missing or empty, the request is issued without an
 * authorization or x-api-key header. Ollama never needs a key.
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
import type {
  ChatMessage,
  ChatRequest,
  ProviderAdapter,
} from '../../ai-core/src/gateway.ts';
import { redactSecrets } from '../../ai-core/src/redact.ts';
import {
  readApiKey,
  requireKnownProviderId,
  resolveApiKeyEnvName,
} from './config.ts';
import type {
  ProviderId,
  StudioConfig,
  StudioConfigProvider,
} from './types.ts';

/** Fatal CLI usage/selection problem; maps to exit code 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface AskOptions {
  readonly prompt: string;
  readonly config: StudioConfig;
  readonly provider: StudioConfigProvider;
  /** Injectable fetch for tests; defaults to the global fetch. */
  readonly fetch?: FetchLike | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Injected clock for deterministic tests. */
  readonly now?: () => number;
}

export interface AskResult {
  /** Redacted text safe for printing. Never contains secrets. */
  readonly text: string;
  readonly elapsedMs: number;
  /** Rough token estimate: characters / 4. */
  readonly estimatedTokens: number;
  readonly providerId: ProviderId;
  readonly model: string;
}

/** Picks the provider id from flag, then CURSER_PROVIDER env, then config order. */
export function selectProviderId(
  providerFlag: ProviderId | null,
  env: NodeJS.ProcessEnv,
  config: StudioConfig,
): ProviderId {
  const fromEnv = env['CURSER_PROVIDER'];
  if (providerFlag !== null) {
    ensureConfigured(providerFlag, config);
    return providerFlag;
  }
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    const trimmed = fromEnv.trim();
    try {
      requireKnownProviderId(trimmed);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new UsageError(`CURSER_PROVIDER: ${detail}`);
    }
    ensureConfigured(trimmed, config);
    return trimmed;
  }
  const first = config.providers[0];
  if (first === undefined) {
    throw new UsageError('no providers configured');
  }
  return first.id;
}

function ensureConfigured(id: ProviderId, config: StudioConfig): void {
  const found = config.providers.find(provider => provider.id === id);
  if (found === undefined) {
    throw new UsageError(`provider '${id}' is not present in the studio config`);
  }
}

export function findProvider(config: StudioConfig, id: ProviderId): StudioConfigProvider {
  const found = config.providers.find(provider => provider.id === id);
  if (found === undefined) {
    throw new UsageError(`provider '${id}' is not present in the studio config`);
  }
  return found;
}

const globalFetch: FetchLike = (url, init) =>
  globalThis.fetch(url, init as Parameters<typeof fetch>[1]) as ReturnType<FetchLike>;

/** Removes credential headers so no secret or placeholder is sent upstream. */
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

/**
 * Builds the adapter for a configured provider. A missing or empty env var
 * results in a request without auth headers; nothing is fabricated.
 */
export function createAdapter(
  provider: StudioConfigProvider,
  fetchImpl: FetchLike | undefined,
  env: NodeJS.ProcessEnv,
): ProviderAdapter {
  const base = fetchImpl ?? globalFetch;
  if (provider.id === 'ollama') {
    return new OllamaProvider({ id: provider.id, baseUrl: provider.baseUrl, fetch: base });
  }
  const envName = resolveApiKeyEnvName(provider);
  const apiKey = readApiKey(envName, env);
  const sendWithoutAuth = apiKey === undefined;
  const wire = sendWithoutAuth ? withoutAuthHeaders(base) : base;
  if (provider.id === 'openai') {
    return new OpenAICompatibleProvider({
      id: provider.id,
      baseUrl: provider.baseUrl,
      apiKey: apiKey ?? '',
      fetch: wire,
    });
  }
  return new AnthropicProvider({
    id: provider.id,
    baseUrl: provider.baseUrl,
    apiKey: apiKey ?? '',
    fetch: wire,
  });
}

/**
 * Sends the prompt to the chosen provider and returns redacted output.
 * The outgoing message content is redacted before serialization, so secrets
 * pasted into the prompt are never transmitted.
 */
export async function runAsk(options: AskOptions): Promise<AskResult> {
  const { config, provider, prompt } = options;
  if (prompt.trim() === '') {
    throw new UsageError(':ask requires a prompt');
  }
  const now = options.now ?? (() => Date.now());
  const env = options.env ?? process.env;
  const adapter = createAdapter(provider, options.fetch, env);
  const redactedPrompt = redactSecrets(prompt);
  const messages: readonly ChatMessage[] = [{ role: 'user', content: redactedPrompt }];
  const request: ChatRequest = {
    model: config.model,
    messages,
    maxOutputTokens: config.maxOutputTokens,
    temperature: config.temperature,
  };
  const started = now();
  const response = await adapter.complete(request);
  const elapsedMs = Math.max(0, now() - started);
  const text = redactSecrets(response.text);
  return {
    text,
    elapsedMs,
    estimatedTokens: Math.max(1, Math.ceil((redactedPrompt.length + text.length) / 4)),
    providerId: provider.id,
    model: config.model,
  };
}
