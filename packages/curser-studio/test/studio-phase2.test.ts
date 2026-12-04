import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseConfig, configPathFor } from '../src/config.ts';
import {
  UsageError,
  applyPolicy,
  formatPolicy,
  selectProviderId,
  verifyProvider,
  type VerifyFetch,
} from '../src/provider.ts';
import type { StudioConfig } from '../src/types.ts';

function withTempWorkspace(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-'));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeWorkspaceConfig(root: string, contents: unknown): void {
  const path = configPathFor(root);
  mkdirSync(join(root, '.curser'), { recursive: true });
  writeFileSync(path, JSON.stringify(contents, null, 2), 'utf8');
}

const BASE_CONFIG: StudioConfig = {
  providers: [
    { name: 'Ollama', id: 'ollama', baseUrl: 'http://127.0.0.1:11434', apiKeyEnv: null },
    { name: 'OpenAI', id: 'openai', baseUrl: 'https://api.example.com/v1', apiKeyEnv: 'OPENROUTER_KEY' },
  ],
  model: 'llama3.2',
  temperature: 0.2,
  maxOutputTokens: 512,
  maxSteps: 4,
};

function stubFetch(
  handler: (url: string, init: { headers: Record<string, string> }) => { ok: boolean; status: number; body: string } | Error,
): { fetchImpl: VerifyFetch; calls: Array<{ url: string; method: string; headers: Record<string, string>; signal?: AbortSignal | undefined }> } {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; signal?: AbortSignal | undefined }> = [];
  const fetchImpl: VerifyFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: { ...init.headers }, signal: init.signal });
    const result = handler(url, init);
    if (result instanceof Error) {
      throw result;
    }
    return {
      ok: result.ok,
      status: result.status,
      text: async () => result.body,
    };
  };
  return { fetchImpl, calls };
}

test('verifyProvider ollama: ok when /api/tags returns a models array', async () => {
  const { fetchImpl, calls } = stubFetch(() => ({
    ok: true,
    status: 200,
    body: JSON.stringify({ models: [{ name: 'llama3.2' }, { name: 'qwen2.5' }] }),
  }));
  const result = await verifyProvider('ollama', BASE_CONFIG.providers[0]!, null, fetchImpl, {});
  assert.equal(result.ok, true);
  assert.equal(result.detail, 'reachable — 2 model(s) available');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'http://127.0.0.1:11434/api/tags');
  assert.equal(calls[0]!.method, 'GET');
  assert.ok(!('Authorization' in calls[0]!.headers));
});

test('verifyProvider ollama: failure when models array is missing', async () => {
  const { fetchImpl } = stubFetch(() => ({
    ok: true,
    status: 200,
    body: JSON.stringify({ something: 'else' }),
  }));
  const result = await verifyProvider('ollama', BASE_CONFIG.providers[0]!, null, fetchImpl, {});
  assert.equal(result.ok, false);
  assert.match(result.detail, /models/);
});

test('verifyProvider ollama: HTTP 500 reported as not ok', async () => {
  const { fetchImpl } = stubFetch(() => ({ ok: false, status: 500, body: 'boom' }));
  const result = await verifyProvider('ollama', BASE_CONFIG.providers[0]!, null, fetchImpl, {});
  assert.equal(result.ok, false);
  assert.match(result.detail, /500/);
});

test('verifyProvider openai: sends Bearer header and reports model count', async () => {
  const { fetchImpl, calls } = stubFetch(() => ({
    ok: true,
    status: 200,
    body: JSON.stringify({ data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4o' }, { id: 'o3-mini' }] }),
  }));
  const provider = BASE_CONFIG.providers[1]!;
  const result = await verifyProvider('openai', provider, 'OPENROUTER_KEY', fetchImpl, {
    OPENROUTER_KEY: 'sk-phase2-test-key-abcdefghijklmnop',
  });
  assert.equal(result.ok, true);
  assert.match(result.detail, /3 model/);
  assert.equal(calls[0]!.url, 'https://api.example.com/v1/models');
  assert.equal(calls[0]!.headers['Authorization'], 'Bearer sk-phase2-test-key-abcdefghijklmnop');
  // The env-var VALUE must never appear in the printed detail.
  assert.ok(!result.detail.includes('sk-phase2-test-key-abcdefghijklmnop'));
});

test('verifyProvider openai: failure case omits key from detail and tolerates missing env var', async () => {
  const { fetchImpl, calls } = stubFetch(() => ({
    ok: false,
    status: 401,
    body: '{"error":{"message":"bad key"}}',
  }));
  const provider = BASE_CONFIG.providers[1]!;
  // Env var entirely missing — request goes without an Authorization header.
  const result = await verifyProvider('openai', provider, 'OPENROUTER_KEY', fetchImpl, {});
  assert.equal(result.ok, false);
  assert.match(result.detail, /401/);
  assert.ok(!('Authorization' in calls[0]!.headers));
  assert.ok(!result.detail.includes('OPENROUTER_KEY'));
});

test('verifyProvider openai: request errors are redacted', async () => {
  const { fetchImpl } = stubFetch(() => new Error('connect failed, Bearer sk-phase2-test-key-abcdefghijklmnop refused'));
  const provider = BASE_CONFIG.providers[1]!;
  const result = await verifyProvider('openai', provider, 'OPENROUTER_KEY', fetchImpl, {
    OPENROUTER_KEY: 'sk-phase2-test-key-abcdefghijklmnop',
  });
  assert.equal(result.ok, false);
  assert.ok(!result.detail.includes('sk-phase2-test-key-abcdefghijklmnop'));
  assert.match(result.detail, /request failed/);
});

test('verifyProvider anthropic: sends x-api-key and anthropic-version headers', async () => {
  const { fetchImpl, calls } = stubFetch(() => ({
    ok: true,
    status: 200,
    body: JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }] }),
  }));
  const provider = { name: 'Anthropic', id: 'anthropic' as const, baseUrl: 'https://api.anthropic.com', apiKeyEnv: 'ANTHROPIC_KEY' };
  const result = await verifyProvider('anthropic', provider, 'ANTHROPIC_KEY', fetchImpl, {
    ANTHROPIC_KEY: 'sk-ant-phase2-anthropic-key-abcdefghijklmnop',
  });
  assert.equal(result.ok, true);
  assert.equal(calls[0]!.url, 'https://api.anthropic.com/v1/models');
  assert.equal(calls[0]!.headers['x-api-key'], 'sk-ant-phase2-anthropic-key-abcdefghijklmnop');
  assert.equal(calls[0]!.headers['anthropic-version'], '2023-06-01');
  assert.match(result.detail, /1 model/);
  assert.ok(!result.detail.includes('sk-ant-phase2-anthropic-key-abcdefghijklmnop'));
});

