import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { StudioIDE } from '../src/ide.ts';

const SECRET = 'sk-ABCDEFGHIJKLMNOP1234567890';

function withTempWorkspaceAsync(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-ide-'));
  return fn(root).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

test('StudioIDE workspaceRoots returns the resolved root with POSIX relative path', async () => {
  await withTempWorkspaceAsync(async (root) => {
    const ide = new StudioIDE(root);
    const roots = await ide.workspaceRoots();
    assert.equal(roots.length, 1);
    const first = roots[0];
    assert.ok(first);
    assert.equal(first.absolute, root);
    assert.equal(first.relative, '.');
  });
});

test('StudioIDE readFile redacts secret-looking strings', async () => {
  await withTempWorkspaceAsync(async (root) => {
    writeFileSync(join(root, 'secret.txt'), `token ${SECRET}\n`, 'utf8');
    const ide = new StudioIDE(root);
    const contents = await ide.readFile({ absolute: join(root, 'secret.txt'), relative: 'secret.txt' });
    assert.ok(contents);
    assert.equal(contents.includes(SECRET), false);
    assert.ok(contents.includes('[REDACTED:openai-key]'));
  });
});

test('StudioIDE readFile returns null for missing files', async () => {
  await withTempWorkspaceAsync(async (root) => {
    const ide = new StudioIDE(root);
    const contents = await ide.readFile({ absolute: join(root, 'nope.txt'), relative: 'nope.txt' });
    assert.equal(contents, null);
  });
});

test('StudioIDE writeFile refuses .git paths', async () => {
  await withTempWorkspaceAsync(async (root) => {
    mkdirSync(join(root, '.git'), { recursive: true });
    const ide = new StudioIDE(root);
    await assert.rejects(
      ide.writeFile({ absolute: join(root, '.git', 'config'), relative: '.git/config' }, 'x'),
      /\.git/,
    );
  });
});

test('StudioIDE writeFile creates missing parent directories', async () => {
  await withTempWorkspaceAsync(async (root) => {
    const ide = new StudioIDE(root);
    const target = join(root, 'new', 'nested', 'out.txt');
    await ide.writeFile({ absolute: target, relative: 'new/nested/out.txt' }, 'hello');
    const contents = await ide.readFile({ absolute: target, relative: 'new/nested/out.txt' });
    assert.equal(contents, 'hello');
  });
});

test('StudioIDE writeFile rejects paths escaping the root', async () => {
  await withTempWorkspaceAsync(async (root) => {
    const ide = new StudioIDE(root);
    const outside = join(root, '..', 'escape.txt');
    await assert.rejects(
      ide.writeFile({ absolute: outside, relative: '../escape.txt' }, 'x'),
      /escape/,
    );
  });
});

test('StudioIDE searchText finds case-insensitive substring matches', async () => {
  await withTempWorkspaceAsync(async (root) => {
    writeFileSync(join(root, 'a.txt'), 'Alpha first\n', 'utf8');
    writeFileSync(join(root, 'b.txt'), 'beta Alpha again\n', 'utf8');
    writeFileSync(join(root, 'c.txt'), 'nothing here\n', 'utf8');
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(join(root, 'node_modules', 'skip.txt'), 'alpha hidden\n', 'utf8');
    const ide = new StudioIDE(root);
    const matches = await ide.searchText('alpha');
    const rels = matches.map((match) => match.relative).sort();
    assert.deepEqual(rels, ['a.txt', 'b.txt']);
  });
});

test('StudioIDE searchText respects maxResults', async () => {
  await withTempWorkspaceAsync(async (root) => {
    for (let i = 0; i < 5; i += 1) {
      writeFileSync(join(root, `f${i}.txt`), 'alpha line\n', 'utf8');
    }
    const ide = new StudioIDE(root);
    const matches = await ide.searchText('alpha', { maxResults: 2 });
    assert.equal(matches.length, 2);
  });
});

test('StudioIDE audit counts events without storing them', () => {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-ide-'));
  try {
    const ide = new StudioIDE(root);
    assert.equal(ide.auditCount, 0);
    ide.audit({ kind: 'model.request', timestamp: new Date().toISOString(), summary: 'one' });
    ide.audit({ kind: 'tool.call', timestamp: new Date().toISOString(), summary: 'two' });
    assert.equal(ide.auditCount, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('StudioIDE activeDocument returns null', async () => {
  await withTempWorkspaceAsync(async (root) => {
    const ide = new StudioIDE(root);
    assert.equal(await ide.activeDocument(), null);
  });
});

test('StudioIDE writeFile refuses a symlink target outside the workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-ide-link-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'curser-studio-ide-out-'));
  try {
    const target = join(root, 'link.txt');
    const outside = join(outsideDir, 'outside.txt');
    writeFileSync(outside, 'outside\n', 'utf8');
    symlinkSync(outside, target);

    const ide = new StudioIDE(root);
    await assert.rejects(
      ide.writeFile({ absolute: target, relative: 'link.txt' }, 'hello'),
      /escapes the workspace/,
    );
    assert.equal(readFileSync(outside, 'utf8'), 'outside\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});
