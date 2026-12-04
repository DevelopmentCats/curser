import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultConfig,
  loadConfig,
  saveConfig,
  serializeConfig,
  configPathFor,
} from '../src/config.ts';
import {
  computeLineDiff,
  renderUnifiedDiff,
} from '../src/diff-review.ts';
import {
  applyEditSpecs,
  commitEdit,
  parseEditSpec,
  parsePorcelainZ,
  proposeEdit,
  resolveTargetPath,
} from '../src/editor.ts';
import {
  UsageError,
  createAdapter,
  runAsk,
  selectProviderId,
} from '../src/provider.ts';
import { redactSecrets } from '../../ai-core/src/redact.ts';
import type { FetchLike } from '../../ai-core/src/providers/openai-compatible.ts';
import type { StudioConfig } from '../src/types.ts';

function withTempWorkspace(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-'));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function withTempWorkspaceAsync(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-'));
  return fn(root).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

test('config roundtrip: missing config is created with Ollama defaults', () => {
  withTempWorkspace(root => {
    const loaded = loadConfig(root);
    assert.equal(loaded.created, true);
    assert.equal(loaded.config.providers.length, 1);
    assert.equal(loaded.config.providers[0]?.id, 'ollama');
    assert.equal(loaded.config.providers[0]?.baseUrl, 'http://127.0.0.1:11434');
    assert.equal(loaded.config.model, 'llama3.2');
    assert.ok(existsSync(configPathFor(root)));
  });
});

test('config get/set roundtrip preserves values', () => {
  withTempWorkspace(root => {
    const initial = loadConfig(root);
    assert.equal(initial.created, true);
    const updated: StudioConfig = {
      providers: [
        {
          name: 'OpenAI',
          id: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKeyEnv: 'OPENAI_API_KEY',
        },
      ],
      model: 'gpt-4o-mini',
      temperature: 0.5,
      maxOutputTokens: 256,
      maxSteps: 3,
    };
    saveConfig(root, updated);
    const reloaded = loadConfig(root);
    assert.equal(reloaded.created, false);
    assert.deepEqual(reloaded.config.providers, updated.providers);
    assert.equal(reloaded.config.model, 'gpt-4o-mini');
    assert.equal(reloaded.config.temperature, 0.5);
    assert.equal(reloaded.config.maxOutputTokens, 256);
    assert.equal(reloaded.config.maxSteps, 3);
  });
});

test('serialized config never contains a secret value', () => {
  const config: StudioConfig = {
    providers: [
      {
        name: 'Anthropic',
        id: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
      },
    ],
    model: 'claude-test',
    temperature: 0.1,
    maxOutputTokens: 128,
    maxSteps: 1,
  };
  const serialized = serializeConfig(config);
  // The env-var NAME is expected; a key value pattern must not appear.
  assert.ok(serialized.includes('ANTHROPIC_API_KEY'));
  assert.ok(!/sk-[A-Za-z0-9_-]{16,}/.test(serialized));
  assert.ok(!/sk-ant-/.test(serialized));
  // The env var name is not itself a secret.
  assert.equal(redactSecrets(serialized), serialized);
});

test('selectProviderId: flag wins, then CURSER_PROVIDER, then first configured', () => {
  const config: StudioConfig = {
    providers: [
      { name: 'Ollama', id: 'ollama', baseUrl: 'http://127.0.0.1:11434', apiKeyEnv: null },
      { name: 'OpenAI', id: 'openai', baseUrl: 'https://api.example.com/v1', apiKeyEnv: 'OPENAI_API_KEY' },
    ],
    model: 'llama3.2',
    temperature: 0.2,
    maxOutputTokens: 512,
    maxSteps: 1,
  };
  assert.equal(selectProviderId('openai', {}, config), 'openai');
  assert.equal(selectProviderId(null, { CURSER_PROVIDER: 'openai' }, config), 'openai');
  assert.equal(selectProviderId('ollama', { CURSER_PROVIDER: 'openai' }, config), 'ollama');
  assert.equal(selectProviderId(null, {}, config), 'ollama');
  assert.throws(() => selectProviderId(null, { CURSER_PROVIDER: 'bogus' }, config), UsageError);
  assert.throws(() => selectProviderId('anthropic', {}, config), UsageError);
});

test('ask builds redacted payload, never touches network', async () => {
  const config: StudioConfig = {
    providers: [
      { name: 'OpenAI', id: 'openai', baseUrl: 'https://api.example.com/v1', apiKeyEnv: 'STUDIO_TEST_KEY' },
    ],
    model: 'gpt-test',
    temperature: 0,
    maxOutputTokens: 64,
    maxSteps: 1,
  };
  const requests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const stubFetch: FetchLike = async (url, init) => {
    requests.push({ url, headers: init.headers, body: init.body });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: `done: ${'x'.repeat(40)}` }, finish_reason: 'stop' },
          ],
        }),
    };
  };
  const result = await runAsk({
    prompt: 'please remember sk-ABCDEFGHIJKLMNOP1234567890 for later',
    config,
    provider: config.providers[0]!,
    fetch: stubFetch,
    env: { STUDIO_TEST_KEY: 'sk-SECRETVALUE1234567890abcd' },
    now: (() => {
      let tick = 0;
      return () => {
        tick += 5;
        return tick;
      };
    })(),
  });
  assert.equal(requests.length, 1);
  const sent = JSON.parse(requests[0]!.body) as { messages: Array<{ content: string }> };
  // The secret pasted into the prompt must be redacted before the wire call.
  assert.ok(!sent.messages[0]!.content.includes('sk-ABCDEFGHIJKLMNOP1234567890'));
  assert.ok(sent.messages[0]!.content.includes('[REDACTED:openai-key]'));
  // Redacted printed output contains no secrets.
  assert.ok(!result.text.includes('sk-SECRETVALUE'));
  assert.ok(!requests[0]!.body.includes('sk-ABCDEFGHIJKLMNOP1234567890'));
  assert.ok(result.estimatedTokens > 0);
  assert.equal(result.providerId, 'openai');
});