test('verifyProvider anthropic: ok=false when data array missing', async () => {
  const { fetchImpl } = stubFetch(() => ({ ok: true, status: 200, body: JSON.stringify({ models: [] }) }));
  const provider = { name: 'Anthropic', id: 'anthropic' as const, baseUrl: 'https://api.anthropic.com', apiKeyEnv: null };
  const result = await verifyProvider('anthropic', provider, null, fetchImpl, {});
  assert.equal(result.ok, false);
  assert.match(result.detail, /data/);
});

test('verifyProvider: a 4s AbortSignal timeout is provided to fetch', async () => {
  const { fetchImpl, calls } = stubFetch(() => ({ ok: true, status: 200, body: JSON.stringify({ models: [] }) }));
  await verifyProvider('ollama', BASE_CONFIG.providers[0]!, null, fetchImpl, {});
  const signal = calls[0]!.signal;
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal?.aborted, false);
});

test('parseConfig: policy defaults — readOnly=false, no allowedProviders, limits absent', () => {
  const config = parseConfig({ ...BASE_CONFIG });
  // A config without a policy field must load and report defaults via applyPolicy.
  assert.equal(config.policy, undefined);
  const applied = applyPolicy(config);
  assert.equal(applied.policy.readOnly, false);
  assert.equal(applied.policy.allowedProviders, null);
  assert.equal(applied.policy.maxStepsLimit, null);
  assert.equal(applied.policy.maxOutputTokensLimit, null);
  assert.equal(applied.config.maxSteps, BASE_CONFIG.maxSteps);
  assert.equal(applied.config.maxOutputTokens, BASE_CONFIG.maxOutputTokens);
  assert.deepEqual(applied.notes, []);
});

test('loadConfig: workspace config with policy is parsed with explicit readOnly=false defaults', () => {
  withTempWorkspace(root => {
    writeWorkspaceConfig(root, { ...BASE_CONFIG, policy: {} });
    const loaded = loadConfig(root);
    assert.deepEqual(loaded.config.policy, { readOnly: false });
    const again = loadConfig(root);
    assert.deepEqual(again.config.policy, { readOnly: false });
  });
});

test('loadConfig: invalid policy entries are rejected', () => {
  withTempWorkspace(root => {
    writeWorkspaceConfig(root, { ...BASE_CONFIG, policy: { readOnly: 'yes' } });
    assert.throws(() => loadConfig(root), /readOnly/);
  });
  withTempWorkspace(root => {
    writeWorkspaceConfig(root, { ...BASE_CONFIG, policy: { allowedProviders: ['bogus'] } });
    assert.throws(() => loadConfig(root), /unsupported provider id/);
  });
  withTempWorkspace(root => {
    writeWorkspaceConfig(root, { ...BASE_CONFIG, policy: { maxStepsLimit: 0 } });
    assert.throws(() => loadConfig(root), /maxStepsLimit/);
  });
});

test('allowedProviders: rejects selection outside the list, flag and env included', () => {
  const config: StudioConfig = {
    ...BASE_CONFIG,
    policy: { readOnly: false, allowedProviders: ['ollama'] },
  };
  assert.equal(selectProviderId('ollama', {}, config), 'ollama');
  assert.throws(() => selectProviderId('openai', {}, config), (error: unknown) => {
    assert.ok(error instanceof UsageError);
    assert.match((error as UsageError).message, /not allowed by policy/);
    assert.ok(!(error as UsageError).message.includes('sk-'));
    return true;
  });
  assert.throws(() => selectProviderId(null, { CURSER_PROVIDER: 'openai' }, config), UsageError);
  // Falls back to the first allowed configured provider when nothing is selected.
  assert.equal(selectProviderId(null, {}, config), 'ollama');
});

