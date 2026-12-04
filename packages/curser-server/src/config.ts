/**
 * Environment-based configuration for @developmentcats/curser-server.
 *
 * Secrets (the API bearer token, the provider API key) are read from the
 * environment only — never from disk, flags, or printed output.
 */

import { redactSecrets } from '../../ai-core/src/redact.ts';
import type { ProviderKind, ServerConfig } from './types.ts';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const DEFAULT_BASE_URL = 'http://127.0.0.1:11434';
export const DEFAULT_MODEL = 'llama3.2';
export const DEFAULT_MAX_OUTPUT_TOKENS = 512;
export const DEFAULT_BIND = '127.0.0.1';
export const DEFAULT_PROVIDER: ProviderKind = 'ollama';
export const DEFAULT_READONLY = true;

export interface ConfigOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly cwd?: string | undefined;
}

function readProvider(raw: string | undefined): ProviderKind {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_PROVIDER;
  }
  const value = raw.trim();
  if (value === 'ollama' || value === 'openai-compatible' || value === 'anthropic') {
    return value;
  }
  throw new ConfigError(
    `CURSER_PROVIDER must be one of ollama, openai-compatible or anthropic (got '${redactSecrets(value)}')`,
  );
}

function readMaxOutputTokens(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_MAX_OUTPUT_TOKENS;
  }
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError('CURSER_MAX_OUTPUT_TOKENS must be a positive integer');
  }
  return value;
}

function readReadOnly(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_READONLY;
  }
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1' || value === 'yes') {
    return true;
  }
  if (value === 'false' || value === '0' || value === 'no') {
    return false;
  }
  throw new ConfigError('CURSER_READONLY must be a boolean (true/false)');
}

function readBaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_BASE_URL;
  }
  const value = raw.trim().replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError('CURSER_BASE_URL is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError('CURSER_BASE_URL must use http or https');
  }
  return value;
}

/**
 * Loads server configuration from the environment. Missing CURSER_SERVER_TOKEN
 * is a fatal configuration error; callers map it to exit code 3.
 */
export function loadConfig(options: ConfigOptions = {}): ServerConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();

  const token = env['CURSER_SERVER_TOKEN'];
  if (token === undefined || token.trim() === '') {
    throw new ConfigError('CURSER_SERVER_TOKEN is required (set it in the environment; never pass it via flags or files)');
  }

  const workspaceRoot = env['CURSER_WORKSPACE_ROOT']?.trim() || cwd;
  const provider = readProvider(env['CURSER_PROVIDER']);
  const baseUrl = readBaseUrl(env['CURSER_BASE_URL']);
  const model = env['CURSER_MODEL']?.trim() || DEFAULT_MODEL;
  const maxOutputTokens = readMaxOutputTokens(env['CURSER_MAX_OUTPUT_TOKENS']);
  const readOnly = readReadOnly(env['CURSER_READONLY']);
  const bind = env['CURSER_BIND']?.trim() || DEFAULT_BIND;

  return {
    token,
    workspaceRoot,
    provider,
    baseUrl,
    model,
    maxOutputTokens,
    readOnly,
    bind,
  };
}

/** Provider API key from CURSER_API_KEY; never read from any other source. */
export function readProviderApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env['CURSER_API_KEY'];
  if (value === undefined || value === '') {
    return undefined;
  }
  return value;
}
