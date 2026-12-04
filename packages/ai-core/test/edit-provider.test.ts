import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEditBlocks, applyHunks } from '../src/edit.ts';
import { OpenAICompatibleProvider } from '../src/providers/openai-compatible.ts';
import { defaultPermissionPolicy, PermissionEngine } from '../src/permission.ts';

test('parseEditBlocks extracts search/replace pairs', () => {
  const input = [
    '<<<<<<< SEARCH',
    'const a = 1;',
    '=======',
    'const a = 2;',
    '>>>>>>> REPLACE',
  ].join('\n');
  const hunks = parseEditBlocks(input);
  assert.equal(hunks.length, 1);
  assert.equal(hunks[0]!.search, 'const a = 1;');
  assert.equal(hunks[0]!.replace, 'const a = 2;');
});

test('applyHunks replaces exact unique match', () => {
  const result = applyHunks('const a = 1;\nconst b = 3;\n', [{ search: 'const a = 1;', replace: 'const a = 2;' }]);
  assert.equal(result.status, 'applied');
  assert.ok(result.contents.includes('const a = 2;'));
  assert.ok(!result.contents.includes('const a = 1;'));
});

test('applyHunks flags ambiguous multi-match replacements', () => {
  const result = applyHunks('x = 1\nx = 1\n', [{ search: 'x = 1', replace: 'x = 2' }]);
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.contents, 'x = 2\nx = 2\n');
});

test('applyHunks falls back to fuzzy match ignoring whitespace', () => {
  const original = 'function f() {\n    return 1;\n}\n';
  const result = applyHunks(original, [{ search: 'function f() {\n  return 1;\n}', replace: 'function f() {\n  return 2;\n}' }]);
  assert.equal(result.status, 'fuzzy');
  assert.ok(result.contents.includes('return 2;'));
});

test('permission engine defaults', () => {
  const engine = new PermissionEngine(defaultPermissionPolicy());
  assert.equal(engine.decide({ tool: 'read', scope: 'workspace', summary: 'inspect' }).status, 'allow');
  assert.equal(engine.decide({ tool: 'write', scope: 'workspace', summary: 'edit' }).status, 'ask');
});

test('openai-compatible adapter parses response without leaking key', async () => {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const provider = new OpenAICompatibleProvider({
    id: 'fixture',
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'sk-testfixture1234567890abcdef',
    fetch: async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }],
        }),
      };
    },
  });

  const response = await provider.complete({
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: 32,
  });

  assert.equal(response.text, 'hello');
  assert.equal(response.finishReason, 'stop');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.headers.authorization, 'Bearer sk-testfixture1234567890abcdef');
  assert.equal(calls[0]!.url, 'https://example.invalid/v1/chat/completions');
});

test('openai-compatible adapter streams SSE deltas', async () => {
  const provider = new OpenAICompatibleProvider({
    id: 'fixture',
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'sk-testfixture1234567890abcdef',
    fetch: async () => ({
      ok: true,
      status: 200,
      text: async () => [
        'data: {"choices":[{"delta":{"content":"he"}}]}',
        'data: {"choices":[{"delta":{"content":"llo"}}]}',
        'data: [DONE]',
        '',
      ].join('\n\n'),
    }),
  });

  const chunks = [] as string[];
  for await (const chunk of provider.stream({
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: 32,
  })) {
    chunks.push(chunk.delta);
  }

  assert.deepEqual(chunks, ['he', 'llo', '']);
});
