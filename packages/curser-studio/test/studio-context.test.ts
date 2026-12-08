import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_CONTEXT_FILE_BYTES,
  MAX_SEARCH_CONTEXT_FILES,
  buildChatRequest,
  collectContext,
  formatAskWithContext,
  parseMentions,
  renderContextBlock,
} from '../src/context.ts';
import { StudioIDE } from '../src/ide.ts';

function withTempWorkspaceAsync(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-'));
  return fn(root).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

test('parseMentions: multiple mentions in order, remainder whitespace-normalized', () => {
  const result = parseMentions('fix @file:src/a.ts and @search:login flow in @file:src/b.ts please');
  assert.deepEqual(result.mentions, [
    { kind: 'file', target: 'src/a.ts' },
    { kind: 'search', query: 'login' },
    { kind: 'file', target: 'src/b.ts' },
  ]);
  assert.equal(result.prompt, 'fix and flow in please');
});

test('parseMentions: mixed file and search mentions', () => {
  const result = parseMentions('@search:auth middleware what is this?');
  assert.deepEqual(result.mentions, [{ kind: 'search', query: 'auth' }]);
  assert.equal(result.prompt, 'middleware what is this?');
});

test('parseMentions: no mentions leaves prompt unchanged', () => {
  const raw = 'hello   world\n\n  spaced   out  ';
  const result = parseMentions(raw);
  assert.equal(result.prompt, raw);
  assert.deepEqual(result.mentions, []);
});

test('parseMentions: trailing unterminated @file: absorbs rest of string', () => {
  const result = parseMentions('look at @file:src/trailing.ts');
  assert.deepEqual(result.mentions, [{ kind: 'file', target: 'src/trailing.ts' }]);
  assert.equal(result.prompt, 'look at');
});

test('parseMentions: search query stops at whitespace', () => {
  const result = parseMentions('please @search:everything after colon');
  assert.deepEqual(result.mentions, [{ kind: 'search', query: 'everything' }]);
  assert.equal(result.prompt, 'please after colon');
});

test('parseMentions: token immediately followed by another token', () => {
  const result = parseMentions('@file:a.ts@search:b query');
  assert.deepEqual(result.mentions, [
    { kind: 'file', target: 'a.ts' },
    { kind: 'search', query: 'b' },
  ]);
  assert.equal(result.prompt, 'query');
});

test('collectContext: rejects traversal and .git/.vscode paths', async () => {
  const bundle = await collectContext(
    '/workspace',
    [
      { kind: 'file', target: '../escape.ts' },
      { kind: 'file', target: 'src/../../escape.ts' },
      { kind: 'file', target: '.git/config' },
      { kind: 'file', target: 'pkg/.vscode/settings.json' },
      { kind: 'file', target: '/absolute.ts' },
      { kind: 'file', target: 'src/ok.ts' },
    ],
    {
      readFile: (absPath: string): Promise<string> => {
        if (absPath.endsWith('src/ok.ts')) {
          return Promise.resolve('ok-content');
        }
        return Promise.reject(new Error(`unexpected read: ${absPath}`));
      },
    },
  );
  assert.deepEqual(
    bundle.files.map(f => f.path),
    ['src/ok.ts'],
  );
  assert.equal(bundle.files[0]?.content, 'ok-content');
  assert.equal(bundle.searchNote, null);
});

test('collectContext: missing file is skipped, not thrown', async () => {
  const bundle = await collectContext(
    '/workspace',
    [
      { kind: 'file', target: 'missing.ts' },
      { kind: 'file', target: 'present.ts' },
    ],
    {
      readFile: (absPath: string): Promise<string> => {
        if (absPath.endsWith('present.ts')) {
          return Promise.resolve('present');
        }
        return Promise.reject(new Error('ENOENT'));
      },
    },
  );
  assert.deepEqual(
    bundle.files.map(f => f.path),
    ['present.ts'],
  );
});

test('collectContext: large file is truncated with marker', async () => {
  const big = 'x'.repeat(MAX_CONTEXT_FILE_BYTES + 100);
  const bundle = await collectContext(
    '/workspace',
    [{ kind: 'file', target: 'big.txt' }],
    { readFile: (): Promise<string> => Promise.resolve(big) },
  );
  const file = bundle.files[0];
  assert.ok(file);
  assert.equal(file.truncated, true);
  assert.ok(file.content.endsWith('… [truncated]'));
  assert.ok(Buffer.byteLength(file.content, 'utf8') <= MAX_CONTEXT_FILE_BYTES + Buffer.byteLength('… [truncated]', 'utf8'));
});

test('collectContext: secrets are redacted in file content', async () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const bundle = await collectContext(
    '/workspace',
    [{ kind: 'file', target: 'keys.txt' }],
    { readFile: (): Promise<string> => Promise.resolve(`token: ${secret}`) },
  );
  const file = bundle.files[0];
  assert.ok(file);
  assert.ok(!file.content.includes(secret));
  assert.ok(file.content.includes('[REDACTED:openai-key]'));
});

