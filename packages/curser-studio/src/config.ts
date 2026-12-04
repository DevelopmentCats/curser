/**
 * Local provider configuration for Curser Studio.
 *
 * The config lives at `<workspaceRoot>/.curser/config.json`. It stores only
 * environment variable *names* for API keys — never secret values. Serialized
 * config is safe to print; key material is only read from the environment at
 * request time.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { redactSecrets } from '../../ai-core/src/redact.ts';
import type { ProviderId, StudioConfig, StudioConfigProvider, StudioPolicy } from './types.ts';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const CONFIG_RELATIVE_PATH = '.curser/config.json';

export const KNOWN_PROVIDER_IDS: readonly ProviderId[] = ['ollama', 'openai', 'anthropic'];

export interface ConfigLoadResult {
  readonly config: StudioConfig;
  readonly path: string;
  readonly created: boolean;
}

const DEFAULT_CONFIG: StudioConfig = {
  providers: [
    {
      name: 'Ollama (local)',
      id: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      apiKeyEnv: null,
    },
  ],
  model: 'llama3.2',
  temperature: 0.2,
  maxOutputTokens: 512,
  maxSteps: 1,
};

export function defaultConfig(): StudioConfig {
  return cloneConfig(DEFAULT_CONFIG);
}

export function configPathFor(workspaceRoot: string): string {
  return join(workspaceRoot, CONFIG_RELATIVE_PATH);
}

export function loadConfig(workspaceRoot: string): ConfigLoadResult {
  const path = configPathFor(workspaceRoot);
  if (!existsSync(path)) {
    const config = defaultConfig();
    saveConfig(workspaceRoot, config);
    return { config, path, created: true };
  }
  const raw = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(
      `failed to parse ${CONFIG_RELATIVE_PATH}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
    );
  }
  const config = parseConfig(parsed);
  return { config, path, created: false };
}

export function saveConfig(workspaceRoot: string, config: StudioConfig): string {
  const path = configPathFor(workspaceRoot);
  mkdirSync(dirname(path), { recursive: true });
  // Serialization contains env-var names only; secrets never touch disk here.
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return path;
}

export function serializeConfig(config: StudioConfig): string {
  return JSON.stringify(config, null, 2);
}

export function parseConfig(value: unknown): StudioConfig {
  const root = asRecord(value);
  const providersValue = root['providers'];
  if (!Array.isArray(providersValue) || providersValue.length === 0) {
    throw new ConfigError(`${CONFIG_RELATIVE_PATH} must list at least one provider`);
  }
  const providers: StudioConfigProvider[] = providersValue.map((entry, index) =>
    parseProvider(entry, index),
  );
  for (const provider of providers) {
    requireKnownProviderId(provider.id);
  }
  return {
    providers,
    model: readNonEmptyString(root, 'model', 'model'),
    temperature: readFiniteNumber(root, 'temperature', 'temperature'),
    maxOutputTokens: readPositiveInteger(root, 'maxOutputTokens', 'maxOutputTokens'),
    maxSteps: readPositiveInteger(root, 'maxSteps', 'maxSteps'),
    ...parsePolicyField(root['policy']),
  };
}

export function requireKnownProviderId(id: string): asserts id is ProviderId {
  if (id !== 'ollama' && id !== 'openai' && id !== 'anthropic') {
    throw new ConfigError(`unsupported provider id: ${redactSecrets(id)}`);
  }
}

/**
 * Resolves the env-var name that should hold the API key for a provider.
 * Returns null when no env var is required (Ollama). Throws when the named
 * env var is not set; the message never includes any secret value.
 */
export function resolveApiKeyEnvName(provider: StudioConfigProvider): string | null {
  if (provider.apiKeyEnv === null) {
    if (provider.id === 'ollama') {
      return null;
    }
    throw new ConfigError(
      `provider ${provider.id} is missing apiKeyEnv in ${CONFIG_RELATIVE_PATH}`,
    );
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.apiKeyEnv)) {
    throw new ConfigError(
      `provider ${provider.id} has an invalid apiKeyEnv name in ${CONFIG_RELATIVE_PATH}`,
    );
  }
  return provider.apiKeyEnv;
}

export function readApiKey(envName: string | null, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (envName === null) {
    return undefined;
  }
  const value = env[envName];
  if (value === undefined || value === '') {
    return undefined;
  }
  return value;
}

/**
 * Parses the optional `policy` object. Defaults: readOnly=false,
 * allowedProviders=null (no restriction), limits absent. Never stores
 * undefined values; absent fields stay absent on the returned object.
 */
