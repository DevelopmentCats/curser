import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { listWorkspaceFiles } from '../src/workspace.ts';
import { createCurserServer, listen } from '../src/server.ts';

const TOKEN = 'test-token-0123456789abcdef';

function makeRoot(): string {
  return mkdtempSync(join(tmpdir(), 'curser-server-ignore-'));
}

function seedProject(dir: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'ignored-dir', 'nested'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.ts'), 'export {}');
  writeFileSync(join(dir, 'src', 'a.gen.ts'), 'export {}');
  writeFileSync(join(dir, 'ignored-dir', 'keep.ts'), 'export {}');
  writeFileSync(join(dir, 'ignored-dir', 'nested', 'deep.ts'), 'export {}');
  writeFileSync(join(dir, 'top.ts'), 'export {}');
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

test('listWorkspaceFiles lists files normally when .curserignore is absent', async () => {
  const dir = makeRoot();
  try {
    seedProject(dir);
    const result = await listWorkspaceFiles(dir);
    assert.equal(result.truncated, false);
    assert.deepEqual([...result.files].sort(), [
      'ignored-dir/keep.ts',
      'ignored-dir/nested/deep.ts',
      'src/a.gen.ts',
      'src/a.ts',
      'top.ts',
    ]);
  } finally {
    cleanup(dir);
  }
});

test('.curserignore directory rule excludes files beneath it, others still listed', async () => {
  const dir = makeRoot();
  try {
    seedProject(dir);
    writeFileSync(join(dir, '.curserignore'), 'ignored-dir/\n');
    const result = await listWorkspaceFiles(dir);
    assert.ok(!result.files.some(f => f.startsWith('ignored-dir')));
    assert.ok(result.files.includes('src/a.ts'));
    assert.ok(result.files.includes('src/a.gen.ts'));
    assert.ok(result.files.includes('top.ts'));
  } finally {
    cleanup(dir);
  }
});

test('.curserignore glob rule excludes matching files only', async () => {
  const dir = makeRoot();
  try {
    seedProject(dir);
    writeFileSync(join(dir, '.curserignore'), '*.gen.ts\n');
    const result = await listWorkspaceFiles(dir);
    assert.ok(!result.files.includes('src/a.gen.ts'));
    assert.ok(result.files.includes('src/a.ts'));
    assert.ok(result.files.includes('top.ts'));
  } finally {
    cleanup(dir);
  }
});

test('missing .curserignore lists everything (pre-change behavior)', async () => {
  const dir = makeRoot();
  try {
    seedProject(dir);
    const result = await listWorkspaceFiles(dir);
    assert.equal(result.files.length, 5);
    assert.ok(result.files.includes('ignored-dir/nested/deep.ts'));
    assert.ok(result.files.includes('src/a.gen.ts'));
  } finally {
    cleanup(dir);
  }
});

test('.curserignore with a 600+ char line is skipped gracefully without crashing', async () => {
  const dir = makeRoot();
  try {
    seedProject(dir);
    const longLine = `${'x'.repeat(600)}.ts`;
    writeFileSync(join(dir, '.curserignore'), `${longLine}\nsrc/a.ts\n`);
    const result = await listWorkspaceFiles(dir);
    assert.ok(Array.isArray(result.files));
    assert.ok(result.files.includes('src/a.gen.ts'));
    assert.ok(result.files.includes('top.ts'));
    // The valid second line still applies; the oversized line is ignored.
    assert.ok(!result.files.includes('src/a.ts'));
  } finally {
    cleanup(dir);
  }
});

test('/api/files honors .curserignore over HTTP', async () => {
  const dir = makeRoot();
  try {
    seedProject(dir);
    writeFileSync(join(dir, '.curserignore'), 'ignored-dir/\n');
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
      assert.ok(!body.files.some(f => f.startsWith('ignored-dir')));
      assert.ok(body.files.includes('src/a.ts'));
      assert.ok(body.files.includes('top.ts'));
    } finally {
      await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
    }
  } finally {
    cleanup(dir);
  }
});