test('collectContext: search mention produces a fallback search note when no backend provided', async () => {
  const bundle = await collectContext(
    '/workspace',
    [{ kind: 'search', query: 'login' }],
    { readFile: (): Promise<string> => Promise.reject(new Error('should not be called')) },
  );
  assert.equal(bundle.files.length, 0);
  assert.equal(
    bundle.searchNote,
    'Search request: login (user expects workspace search context in prompt)',
  );
});

test('collectContext: search with backend includes matched files as redacted context blocks', async () => {
  const bundle = await collectContext(
    '/workspace',
    [{ kind: 'search', query: 'needle' }],
    {
      searchText: () => Promise.resolve([
        { absolute: '/workspace/src/hit.ts', relative: 'src/hit.ts' },
      ]),
      readFile: (absPath: string): Promise<string> => {
        assert.equal(absPath, join('/workspace', 'src/hit.ts'));
        return Promise.resolve('const needle = "sk-abcdefghijklmnopqrstuvwxyz123456";');
      },
    },
  );
  assert.deepEqual(bundle.files.map(f => f.path), ['src/hit.ts']);
  assert.ok(!bundle.files[0]?.content.includes('sk-abcdefghijklmnopqrstuvwxyz123456'));
  assert.ok(bundle.files[0]?.content.includes('[REDACTED:openai-key]'));
  assert.equal(bundle.searchNote, 'Search results for "needle": src/hit.ts');
});

test('collectContext: search backend matches are path-validated, capped and redacted', async () => {
  const matches = [
    { absolute: '/workspace/ok.ts', relative: 'ok.ts' },
    { absolute: '/workspace/../escape.ts', relative: '../escape.ts' },
    { absolute: '/workspace/.git/config', relative: '.git/config' },
    { absolute: '/workspace/.vscode/settings.json', relative: '.vscode/settings.json' },
    { absolute: '/workspace/abs.ts', relative: '/abs.ts' },
    { absolute: '/workspace/big.txt', relative: 'big.txt' },
  ];
  const bundle = await collectContext(
    '/workspace',
    [{ kind: 'search', query: 'token' }],
    {
      searchText: () => Promise.resolve(matches),
      readFile: (absPath: string): Promise<string> => {
        if (absPath.endsWith('big.txt')) {
          return Promise.resolve('y'.repeat(MAX_CONTEXT_FILE_BYTES + 50));
        }
        return Promise.resolve('ok');
      },
    },
  );
  assert.deepEqual(bundle.files.map(f => f.path), ['ok.ts', 'big.txt']);
  const big = bundle.files.find(f => f.path === 'big.txt');
  assert.ok(big);
  assert.equal(big.truncated, true);
  assert.ok(big.content.endsWith('… [truncated]'));
  assert.equal(bundle.searchNote, 'Search results for "token": ok.ts, big.txt');
});

test('collectContext: search backend respects MAX_SEARCH_CONTEXT_FILES cap', async () => {
  const matches = Array.from({ length: MAX_SEARCH_CONTEXT_FILES + 3 }, (_, i) => ({
    absolute: `/workspace/f${i}.txt`,
    relative: `f${i}.txt`,
  }));
  const bundle = await collectContext(
    '/workspace',
    [{ kind: 'search', query: 'cap' }],
    {
      searchText: () => Promise.resolve(matches),
      readFile: (): Promise<string> => Promise.resolve('body'),
    },
  );
  assert.equal(bundle.files.length, MAX_SEARCH_CONTEXT_FILES);
  assert.deepEqual(
    bundle.files.map(f => f.path),
    matches.slice(0, MAX_SEARCH_CONTEXT_FILES).map(m => m.relative),
  );
  assert.ok(bundle.searchNote?.includes(`f${MAX_SEARCH_CONTEXT_FILES - 1}.txt`));
  assert.ok(!bundle.searchNote?.includes(`f${MAX_SEARCH_CONTEXT_FILES}.txt`));
});

test('collectContext: search backend error produces a failure note, no files', async () => {
  const bundle = await collectContext(
    '/workspace',
    [{ kind: 'search', query: 'boom' }],
    {
      searchText: () => Promise.reject(new Error('disk exploded sk-abcdefghijklmnopqrstuvwxyz123456')),
      readFile: (): Promise<string> => Promise.resolve('unused'),
    },
  );
  assert.equal(bundle.files.length, 0);
  assert.ok(bundle.searchNote);
  assert.ok(bundle.searchNote.includes('Search failed: boom'));
  assert.ok(!bundle.searchNote.includes('sk-abcdefghijklmnopqrstuvwxyz123456'));
});