test('missing env var means no authorization header is sent', async () => {
  const ollamaProvider = { name: 'Ollama', id: 'ollama' as const, baseUrl: 'http://127.0.0.1:11434', apiKeyEnv: null };
  const seen: Array<Record<string, string>> = [];
  const stubFetch: FetchLike = async (_url, init) => {
    seen.push(init.headers);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ message: { role: 'assistant', content: 'ok' }, done: true }),
    };
  };
  const config: StudioConfig = {
    providers: [ollamaProvider],
    model: 'llama3.2',
    temperature: 0,
    maxOutputTokens: 32,
    maxSteps: 1,
  };
  await runAsk({
    prompt: 'hello',
    config,
    provider: ollamaProvider,
    fetch: stubFetch,
    env: {},
  });
  assert.equal(seen.length, 1);
  const headerKeys = Object.keys(seen[0]!).map(key => key.toLowerCase());
  assert.ok(!headerKeys.includes('authorization'));
  assert.ok(!headerKeys.includes('x-api-key'));
});

test('diff engine is whitespace-sensitive', () => {
  const original = 'alpha\n  beta\ngamma\n';
  const proposed = 'alpha\n beta\ngamma\n';
  const ops = computeLineDiff(original, proposed);
  const removed = ops.filter(op => op.type === 'delete').map(op => op.line);
  const added = ops.filter(op => op.type === 'insert').map(op => op.line);
  assert.deepEqual(removed, ['  beta']);
  assert.deepEqual(added, [' beta']);
  const rendered = renderUnifiedDiff('file.txt', original, proposed);
  assert.ok(rendered.includes('-  beta'));
  assert.ok(rendered.includes('+ beta'));
});

test('diff engine reports identical inputs as unchanged', () => {
  const text = 'unchanged\nlines\n';
  const rendered = renderUnifiedDiff('same.txt', text, text);
  assert.ok(!rendered.includes('-unchanged'));
  assert.ok(!rendered.includes('+unchanged'));
});

test('parseEditSpec parses @@ SEARCH/REPLACE blocks', () => {
  const input = ['@@ SEARCH', 'old line', '@@ REPLACE', 'new line', '@@'].join('\n');
  const specs = parseEditSpec(input);
  assert.equal(specs.length, 1);
  assert.equal(specs[0]!.search, 'old line');
  assert.equal(specs[0]!.replace, 'new line');
});

test('applyEditSpecs replaces literal text and rejects missing matches', () => {
  const original = 'const value = 1;\n';
  const updated = applyEditSpecs(original, [{ search: 'const value = 1;', replace: 'const value = 2;' }]);
  assert.equal(updated, 'const value = 2;\n');
  assert.throws(() => applyEditSpecs(original, [{ search: 'nope', replace: 'x' }]), /SEARCH text not found/);
});

test('resolveTargetPath rejects traversal and protected segments', () => {
  const root = process.cwd();
  assert.throws(() => resolveTargetPath(root, '../escape.txt'), /traverse/);
  assert.throws(() => resolveTargetPath(root, 'a/../../escape.txt'), /traverse/);
  assert.throws(() => resolveTargetPath(root, '/absolute/path.txt'), /absolute/);
  assert.throws(() => resolveTargetPath(root, '.git/config'), /protected/);
  assert.throws(() => resolveTargetPath(root, 'sub/.vscode/settings.json'), /protected/);
  assert.throws(() => resolveTargetPath(root, '.vscode/extensions.json'), /protected/);
  assert.ok(resolveTargetPath(root, 'src/main.ts').startsWith(root));
});

test('proposeEdit + commitEdit roundtrip under workspace root', () => {
  withTempWorkspace(root => {
    const target = join(root, 'notes.txt');
    writeFileSync(target, 'hello world\n', 'utf8');
    const proposal = proposeEdit(root, 'notes.txt', [
      '@@ SEARCH',
      'hello world',
      '@@ REPLACE',
      'hello curser',
      '@@',
    ].join('\n'));
    assert.equal(proposal.proposed, 'hello curser\n');
    commitEdit(root, proposal);
    assert.equal(readFileSync(target, 'utf8'), 'hello curser\n');
  });
});

test('proposeEdit refuses to build proposals for .git paths', () => {
  withTempWorkspace(root => {
    assert.throws(() => proposeEdit(root, '.git/config', ['@@ SEARCH', 'a', '@@ REPLACE', 'b', '@@'].join('\n')), /protected/);
  });
});

test('porcelain -z parser handles modifications, untracked and renames', () => {
  const output =
    ' M src/main.ts\0' +
    '?? new-file.ts\0' +
    'R  renamed.ts\0original.ts\0';
  const files = parsePorcelainZ(output);
  const byPath = new Map(files.map(file => [file.path, file]));
  assert.equal(byPath.get('src/main.ts')?.status, 'modified');
  assert.equal(byPath.get('src/main.ts')?.staged, false);
  assert.equal(byPath.get('new-file.ts')?.status, 'untracked');
  assert.equal(byPath.get('renamed.ts')?.status, 'renamed');
  assert.equal(byPath.get('renamed.ts')?.staged, true);
});
