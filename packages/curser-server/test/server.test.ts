import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createCurserServer, listen } from '../src/server.ts';
import { verifyToken, extractBearer } from '../src/auth.ts';
import { loadConfig, ConfigError } from '../src/config.ts';
import type { ServerConfig } from '../src/types.ts';
import type { FetchLike } from '../../ai-core/src/providers/openai-compatible.ts';

const TOKEN = 'test-token-0123456789abcdef';

interface RunningServer {
  readonly url: string;
  readonly close: () => Promise<void>;
}

async function bootServer(overrides: Partial<ServerConfig> = {}, fetchImpl?: FetchLike): Promise<RunningServer> {
  const root = mkdtempSync(join(tmpdir(), 'curser-server-test-'));
  const config: ServerConfig = {
    token: TOKEN,
    workspaceRoot: root,
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    model: 'llama3.2',
    maxOutputTokens: 512,
    readOnly: true,
    bind: '127.0.0.1',
    ...overrides,
  };
  const server = createCurserServer({
    config,
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    env: {},
  });
  const address = await listen(server, 0, '127.0.0.1');
  const port = (address as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise(resolvePromise => {
        server.close(() => {
          rmSync(root, { recursive: true, force: true });
          resolvePromise();
        });
      }),
  };
}

function stubFetch(text: string): FetchLike {
  return async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ message: { role: 'assistant', content: text }, done: true }),
  });
}

test('healthz returns ok without auth', async () => {
  const running = await bootServer();
  try {
    const res = await fetch(`${running.url}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  } finally {
    await running.close();
  }
});

test('ask without token is rejected with 401', async () => {
  const running = await bootServer();
  try {
    const res = await fetch(`${running.url}/api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello' }),
    });
    assert.equal(res.status, 401);
  } finally {
    await running.close();
  }
});

test('ask with wrong token is rejected with 401 (timing-safe compare path)', async () => {
  const running = await bootServer();
  try {
    const res = await fetch(`${running.url}/api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}x` },
      body: JSON.stringify({ prompt: 'hello' }),
    });
    assert.equal(res.status, 401);
  } finally {
    await running.close();
  }
});

test('ask with valid token returns stubbed text', async () => {
  const fetchImpl = stubFetch('stubbed response');
  const running = await bootServer({}, fetchImpl);
  try {
    const res = await fetch(`${running.url}/api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ prompt: 'hello' }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { text: string; elapsedMs: number; estimatedTokens: number };
    assert.equal(body.text, 'stubbed response');
    assert.equal(typeof body.elapsedMs, 'number');
    assert.ok(body.estimatedTokens >= 1);
  } finally {
    await running.close();
  }
});

test('ask with missing prompt returns 400', async () => {
  const running = await bootServer();
  try {
    const res = await fetch(`${running.url}/api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
  } finally {
    await running.close();
  }
});

test('ask with bad JSON returns 400', async () => {
  const running = await bootServer();
  try {
    const res = await fetch(`${running.url}/api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: '{not json',
    });
    assert.equal(res.status, 400);
  } finally {
    await running.close();
  }
});

test('ask provider failure returns 500 with redacted message', async () => {
  const failing: FetchLike = async () => ({
    ok: false,
    status: 503,
    text: async () => 'upstream down; Bearer abcdefghijklmnopqrst leaked',
  });
  const running = await bootServer({ provider: 'openai-compatible' }, failing);
  try {
    const res = await fetch(`${running.url}/api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ prompt: 'hello' }),
    });
    assert.equal(res.status, 500);
    const body = (await res.json()) as { error: string };
    assert.ok(!body.error.includes('abcdefghijklmnopqrst'));
  } finally {
    await running.close();
  }
});

test('files listing skips .git and lists .env-like names as relative paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'curser-server-files-'));
  try {
    mkdirSync(join(dir, '.git'), { recursive: true });
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref');
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'x');
    writeFileSync(join(dir, 'src', 'main.ts'), 'export {}');
    writeFileSync(join(dir, '.env.local'), 'SECRET=abc123');
    const server = createCurserServer({
      config: {
        token: TOKEN,
        workspaceRoot: dir,
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        model: 'llama3.2',
        maxOutputTokens: 512,
        readOnly: true,
        bind: '127.0.0.1',
      },
      env: {},
    });
    const address = await listen(server, 0, '127.0.0.1');
    const port = (address as AddressInfo).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/files`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { files: string[] };
      assert.ok(body.files.includes('src/main.ts'));
      assert.ok(body.files.includes('.env.local'));
      assert.ok(!body.files.some(f => f.startsWith('.git')));
      assert.ok(!body.files.some(f => f.startsWith('node_modules')));
    } finally {
      await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('files endpoint requires auth', async () => {
  const running = await bootServer();
  try {
    const res = await fetch(`${running.url}/api/files`);
    assert.equal(res.status, 401);
  } finally {
    await running.close();
  }
});

test('html page served without embedding the token', async () => {
  const running = await bootServer();
  try {
    const res = await fetch(`${running.url}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('sessionStorage'));
    assert.ok(!html.includes(TOKEN));
    assert.ok(html.includes('type="password"'));
  } finally {
    await running.close();
  }
});

test('timing-safe compare rejects mismatched and accepts matching tokens', () => {
  assert.equal(verifyToken('abc', 'abd'), false);
  assert.equal(verifyToken('abc', 'abc'), true);
  assert.equal(verifyToken('', 'abc'), false);
  assert.equal(extractBearer('Bearer xyz'), 'xyz');
  assert.equal(extractBearer('bearer xyz'), 'xyz');
  assert.equal(extractBearer('Basic xyz'), null);
  assert.equal(extractBearer(undefined), null);
});

test('missing CURSER_SERVER_TOKEN is a config error', () => {
  assert.throws(() => loadConfig({ env: {}, cwd: '/tmp' }), ConfigError);
  const config = loadConfig({ env: { CURSER_SERVER_TOKEN: 'abc' }, cwd: '/tmp' });
  assert.equal(config.token, 'abc');
  assert.equal(config.bind, '127.0.0.1');
  assert.equal(config.provider, 'ollama');
  assert.equal(config.maxOutputTokens, 512);
  assert.equal(config.readOnly, true);
});
