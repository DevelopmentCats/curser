import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { StudioIDE } from '../src/ide.ts';
import { buildChatRequest } from '../src/context.ts';

function withTempWorkspaceAsync(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-ignore-'));
  return fn(root).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

test('searchText: .curserignore *.gen.ts excludes generated files', async () => {
  await withTempWorkspaceAsync(async (root) => {
    writeFileSync(join(root, 'a.ts'), 'needle\n', 'utf8');
    writeFileSync(join(root, 'b.gen.ts'), 'needle\n', 'utf8');
    writeFileSync(join(root, '.curserignore'), '*.gen.ts\n', 'utf8');
    const ide = new StudioIDE(root);
    const matches = await ide.searchText('needle');
    assert.deepEqual(matches.map((match) => match.relative), ['a.ts']);
  });
});

test('searchText: .curserignore directory rule prunes ignored-dir', async () => {
  await withTempWorkspaceAsync(async (root) => {
    mkdirSync(join(root, 'ignored-dir'));
    writeFileSync(join(root, 'ignored-dir', 'x.ts'), 'needle\n', 'utf8');
    writeFileSync(join(root, '.curserignore'), 'ignored-dir/\n', 'utf8');
    const ide = new StudioIDE(root);
    const matches = await ide.searchText('needle');
    assert.deepEqual(matches, []);
  });
});

test('searchText: sanity — same tree without .curserignore returns the ignored-dir file', async () => {
  await withTempWorkspaceAsync(async (root) => {
    mkdirSync(join(root, 'ignored-dir'));
    writeFileSync(join(root, 'ignored-dir', 'x.ts'), 'needle\n', 'utf8');
    const ide = new StudioIDE(root);
    const matches = await ide.searchText('needle');
    assert.deepEqual(matches.map((match) => match.relative), ['ignored-dir/x.ts']);
  });
});

test('buildChatRequest: @file: ignored file is excluded from the bundle and prompt', async () => {
  await withTempWorkspaceAsync(async (root) => {
    writeFileSync(join(root, 'b.gen.ts'), 'generated payload\n', 'utf8');
    writeFileSync(join(root, '.curserignore'), '*.gen.ts\n', 'utf8');
    const { finalPrompt, bundle } = await buildChatRequest('@file:b.gen.ts', root);
    assert.equal(bundle.files.length, 0);
    assert.equal(finalPrompt.includes('b.gen.ts'), false);
  });
});

test('buildChatRequest: @search: backend match inside ignored directory is excluded', async () => {
  await withTempWorkspaceAsync(async (root) => {
    mkdirSync(join(root, 'ignored-dir'));
    writeFileSync(join(root, 'ignored-dir', 'x.ts'), 'needle\n', 'utf8');
    writeFileSync(join(root, '.curserignore'), 'ignored-dir/\n', 'utf8');
    const ide = new StudioIDE(root);
    const { finalPrompt, bundle } = await buildChatRequest('explain @search:needle please', root, {
      searchText: (query, options) => ide.searchText(query, options),
    });
    assert.equal(bundle.files.length, 0);
    assert.equal(finalPrompt.includes('ignored-dir/x.ts'), false);
  });
});

test('buildChatRequest: @search: matched *.gen.ts file is filtered through addFile', async () => {
  await withTempWorkspaceAsync(async (root) => {
    writeFileSync(join(root, 'a.ts'), 'needle a\n', 'utf8');
    writeFileSync(join(root, 'b.gen.ts'), 'needle b\n', 'utf8');
    writeFileSync(join(root, '.curserignore'), '*.gen.ts\n', 'utf8');
    // Backend stub returns both matches so the addFile ignore filter is exercised.
    const { bundle } = await buildChatRequest('@search:needle', root, {
      searchText: () =>
        Promise.resolve([
          { absolute: join(root, 'a.ts'), relative: 'a.ts' },
          { absolute: join(root, 'b.gen.ts'), relative: 'b.gen.ts' },
        ]),
    });
    assert.deepEqual(bundle.files.map((file) => file.path), ['a.ts']);
  });
});

test('missing .curserignore changes nothing: searchText still finds files', async () => {
  await withTempWorkspaceAsync(async (root) => {
    writeFileSync(join(root, 'a.ts'), 'needle\n', 'utf8');
    const ide = new StudioIDE(root);
    const matches = await ide.searchText('needle');
    assert.deepEqual(matches.map((match) => match.relative), ['a.ts']);
  });
});

test('malformed .curserignore lines (600-char line) are skipped; searchText still works', async () => {
  await withTempWorkspaceAsync(async (root) => {
    writeFileSync(join(root, 'a.ts'), 'needle\n', 'utf8');
    writeFileSync(join(root, '.curserignore'), `${'x'.repeat(600)}\n`, 'utf8');
    const ide = new StudioIDE(root);
    const matches = await ide.searchText('needle');
    assert.deepEqual(matches.map((match) => match.relative), ['a.ts']);
  });
});