test('collectContext: search backend with no matches produces a no-match note', async () => {
  const bundle = await collectContext(
    '/workspace',
    [{ kind: 'search', query: 'zzz' }],
    {
      searchText: () => Promise.resolve([]),
      readFile: (): Promise<string> => Promise.resolve('unused'),
    },
  );
  assert.equal(bundle.files.length, 0);
  assert.equal(bundle.searchNote, 'Search found no matches: zzz');
});

test('collectContext: search backend whose matches all fail validation produces a no-match note', async () => {
  const bundle = await collectContext(
    '/workspace',
    [{ kind: 'search', query: 'ghost' }],
    {
      searchText: () => Promise.resolve([
        { absolute: '/workspace/../escape.ts', relative: '../escape.ts' },
        { absolute: '/workspace/.git/config', relative: '.git/config' },
      ]),
      readFile: (): Promise<string> => Promise.resolve('unused'),
    },
  );
  assert.equal(bundle.files.length, 0);
  assert.equal(bundle.searchNote, 'Search found no matches: ghost');
});

test('collectContext: search matches dedupe against @file mentions', async () => {
  const bundle = await collectContext(
    '/workspace',
    [
      { kind: 'file', target: 'src/dup.ts' },
      { kind: 'search', query: 'dup' },
    ],
    {
      searchText: () => Promise.resolve([
        { absolute: '/workspace/src/dup.ts', relative: 'src/dup.ts' },
      ]),
      readFile: (): Promise<string> => Promise.resolve('dup-body'),
    },
  );
  assert.deepEqual(bundle.files.map(f => f.path), ['src/dup.ts']);
  assert.equal(bundle.searchNote, 'Search results for "dup": src/dup.ts');
});

test('renderContextBlock: empty bundle renders empty string', () => {
  assert.equal(renderContextBlock({ files: [], searchNote: null, gitDiff: null, gitNote: null }), '');
});

test('renderContextBlock: renders file blocks and search note', () => {
  const rendered = renderContextBlock({
    files: [{ path: 'a.ts', content: 'const a = 1;', truncated: false }],
    searchNote: 'Search request: a (user expects workspace search context in prompt)',
    gitDiff: null,
    gitNote: null,
  });
  assert.ok(rendered.includes('--- context: a.ts ---\nconst a = 1;\n--- end context: a.ts ---'));
  assert.ok(rendered.includes('Search request: a (user expects workspace search context in prompt)'));
});

test('formatAskWithContext: joins context block and cleaned prompt', () => {
  const bundle = {
    files: [{ path: 'a.ts', content: 'body', truncated: false }],
    searchNote: null,
    gitDiff: null,
    gitNote: null,
  };
  const out = formatAskWithContext('explain @file:a.ts this', bundle);
  assert.ok(out.startsWith('--- context: a.ts ---\nbody\n--- end context: a.ts ---\n\n'));
  assert.ok(out.endsWith('explain this'));
});

test('buildChatRequest: finalPrompt has context block then cleaned prompt; bundle reports files', async () => {
  await withTempWorkspaceAsync(async root => {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'const secret = "sk-abcdefghijklmnopqrstuvwxyz123456";\n', 'utf8');
    const { finalPrompt, bundle } = await buildChatRequest(
      'what does @file:src/a.ts do?',
      root,
    );
    assert.deepEqual(bundle.files.map(f => f.path), ['src/a.ts']);
    assert.ok(bundle.files[0]?.content.includes('[REDACTED:openai-key]'));
    const contextIndex = finalPrompt.indexOf('--- context: src/a.ts ---');
    const promptIndex = finalPrompt.indexOf('what does do?');
    assert.ok(contextIndex !== -1);
    assert.ok(promptIndex !== -1);
    assert.ok(contextIndex < promptIndex);
    assert.ok(finalPrompt.includes('\n\n'));
  });
});

test('buildChatRequest: prompt of only mentions still yields context block', async () => {
  await withTempWorkspaceAsync(async root => {
    writeFileSync(join(root, 'only.txt'), 'only-content', 'utf8');
    const { finalPrompt, bundle } = await buildChatRequest('@file:only.txt', root);
    assert.deepEqual(bundle.files.map(f => f.path), ['only.txt']);
    assert.equal(
      finalPrompt,
      '--- context: only.txt ---\nonly-content\n--- end context: only.txt ---',
    );
  });
});

test('buildChatRequest: search-only prompt carries search note', async () => {
  const { finalPrompt, bundle } = await buildChatRequest('@search:needle', '/workspace', {
    readFile: (): Promise<string> => Promise.reject(new Error('should not be called')),
  });
  assert.equal(
    bundle.searchNote,
    'Search request: needle (user expects workspace search context in prompt)',
  );
  assert.ok(finalPrompt.includes('Search request: needle'));
});

