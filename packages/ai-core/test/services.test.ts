import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CheckpointStore, CheckpointConflictError } from '../src/services/checkpoint-store.ts';
import { PatchEngine } from '../src/services/patch-engine.ts';
import { GitStatus } from '../src/services/git-status.ts';

const execFileAsync = promisify(execFile);

async function makeTmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'curser-services-'));
}

async function rmDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout;
}

async function seedRepo(dir: string): Promise<void> {
  await git(dir, ['init', '-q']);
  await git(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
}

test('checkpoint create/restore round-trips binary contents', async () => {
  const dir = await makeTmpDir();
  try {
    const store = new CheckpointStore(dir);
    const file = path.join(dir, 'binary.bin');
    const original = Buffer.from([0, 1, 2, 255, 254, 0, 128, 10]);
    await fs.writeFile(file, original);
    const id = await store.createCheckpoint('before edit', ['binary.bin']);
    await fs.writeFile(file, Buffer.from([9, 8, 7]));
    await assert.rejects(store.rollback(id), CheckpointConflictError);
    const result = await store.rollback(id, { force: true });
    assert.deepEqual([...await fs.readFile(file)], [...original]);
    assert.deepEqual(result.restored, ['binary.bin']);
  } finally {
    await rmDir(dir);
  }
});

test('checkpoint rollback refuses on conflict unless force=true', async () => {
  const dir = await makeTmpDir();
  try {
    const store = new CheckpointStore(dir);
    const file = path.join(dir, 'note.txt');
    await fs.writeFile(file, 'original\n');
    const id = await store.createCheckpoint('snap', ['note.txt']);
    await fs.writeFile(file, 'user edit\n');
    await assert.rejects(store.rollback(id), CheckpointConflictError);
    // File unchanged by refused rollback.
    assert.equal(await fs.readFile(file, 'utf8'), 'user edit\n');
    const forced = await store.rollback(id, { force: true });
    assert.equal(forced.forced, true);
    assert.equal(await fs.readFile(file, 'utf8'), 'original\n');
  } finally {
    await rmDir(dir);
  }
});

test('checkpoint list returns metadata and prune keeps newest', async () => {
  const dir = await makeTmpDir();
  try {
    const store = new CheckpointStore(dir);
    const file = path.join(dir, 'a.txt');
    await fs.writeFile(file, 'v1\n');
    const first = await store.createCheckpoint('first', ['a.txt']);
    // Ensure ordering differs on filesystems with coarse timestamps.
    await new Promise(resolve => setTimeout(resolve, 20));
    await fs.writeFile(file, 'v2\n');
    const second = await store.createCheckpoint('second', ['a.txt']);
    const list = await store.list();
    assert.equal(list.length, 2);
    assert.deepEqual(list.map(entry => entry.label), ['first', 'second']);
    assert.equal(list[0]!.fileCount, 1);
    const pruned = await store.prune(1);
    assert.equal(pruned, 1);
    const remaining = await store.list();
    assert.deepEqual(remaining.map(entry => entry.id), [second]);
    assert.ok(!remaining.some(entry => entry.id === first));
  } finally {
    await rmDir(dir);
  }
});

test('patch engine applies unified diff with context validation', () => {
  const engine = new PatchEngine();
  const original = 'alpha\nbeta\ngamma\ndelta\n';
  const patch = [
    '--- a/file.txt',
    '+++ b/file.txt',
    '@@ -1,4 +1,4 @@',
    ' alpha',
    '-beta',
    '+BETA',
    ' gamma',
    ' delta',
    '',
  ].join('\n');
  const result = engine.applyPatch(original, patch);
  assert.equal(result.status, 'applied');
  assert.equal(result.contents, 'alpha\nBETA\ngamma\ndelta\n');
});

test('patch engine returns not_found for invalid unified context', () => {
  const engine = new PatchEngine();
  const original = 'alpha\nbeta\ngamma\n';
  const patch = [
    '@@ -1,3 +1,3 @@',
    ' alpha',
    '-WRONG',
    '+BETA',
    ' gamma',
    '',
  ].join('\n');
  const result = engine.applyPatch(original, patch);
  assert.equal(result.status, 'not_found');
  assert.equal(result.contents, original);
  assert.equal(result.matchCount, 0);
});

test('patch engine preserves CRLF newline style', () => {
  const engine = new PatchEngine();
  const original = 'alpha\r\nbeta\r\ngamma\r\n';
  const patch = [
    '@@ -1,3 +1,3 @@',
    ' alpha',
    '-beta',
    '+BETA',
    ' gamma',
    '',
  ].join('\n');
  const result = engine.applyPatch(original, patch);
  assert.equal(result.status, 'applied');
  assert.equal(result.contents, 'alpha\r\nBETA\r\ngamma\r\n');
});

test('patch engine falls back to applyHunks for search/replace hunks', () => {
  const engine = new PatchEngine();
  const fuzzy = engine.applyPatch(
    'function f() {\n    return 1;\n}\n',
    [{ search: 'function f() {\n  return 1;\n}', replace: 'function f() {\n  return 2;\n}' }],
  );
  assert.equal(fuzzy.status, 'fuzzy');
  assert.ok(fuzzy.contents.includes('return 2;'));
});

test('git status reports changed files including renames with -z', async () => {
  const dir = await makeTmpDir();
  try {
    await seedRepo(dir);
    const kept = path.join(dir, 'keep.txt');
    await fs.writeFile(kept, 'keep\n');
    const renamed = path.join(dir, 'old-name.txt');
    await fs.writeFile(renamed, 'to be renamed\n');
    await git(dir, ['add', '.']);
    await git(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'add files']);
    await git(dir, ['mv', 'old-name.txt', 'new-name.txt']);
    await fs.writeFile(kept, 'modified\n');

    const status = new GitStatus(dir);
    assert.equal(await status.isGitRepo(dir), true);
    const changed = await status.changedFiles(dir);
    const rename = changed.find(entry => entry.status === 'renamed');
    assert.ok(rename, 'expected a renamed entry in changedFiles output');
    assert.equal(rename!.path, 'new-name.txt');
    assert.equal(rename!.originalPath, 'old-name.txt');
    assert.equal(rename!.staged, true);
    const modified = changed.find(entry => entry.path === 'keep.txt');
    assert.ok(modified, 'expected keep.txt to be reported changed');

    const branch = await status.currentBranch(dir);
    assert.ok(branch.length > 0 && branch !== 'HEAD');
    const summary = await status.stageSummary(dir);
    assert.ok(summary.filesChanged >= 1);
  } finally {
    await rmDir(dir);
  }
});