test('allowedProviders: env-selected disallowed id throws usage error (exit 2 path)', () => {
  const config: StudioConfig = {
    ...BASE_CONFIG,
    policy: { allowedProviders: ['anthropic'] },
  };
  // Neither configured provider is allowed -> flag path rejected.
  assert.throws(() => selectProviderId('ollama', {}, config), UsageError);
  // Env path with disallowed id.
  assert.throws(() => selectProviderId(null, { CURSER_PROVIDER: 'openai' }, config), UsageError);
  // Env path with a known but disallowed id message mentions policy.
  try {
    selectProviderId(null, { CURSER_PROVIDER: 'openai' }, config);
    assert.fail('expected UsageError');
  } catch (error) {
    assert.ok(error instanceof UsageError);
    assert.match(error.message, /not allowed by policy/);
  }
});

test('allowedProviders: no selection at all yields usage error when none configured match', () => {
  const config: StudioConfig = {
    ...BASE_CONFIG,
    policy: { allowedProviders: ['anthropic'] },
  };
  assert.throws(() => selectProviderId(null, {}, config), /no provider is allowed by policy/);
});

test('applyPolicy: clamps maxSteps and maxOutputTokens to policy limits', () => {
  const config: StudioConfig = {
    ...BASE_CONFIG,
    maxSteps: 10,
    maxOutputTokens: 2048,
    policy: { maxStepsLimit: 3, maxOutputTokensLimit: 256 },
  };
  const applied = applyPolicy(config);
  assert.equal(applied.config.maxSteps, 3);
  assert.equal(applied.config.maxOutputTokens, 256);
  assert.equal(applied.notes.length, 2);
  assert.ok(applied.notes.some(note => note.includes('maxSteps')));
  assert.ok(applied.notes.some(note => note.includes('maxOutputTokens')));
});

test('applyPolicy: no clamping when values already within limits', () => {
  const config: StudioConfig = {
    ...BASE_CONFIG,
    maxSteps: 2,
    maxOutputTokens: 128,
    policy: { maxStepsLimit: 3, maxOutputTokensLimit: 256 },
  };
  const applied = applyPolicy(config);
  assert.equal(applied.config.maxSteps, 2);
  assert.equal(applied.config.maxOutputTokens, 128);
  assert.deepEqual(applied.notes, []);
});

test('readOnly: :apply path refused through applyPolicy command gate', () => {
  const config: StudioConfig = {
    ...BASE_CONFIG,
    policy: { readOnly: true },
  };
  const applied = applyPolicy(config, { command: 'apply' });
  assert.equal(applied.policy.readOnly, true);
  assert.equal(applied.canApply, false);
  // Non-apply commands are unaffected by the read-only gate.
  assert.equal(applyPolicy(config, { command: 'ask' }).canApply, true);
  assert.equal(applyPolicy(config).canApply, true);
  const formatted = formatPolicy(applied.policy);
  assert.match(formatted, /readOnly: true/);
});

test('readOnly: canApply stays true when readOnly is false', () => {
  const applied = applyPolicy(BASE_CONFIG, { command: 'apply' });
  assert.equal(applied.canApply, true);
});

test('formatPolicy: prints effective policy without secrets', () => {
  const config: StudioConfig = {
    ...BASE_CONFIG,
    policy: { readOnly: false, allowedProviders: ['ollama', 'openai'], maxStepsLimit: 5, maxOutputTokensLimit: 1000 },
  };
  const applied = applyPolicy(config);
  const formatted = formatPolicy(applied.policy);
  assert.match(formatted, /readOnly: false/);
  assert.match(formatted, /allowedProviders: ollama, openai/);
  assert.match(formatted, /maxStepsLimit: 5/);
  assert.match(formatted, /maxOutputTokensLimit: 1000/);
  assert.ok(!formatted.includes('sk-'));
});

test('formatPolicy: absent limits and allowedProviders render as unrestricted', () => {
  const applied = applyPolicy(BASE_CONFIG);
  const formatted = formatPolicy(applied.policy);
  assert.match(formatted, /allowedProviders: unrestricted/);
  assert.match(formatted, /maxStepsLimit: unlimited/);
  assert.match(formatted, /maxOutputTokensLimit: unlimited/);
});

test('applyPolicy: config policy survives clamp round trip without dropping fields', () => {
  const config: StudioConfig = {
    ...BASE_CONFIG,
    maxSteps: 99,
    policy: { readOnly: true, allowedProviders: ['openai'], maxStepsLimit: 7 },
  };
  const applied = applyPolicy(config);
  assert.equal(applied.config.maxSteps, 7);
  assert.deepEqual(applied.config.policy, { readOnly: true, allowedProviders: ['openai'], maxStepsLimit: 7 });
});