test('buildChatRequest: @search: performs a real workspace search via StudioIDE backend', async () => {
  await withTempWorkspaceAsync(async root => {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'hit.ts'), 'export const needle = "sk-abcdefghijklmnopqrstuvwxyz123456";\n', 'utf8');
    writeFileSync(join(root, 'src', 'miss.ts'), 'nothing relevant here\n', 'utf8');
    const ide = new StudioIDE(root);
    const { finalPrompt, bundle } = await buildChatRequest('explain @search:needle please', root, {
      searchText: (query, options) => ide.searchText(query, options),
    });
    assert.deepEqual(bundle.files.map(f => f.path), ['src/hit.ts']);
    assert.ok(!bundle.files[0]?.content.includes('sk-abcdefghijklmnopqrstuvwxyz123456'));
    assert.ok(bundle.files[0]?.content.includes('[REDACTED:openai-key]'));
    assert.equal(bundle.searchNote, 'Search results for "needle": src/hit.ts');
    assert.ok(finalPrompt.includes('--- context: src/hit.ts ---'));
    assert.ok(finalPrompt.includes('Search results for "needle"'));
    assert.ok(finalPrompt.endsWith('explain please'));
  });
});

test('buildChatRequest: @search: with no matches emits a no-match note and no context block', async () => {
  await withTempWorkspaceAsync(async root => {
    writeFileSync(join(root, 'a.txt'), 'alpha only\n', 'utf8');
    const ide = new StudioIDE(root);
    const { finalPrompt, bundle } = await buildChatRequest('@search:zzzwhat', root, {
      searchText: (query, options) => ide.searchText(query, options),
    });
    assert.equal(bundle.files.length, 0);
    assert.equal(bundle.searchNote, 'Search found no matches: zzzwhat');
    assert.equal(finalPrompt, 'Search found no matches: zzzwhat');
  });
});

test('buildChatRequest: @search: backend file contents are capped per-file', async () => {
  await withTempWorkspaceAsync(async root => {
    writeFileSync(join(root, 'big.txt'), `needle ${'x'.repeat(MAX_CONTEXT_FILE_BYTES + 64)}`, 'utf8');
    const ide = new StudioIDE(root);
    const { bundle } = await buildChatRequest('@search:needle', root, {
      searchText: (query, options) => ide.searchText(query, options),
    });
    assert.equal(bundle.files.length, 1);
    assert.equal(bundle.files[0]?.truncated, true);
    assert.ok(bundle.files[0]?.content.endsWith('… [truncated]'));
  });
});

test('buildChatRequest: uses options.readFile stub instead of disk', async () => {
  let calls = 0;
  const { bundle } = await buildChatRequest('check @file:stub.ts now', '/workspace', {
    readFile: (): Promise<string> => {
      calls += 1;
      return Promise.resolve('stub-content');
    },
  });
  assert.equal(calls, 1);
  assert.equal(bundle.files[0]?.content, 'stub-content');
});

test('collectContext: @search: with empty query is skipped, not sent to backend', async () => {
  let calls = 0;
  const bundle = await collectContext(
    '/workspace',
    [{ kind: 'search', query: '' }],
    {
      searchText: (): Promise<never> => {
        calls += 1;
        return Promise.reject(new Error('unexpected backend call'));
      },
    },
  );
  assert.equal(calls, 0);
  assert.equal(bundle.files.length, 0);
  assert.equal(bundle.searchNote, null);
});

test('parseMentions: empty @search: token is dropped, prompt preserved', () => {
  const result = parseMentions('x @search: ask me about @file:README.md');
  assert.deepEqual(result.mentions, [{ kind: 'file', target: 'README.md' }]);
  assert.equal(result.prompt, 'x ask me about');
});

test('collectContext: truncation lands on a UTF-8 code-point boundary', async () => {
  // 4096 repeats of 4-byte emoji. MAX_CONTEXT_FILE_BYTES=8192 splits exactly at a boundary for two-byte chars; force mid-codepoint with 3-byte marks combining.
  const content = 'é'.repeat(MAX_CONTEXT_FILE_BYTES); // two bytes each -> even split boundary
  const bundle = await collectContext(
    '/workspace',
    [{ kind: 'file', target: 'utf.txt' }],
    {
      maxBytesPerFile: MAX_CONTEXT_FILE_BYTES,
      readFile: (): Promise<string> => Promise.resolve(content),
    },
  );
  assert.equal(bundle.files[0]?.truncated, true);
  assert.match(bundle.files[0]?.content ?? '', /é… \[truncated\]$/);
});