test('git status rejects roots outside the workspace root', async () => {
  const dir = await makeTmpDir();
  const other = await makeTmpDir();
  try {
    const status = new GitStatus(dir);
    await assert.rejects(status.changedFiles(other), /not under the workspace root/);
  } finally {
    await rmDir(dir);
    await rmDir(other);
  }
});

test('git workingTreeDiff returns empty output on a clean repo', async () => {
  const dir = await makeTmpDir();
  try {
    await seedRepo(dir);
    const status = new GitStatus(dir);
    const diff = await status.workingTreeDiff(dir);
    assert.equal(diff.includes('… [diff truncated]'), false);
    assert.equal(diff.trim(), '');
  } finally {
    await rmDir(dir);
  }
});

test('git workingTreeDiff contains the path and added line after modifying a tracked file', async () => {
  const dir = await makeTmpDir();
  try {
    await seedRepo(dir);
    const file = path.join(dir, 'tracked.txt');
    await fs.writeFile(file, 'before\n');
    await git(dir, ['add', 'tracked.txt']);
    await git(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'add tracked']);
    await fs.writeFile(file, 'before\nafter-change\n');

    const status = new GitStatus(dir);
    const diff = await status.workingTreeDiff(dir);
    assert.ok(diff.includes('tracked.txt'), 'expected diff to mention the file path');
    assert.ok(diff.includes('+after-change'), 'expected diff to include the added line');
  } finally {
    await rmDir(dir);
  }
});

test('git workingTreeDiff enforces the maxBytes cap and appends the marker', async () => {
  const dir = await makeTmpDir();
  try {
    await seedRepo(dir);
    const file = path.join(dir, 'big.txt');
    await fs.writeFile(file, 'line-0\n');
    await git(dir, ['add', 'big.txt']);
    await git(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'add big']);
    const body = Array.from({ length: 200 }, (_, i) => `line-${i}-padding-padding-padding`).join('\n') + '\n';
    await fs.writeFile(file, body);

    const status = new GitStatus(dir);
    const diff = await status.workingTreeDiff(dir, { maxBytes: 64 });
    const marker = '… [diff truncated]';
    assert.ok(diff.endsWith(marker), 'expected diff to end with the truncation marker');
    assert.ok(diff.includes(marker), 'expected diff to contain the truncation marker');
    assert.ok(Buffer.byteLength(diff, 'utf8') <= 64 + Buffer.byteLength(marker, 'utf8') + 1);
  } finally {
    await rmDir(dir);
  }
});

test('checkpoint rollback refuses writes through symlinks escaping the workspace', async () => {
  const dir = await makeTmpDir();
  try {
    const outsideDir = await makeTmpDir();
    try {
      const inside = path.join(dir, 'note.txt');
      await fs.writeFile(inside, 'note\n');
      const store = new CheckpointStore(dir);

      // Checkpoint a real file inside the workspace.
      const id = await store.createCheckpoint('snap', ['note.txt']);

      // Replace it with a symlink escaping the workspace.
      await fs.rm(inside);
      const outside = path.join(outsideDir, 'outside.txt');
      await fs.writeFile(outside, 'outside-original\n');
      await fs.symlink(outside, inside);

      // Rollback must not write through the symlink to the outside target.
      await assert.rejects(store.rollback(id, { force: true }), /resolves outside the workspace/);
      assert.equal(await fs.readFile(outside, 'utf8'), 'outside-original\n');
    } finally {
      await rmDir(outsideDir);
    }
  } finally {
    await rmDir(dir);
  }
});
