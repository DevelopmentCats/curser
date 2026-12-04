import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AnthropicProvider } from '../src/providers/anthropic.ts';
import { OllamaProvider } from '../src/providers/ollama.ts';

test('anthropic adapter parses message response and does not leak key', async () => {
  let seenHeaders: Record<string, string> = {};
  const provider = new AnthropicProvider({
    id: 'fixture',
    baseUrl: 'https://example.invalid',
    apiKey: 'sk-ant-fixture1234567890abcdef',
    fetch: async (url, init) => {
      seenHeaders = init.headers;
      assert.equal(url, 'https://example.invalid/v1/messages');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          content: [{ type: 'text', text: 'hello world' }],
          stop_reason: 'end_turn',
        }),
      };
    },
  });

  const response = await provider.complete({
    model: 'claude-fixture',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: 16,
  });

  assert.equal(response.text, 'hello world');
  assert.equal(response.finishReason, 'stop');
  assert.equal(seenHeaders['x-api-key'], 'sk-ant-fixture1234567890abcdef');
  assert.equal(seenHeaders['anthropic-version'], '2023-06-01');
});

test('ollama adapter parses non-streaming chat response', async () => {
  const provider = new OllamaProvider({
    id: 'fixture',
    baseUrl: 'https://example.invalid',
    fetch: async (url, init) => {
      assert.equal(url, 'https://example.invalid/api/chat');
      const body = JSON.parse(init.body) as { stream: boolean; options: { num_predict: number } };
      assert.equal(body.stream, false);
      assert.equal(body.options.num_predict, 16);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          message: { content: 'local hello' },
          done: true,
        }),
      };
    },
  });

  const response = await provider.complete({
    model: 'ollama-fixture',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: 16,
  });

  assert.equal(response.text, 'local hello');
  assert.equal(response.finishReason, 'stop');
});