function parsePolicyField(value: unknown): { policy?: StudioPolicy } {
  if (value === undefined || value === null) {
    return {};
  }
  const record = asRecord(value);
  const readOnlyValue = record['readOnly'];
  if (readOnlyValue !== undefined && typeof readOnlyValue !== 'boolean') {
    throw new ConfigError('policy.readOnly must be a boolean');
  }
  const readOnly = readOnlyValue === true;

  const allowedValue = record['allowedProviders'];
  let allowedProviders: readonly string[] | null = null;
  if (allowedValue !== undefined && allowedValue !== null) {
    if (!Array.isArray(allowedValue)) {
      throw new ConfigError('policy.allowedProviders must be an array of provider ids');
    }
    const ids: string[] = [];
    for (const [index, entry] of allowedValue.entries()) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        throw new ConfigError(`policy.allowedProviders[${index}] must be a non-empty string`);
      }
      const id = entry.trim();
      requireKnownProviderId(id);
      if (!ids.includes(id)) {
        ids.push(id);
      }
    }
    allowedProviders = ids;
  }

  const maxStepsLimit = readOptionalPositiveInteger(record, 'maxStepsLimit', 'policy.maxStepsLimit');
  const maxOutputTokensLimit = readOptionalPositiveInteger(record, 'maxOutputTokensLimit', 'policy.maxOutputTokensLimit');

  const policy: StudioPolicy = {
    readOnly,
    ...(allowedProviders !== null ? { allowedProviders } : {}),
    ...(maxStepsLimit !== undefined ? { maxStepsLimit } : {}),
    ...(maxOutputTokensLimit !== undefined ? { maxOutputTokensLimit } : {}),
  };
  return { policy };
}

function readOptionalPositiveInteger(record: Record<string, unknown>, key: string, field: string): number | undefined {
  const value = record[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`${field} must be a positive integer`);
  }
  return value;
}

function cloneConfig(config: StudioConfig): StudioConfig {
  return {
    providers: config.providers.map(provider => ({ ...provider })),
    model: config.model,
    temperature: config.temperature,
    maxOutputTokens: config.maxOutputTokens,
    maxSteps: config.maxSteps,
    ...(config.policy !== undefined
      ? {
          policy: {
            ...(config.policy.readOnly !== undefined ? { readOnly: config.policy.readOnly } : {}),
            ...(config.policy.allowedProviders !== undefined
              ? { allowedProviders: [...config.policy.allowedProviders] }
              : {}),
            ...(config.policy.maxStepsLimit !== undefined ? { maxStepsLimit: config.policy.maxStepsLimit } : {}),
            ...(config.policy.maxOutputTokensLimit !== undefined
              ? { maxOutputTokensLimit: config.policy.maxOutputTokensLimit }
              : {}),
          },
        }
      : {}),
  };
}

function parseProvider(entry: unknown, index: number): StudioConfigProvider {
  const record = asRecord(entry);
  const id = readNonEmptyString(record, 'id', `providers[${index}].id`);
  requireKnownProviderId(id);
  const name = readNonEmptyString(record, 'name', `providers[${index}].name`);
  const baseUrl = readBaseUrl(record, `providers[${index}].baseUrl`);
  const apiKeyEnvValue = record['apiKeyEnv'];
  let apiKeyEnv: string | null;
  if (apiKeyEnvValue === null || apiKeyEnvValue === undefined) {
    apiKeyEnv = null;
  } else if (typeof apiKeyEnvValue === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnvValue)) {
    apiKeyEnv = apiKeyEnvValue;
  } else {
    throw new ConfigError(`providers[${index}].apiKeyEnv must be null or a valid environment variable name`);
  }
  return { name, id, baseUrl, apiKeyEnv };
}

function readBaseUrl(record: Record<string, unknown>, field: string): string {
  const value = readNonEmptyString(record, 'baseUrl', field);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${field} is not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${field} must use http or https`);
  }
  return value.replace(/\/+$/, '');
}

function readNonEmptyString(record: Record<string, unknown>, key: string, field: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(`${field} must be a non-empty string`);
  }
  return value;
}

function readFiniteNumber(record: Record<string, unknown>, key: string, field: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConfigError(`${field} must be a finite number`);
  }
  return value;
}

function readPositiveInteger(record: Record<string, unknown>, key: string, field: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`${field} must be a positive integer`);
  }
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError('expected a JSON object');
  }
  return value as Record<string, unknown>;
}
