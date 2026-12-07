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

test('anthropic adapter streams text deltas from SSE events', async () => {
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_fixture","role":"assistant"}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"he"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"llo"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n');

  let seenBody = '';
  const provider = new AnthropicProvider({
    id: 'fixture',
    baseUrl: 'https://example.invalid',
    apiKey: 'sk-ant-fixture1234567890abcdef',
    fetch: async (_url, init) => {
      seenBody = init.body;
      return { ok: true, status: 200, text: async () => sse };
    },
  });

  const chunks: string[] = [];
  for await (const chunk of provider.stream({
    model: 'claude-fixture',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: 16,
  })) {
    chunks.push(chunk.delta);
  }

  assert.deepEqual(chunks, ['he', 'llo', '']);
  assert.equal(JSON.parse(seenBody).stream, true);
  assert.equal(provider.capabilities().supportsStreaming, true);
});

test('anthropic adapter stream skips malformed lines and ignores non-text deltas', async () => {
  const sse = [
    'data: {not json',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"a\\":"}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}',
    'data: {"type":"message_stop"}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ignored-after-stop"}}',
    '',
  ].join('\n');

  const provider = new AnthropicProvider({
    id: 'fixture',
    baseUrl: 'https://example.invalid',
    apiKey: 'sk-ant-fixture1234567890abcdef',
    fetch: async () => ({ ok: true, status: 200, text: async () => sse }),
  });

  const chunks: string[] = [];
  for await (const chunk of provider.stream({
    model: 'claude-fixture',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: 16,
  })) {
    chunks.push(chunk.delta);
  }

  assert.deepEqual(chunks, ['a', '']);
});

test('anthropic adapter stream surfaces redacted error events', async () => {
  const sse = 'data: {"type":"error","error":{"type":"overloaded_error","message":"boom sk-ant-fixture1234567890abcdef"}}\n';
  const provider = new AnthropicProvider({
    id: 'fixture',
    baseUrl: 'https://example.invalid',
    apiKey: 'sk-ant-fixture1234567890abcdef',
    fetch: async () => ({ ok: true, status: 200, text: async () => sse }),
  });

  const consume = async () => {
    for await (const _ of provider.stream({
      model: 'claude-fixture',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 16,
    })) {
      // drain
    }
  };
  await assert.rejects(consume(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(!error.message.includes('sk-ant-fixture1234567890abcdef'));
    return true;
  });
});

test('anthropic adapter stream propagates abort signal to fetch', async () => {
  const controller = new AbortController();
  controller.abort();
  let seenSignal: AbortSignal | undefined;
  const provider = new AnthropicProvider({
    id: 'fixture',
    baseUrl: 'https://example.invalid',
    apiKey: 'sk-ant-fixture1234567890abcdef',
    fetch: async (_url, init) => {
      seenSignal = init.signal;
      return { ok: true, status: 200, text: async () => 'data: {"type":"message_stop"}\n' };
    },
  });

  for await (const _ of provider.stream({
    model: 'claude-fixture',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: 16,
    signal: controller.signal,
  })) {
    // drain
  }
  assert.equal(seenSignal, controller.signal);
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
