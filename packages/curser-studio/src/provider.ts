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
  StudioPolicy,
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

export interface VerifyResult {
  readonly ok: boolean;
  readonly detail: string;
}

export interface VerifyFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

export type VerifyFetch = (
  url: string,
  init: {
    readonly method: 'GET';
    readonly headers: Record<string, string>;
    readonly signal?: AbortSignal | undefined;
  },
) => Promise<VerifyFetchResponse>;

const VERIFY_TIMEOUT_MS = 4000;

/**
 * Pings the provider's model-listing endpoint. Never logs, serializes or
 * prints key material; the apiKeyEnv name may travel inside requests but its
 * value is only placed in an auth header at call time. Error details are
 * redacted before they are returned.
 */
export async function verifyProvider(
  providerId: ProviderId,
  configEntry: StudioConfigProvider,
  apiKeyEnv: string | null,
  fetchImpl: VerifyFetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<VerifyResult> {
  const envName = apiKeyEnv;
  const apiKeyValue = envName !== null ? env[envName] : undefined;
  const apiKey = apiKeyValue !== undefined && apiKeyValue !== '' ? apiKeyValue : undefined;

  let url: string;
  const headers: Record<string, string> = {};
  if (providerId === 'ollama') {
    url = `${configEntry.baseUrl.replace(/\/+$/, '')}/api/tags`;
  } else if (providerId === 'openai') {
    url = `${configEntry.baseUrl.replace(/\/+$/, '')}/models`;
    if (apiKey !== undefined) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }
  } else {
    url = `${configEntry.baseUrl.replace(/\/+$/, '')}/v1/models`;
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey !== undefined) {
      headers['x-api-key'] = apiKey;
    }
  }

  let response: VerifyFetchResponse;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `request failed: ${redactSecrets(message)}` };
  }

  if (response.status !== 200 || !response.ok) {
    return { ok: false, detail: `HTTP ${response.status}` };
  }

  let parsed: unknown;
  try {
    const body = await response.text();
    parsed = JSON.parse(body);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `invalid JSON response: ${redactSecrets(message)}` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, detail: 'response body is not a JSON object' };
  }
  const record = parsed as Record<string, unknown>;

  if (providerId === 'ollama') {
    const models = record['models'];
    if (!Array.isArray(models)) {
      return { ok: false, detail: "response JSON is missing the 'models' array" };
    }
    return { ok: true, detail: `reachable — ${models.length} model(s) available` };
  }
  const data = record['data'];
  if (!Array.isArray(data)) {
    return { ok: false, detail: "response JSON is missing the 'data' array" };
  }
  return { ok: true, detail: `reachable — ${data.length} model(s) listed` };
}

export interface EffectivePolicy {
  readonly readOnly: boolean;
  readonly allowedProviders: readonly string[] | null;
  readonly maxStepsLimit: number | null;
  readonly maxOutputTokensLimit: number | null;
}

export interface ApplyPolicyArgs {
  /** Command about to run (e.g. 'apply'). Used for the read-only gate. */
  readonly command?: string;
}

export interface PolicyApplication {
  /** Config with maxSteps / maxOutputTokens clamped to policy limits. */
  readonly config: StudioConfig;
  /** Effective (defaulted) policy. */
  readonly policy: EffectivePolicy;
  /** Policy clamp notes collected at startup; safe to print (no secrets). */
  readonly notes: readonly string[];
  /** False only when args.command === 'apply' and the policy is read-only. */
  readonly canApply: boolean;
}

/**
 * Applies the enterprise policy to a loaded config. Pure and side-effect free:
 * clamps maxSteps / maxOutputTokens to the configured limits and reports what
 * changed. Provider selection restriction is enforced separately in
 * selectProviderId; this function only surfaces the effective policy.
 */
export function applyPolicy(config: StudioConfig, args: ApplyPolicyArgs = {}): PolicyApplication {
  const policy = config.policy;
  const readOnly = policy?.readOnly === true;
  const allowed =
    policy?.allowedProviders !== undefined && policy.allowedProviders.length > 0
      ? [...policy.allowedProviders]
      : null;
  const maxStepsLimit = policy?.maxStepsLimit ?? null;
  const maxOutputTokensLimit = policy?.maxOutputTokensLimit ?? null;

  const notes: string[] = [];
  let maxSteps = config.maxSteps;
  if (maxStepsLimit !== null && maxSteps > maxStepsLimit) {
    notes.push(`policy: maxSteps clamped from ${maxSteps} to ${maxStepsLimit}`);
    maxSteps = maxStepsLimit;
  }
  let maxOutputTokens = config.maxOutputTokens;
  if (maxOutputTokensLimit !== null && maxOutputTokens > maxOutputTokensLimit) {
    notes.push(`policy: maxOutputTokens clamped from ${maxOutputTokens} to ${maxOutputTokensLimit}`);
    maxOutputTokens = maxOutputTokensLimit;
  }

  const effective: EffectivePolicy = {
    readOnly,
    allowedProviders: allowed,
    maxStepsLimit,
    maxOutputTokensLimit,
  };

  const canApply = !(args.command === 'apply' && readOnly);

  const nextConfig: StudioConfig = {
    ...config,
    maxOutputTokens,
    maxSteps,
  };
  return { config: nextConfig, policy: effective, notes, canApply };
}

/** Formats the effective policy for printing. Contains no secret material. */
export function formatPolicy(policy: EffectivePolicy): string {
  const allowed =
    policy.allowedProviders === null ? 'unrestricted' : policy.allowedProviders.join(', ');
  const steps = policy.maxStepsLimit === null ? 'unlimited' : String(policy.maxStepsLimit);
  const tokens = policy.maxOutputTokensLimit === null ? 'unlimited' : String(policy.maxOutputTokensLimit);
  return [
    `readOnly: ${policy.readOnly ? 'true' : 'false'}`,
    `allowedProviders: ${allowed}`,
    `maxStepsLimit: ${steps}`,
    `maxOutputTokensLimit: ${tokens}`,
  ].join('  ');
}

function ensureAllowedByPolicy(id: ProviderId, policy: StudioPolicy | undefined): void {
  const allowed = policy?.allowedProviders;
  if (allowed !== undefined && allowed.length > 0 && !allowed.includes(id)) {
    throw new UsageError(
      `provider '${id}' is not allowed by policy (allowedProviders: ${allowed.join(', ')})`,
    );
  }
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
    ensureAllowedByPolicy(providerFlag, config.policy);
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
    ensureAllowedByPolicy(trimmed, config.policy);
    return trimmed;
  }
  const first = config.providers.find(provider =>
    config.policy?.allowedProviders === undefined ||
    config.policy.allowedProviders.length === 0 ||
    config.policy.allowedProviders.includes(provider.id),
  );
  if (first === undefined) {
    throw new UsageError('no provider is allowed by policy');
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
