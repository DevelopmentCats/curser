import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_CONTEXT_FILE_BYTES,
  buildChatRequest,
} from '../src/context.ts';

function withTempWorkspaceAsync(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-ask-'));
  return fn(root).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

const DIFF = 'diff --git a/x b/x\n+line\n';

test('buildChatRequest: @git: includes the git diff block and marks bundle.gitDiff', async () => {
  const { finalPrompt, bundle } = await buildChatRequest('explain @git:', '/workspace', {
    gitDiff: () => Promise.resolve(DIFF),
  });
  assert.ok(finalPrompt.includes('--- context: git diff ---\n'));
  assert.ok(finalPrompt.includes('+line'));
  assert.ok(finalPrompt.includes('--- end context: git diff ---'));
  assert.equal(bundle.gitDiff, DIFF);
  assert.equal(bundle.gitNote, null);
});

test('buildChatRequest: @git:diff alias is accepted (case-insensitive)', async () => {
  const { finalPrompt, bundle } = await buildChatRequest('explain @git:DIFF', '/workspace', {
    gitDiff: () => Promise.resolve(DIFF),
  });
  assert.ok(finalPrompt.includes('--- context: git diff ---'));
  assert.equal(bundle.gitDiff, DIFF);
});

test('buildChatRequest: gitDiff backend throwing yields a redacted unavailable note', async () => {
  const { finalPrompt, bundle } = await buildChatRequest('explain @git:', '/workspace', {
    gitDiff: () => Promise.reject(new Error('boom sk-abcdefghijklmnopqrstuvwxyz123456')),
  });
  assert.equal(bundle.gitDiff, null);
  assert.ok(bundle.gitNote?.includes('Git diff unavailable'));
  assert.ok(!bundle.gitNote?.includes('sk-abcdefghijklmnopqrstuvwxyz123456'));
  assert.ok(finalPrompt.includes('Git diff unavailable'));
  assert.ok(!finalPrompt.includes('sk-abcdefghijklmnopqrstuvwxyz123456'));
});

test('buildChatRequest: @git: with no gitDiff backend yields an unavailable note and no diff block', async () => {
  const { finalPrompt, bundle } = await buildChatRequest('explain @git:', '/workspace');
  assert.equal(bundle.gitDiff, null);
  assert.equal(bundle.gitNote, 'Git diff requested but unavailable (no diff backend configured)');
  assert.ok(finalPrompt.includes('Git diff requested but unavailable'));
  assert.ok(!finalPrompt.includes('--- context: git diff ---'));
});

test('buildChatRequest: @git:nonsense is ignored silently', async () => {
  let called = 0;
  const { finalPrompt, bundle } = await buildChatRequest('explain @git:nonsense', '/workspace', {
    gitDiff: () => {
      called += 1;
      return Promise.resolve(DIFF);
    },
  });
  assert.equal(called, 0);
  assert.equal(bundle.gitDiff, null);
  assert.equal(bundle.gitNote, null);
  assert.ok(!finalPrompt.includes('--- context: git diff ---'));
  assert.ok(finalPrompt.includes('explain'));
});

test('buildChatRequest: @file: and @git: combine; context block precedes the prompt', async () => {
  await withTempWorkspaceAsync(async root => {
    writeFileSync(join(root, 'a.txt'), 'file-body', 'utf8');
    const { finalPrompt, bundle } = await buildChatRequest('explain @file:a.txt @git:', root, {
      gitDiff: () => Promise.resolve(DIFF),
    });
    assert.deepEqual(bundle.files.map(f => f.path), ['a.txt']);
    assert.equal(bundle.gitDiff, DIFF);
    const fileIndex = finalPrompt.indexOf('--- context: a.txt ---');
    const gitIndex = finalPrompt.indexOf('--- context: git diff ---');
    const promptIndex = finalPrompt.indexOf('explain');
    assert.ok(fileIndex !== -1);
    assert.ok(gitIndex !== -1);
    assert.ok(promptIndex !== -1);
    assert.ok(fileIndex < gitIndex);
    assert.ok(gitIndex < promptIndex);
  });
});

test('buildChatRequest: oversized git diff is truncated with a marker', async () => {
  const bigDiff = `diff --git a/big b/big\n${'x'.repeat(9000)}`;
  const { bundle } = await buildChatRequest('explain @git:', '/workspace', {
    gitDiff: () => Promise.resolve(bigDiff),
  });
  assert.ok(bundle.gitDiff?.includes('[truncated]'));
  assert.ok(
    bundle.gitDiff !== null &&
      Buffer.byteLength(bundle.gitDiff, 'utf8') <= MAX_CONTEXT_FILE_BYTES + Buffer.byteLength('… [truncated]', 'utf8'),
  );
});

test('buildChatRequest: multiple @git: mentions fetch the diff only once', async () => {
  let called = 0;
  const { bundle } = await buildChatRequest('explain @git: and again @git:diff', '/workspace', {
    gitDiff: () => {
      called += 1;
      return Promise.resolve(DIFF);
    },
  });
  assert.equal(called, 1);
  assert.equal(bundle.gitDiff, DIFF);
});
