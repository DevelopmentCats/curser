import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyWithCheckpoint,
  listCheckpointEntries,
  undoCheckpoint,
  UndoConflictError,
} from '../src/checkpoints.ts';
import { proposeEdit } from '../src/editor.ts';

const MAIN_TS = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.ts');

function withTempWorkspace(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-checkpoints-'));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function withTempWorkspaceAsync(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-checkpoints-'));
  return fn(root).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

/** Runs the Studio REPL end-to-end with `input` fed on stdin. */
function runStudio(root: string, input: string): string {
  return execFileSync(process.execPath, ['--experimental-strip-types', MAIN_TS, root], {
    input,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env },
  });
}

const EDIT_BLOCK = [
  ':edit notes.txt',
  '@@ SEARCH',
  'hello world',
  '@@ REPLACE',
  'hello curser',
  '@@',
].join('\n');

test('session: :apply prints checkpoint id and path; :checkpoint lists metadata without contents', () => {
  withTempWorkspace(root => {
    writeFileSync(join(root, 'notes.txt'), 'hello world\n', 'utf8');
    const output = runStudio(root, `${EDIT_BLOCK}\n:apply\n:checkpoint\n:quit\n`);

    const applyMatch = /checkpoint ([0-9a-f]{8}) applied to notes\.txt \(id: ([0-9a-f-]{36})\)/.exec(output);
    assert.ok(applyMatch, `expected apply to print a checkpoint line, got:\n${output}`);
    const checkpointId = applyMatch[2] as string;
    assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), 'hello curser\n');

    // :checkpoint lists the recorded checkpoint with the expected metadata shape.
    const listLine = output
      .split('\n')
      .find(line => line.includes('fileCount=') && line.includes(checkpointId));
    assert.ok(listLine, 'expected :checkpoint to list the applied checkpoint');
    assert.match(listLine, /label=pre-apply notes\.txt/);
    assert.match(listLine, /createdAt=/);
    assert.match(listLine, /fileCount=1/);
    assert.match(listLine, /totalBytes=12/);
    // No file contents or secrets are printed.
    assert.ok(!listLine.includes('hello world'));
  });
});

test('session: :undo with explicit id rolls back, unknown id fails without writing', () => {
  withTempWorkspace(root => {
    writeFileSync(join(root, 'notes.txt'), 'hello world\n', 'utf8');
    const output = runStudio(root, `${EDIT_BLOCK}\n:apply\n:undo not-a-real-id\n:quit\n`);
    assert.match(output, /undo failed: /);
    // The file is untouched by a failed undo.
    assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), 'hello curser\n');
  });
});

const NOOP_EDIT_BLOCK = [
  ':edit notes.txt',
  '@@ SEARCH',
  'hello world',
  '@@ REPLACE',
  'hello world',
  '@@',
].join('\n');

test('session: :undo rolls back cleanly when the file bytes match the checkpoint', () => {
  withTempWorkspace(root => {
    writeFileSync(join(root, 'notes.txt'), 'hello world\n', 'utf8');
    // A no-op reviewed edit is still written by :apply; since the bytes are
    // identical, the conflict check passes and :undo succeeds.
    const output = runStudio(root, `${NOOP_EDIT_BLOCK}\n:apply\n:undo\n:quit\n`);
    const applyMatch = /\(id: ([0-9a-f-]{36})\)/.exec(output);
    assert.ok(applyMatch);
    const checkpointId = applyMatch[1] as string;
    assert.match(
      output,
      new RegExp(`undone checkpoint [0-9a-f]{8} \\(id: ${checkpointId}\\) — restored: notes\\.txt`),
    );
    assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), 'hello world\n');
  });
});

test('session: :undo restores the pre-apply contents after a reviewed edit in the same session', () => {
  withTempWorkspace(root => {
    writeFileSync(join(root, 'notes.txt'), 'hello world\n', 'utf8');
    const output = runStudio(root, `${EDIT_BLOCK}\n:apply\n:undo\n:quit\n`);
    assert.match(output, /undone checkpoint [0-9a-f]{8}/);
    // Pre-apply bytes restored.
    assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), 'hello world\n');
  });
});

test('session: :checkpoint with an argument prints usage; :undo with two arguments prints usage', () => {
  withTempWorkspace(root => {
    const output = runStudio(root, ':checkpoint extra\n:undo one two\n:quit\n');
    assert.match(output, /usage: :checkpoint/);
    assert.match(output, /usage: :undo \[checkpoint-id\] — at most one checkpoint-id is accepted/);
  });
});

test('session: :undo with no checkpoints recorded reports nothing to undo', () => {
  withTempWorkspace(root => {
    const output = runStudio(root, ':undo\n:quit\n');
    assert.match(output, /undo failed: no checkpoints recorded/);
  });
});

test('session: :checkpoint with no checkpoints prints empty state', () => {
  withTempWorkspace(root => {
    const output = runStudio(root, ':checkpoint\n:quit\n');
    assert.match(output, /no checkpoints recorded/);
  });
});

test('helper: applyWithCheckpoint leaves the file untouched when checkpoint creation fails', async () => {
  await withTempWorkspaceAsync(async root => {
    writeFileSync(join(root, 'notes.txt'), 'hello world\n', 'utf8');
    // Force CheckpointStore.createCheckpoint to fail: `.curser/checkpoints`
    // cannot be created because `.curser/checkpoints` exists as a file.
    mkdirSync(join(root, '.curser'), { recursive: true });
    writeFileSync(join(root, '.curser', 'checkpoints'), 'not a directory\n', 'utf8');

    const proposal = proposeEdit(root, 'notes.txt', [
      '@@ SEARCH',
      'hello world',
      '@@ REPLACE',
      'hello curser',
      '@@',
    ].join('\n'));
    await assert.rejects(applyWithCheckpoint(root, proposal));
    assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), 'hello world\n');
  });
});

test('helper: undoCheckpoint throws UndoConflictError listing conflicts without writing', async () => {
  await withTempWorkspaceAsync(async root => {
    writeFileSync(join(root, 'notes.txt'), 'hello world\n', 'utf8');
    const proposal = proposeEdit(root, 'notes.txt', [
      '@@ SEARCH',
      'hello world',
      '@@ REPLACE',
      'hello curser',
      '@@',
    ].join('\n'));
    await applyWithCheckpoint(root, proposal);
    // Passes expected post-apply bytes from the session so the deterministic path engages.
    await undoCheckpoint(root, undefined, { expectedPostWrite: new Map([['notes.txt', Buffer.from('hello curser\n', 'utf8')]]) });
    assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), 'hello world\n');

    // Second rollback requires bytes to match the expected post-write state; otherwise it fails closed.
    writeFileSync(join(root, 'notes.txt'), 'hand edit\n', 'utf8');
    await assert.rejects(
      undoCheckpoint(root, undefined, { expectedPostWrite: new Map([['notes.txt', Buffer.from('hello curser\n', 'utf8')]]) }),
      UndoConflictError,
    );
    const entries = await listCheckpointEntries(root);
    const first = entries[0]!;
    assert.match(first.id, /^[0-9a-f-]{36}$/);
    assert.equal(first.fileCount, 1);
    assert.equal(first.totalBytes, 'hello world\n'.length);
    assert.equal(first.label, 'pre-apply notes.txt');
  });
});

test('helper: :undo succeeds when expected post-apply bytes are supplied even after a content change by the session', async () => {
  await withTempWorkspaceAsync(async root => {
    writeFileSync(join(root, 'notes.txt'), 'hello world\n', 'utf8');
    const proposal = proposeEdit(root, 'notes.txt', [
      '@@ SEARCH',
      'hello world',
      '@@ REPLACE',
      'hello curser',
      '@@',
    ].join('\n'));
    const applied = await applyWithCheckpoint(root, proposal);
    // The session tracks expected post-apply bytes; passing them lets :undo restore.
    await undoCheckpoint(root, applied.checkpointId, {
      expectedPostWrite: new Map([['notes.txt', Buffer.from('hello curser\n', 'utf8')]]),
    });
    assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), 'hello world\n');
  });
});

test('helper: :undo fail-closes when bytes changed after apply', async () => {
  await withTempWorkspaceAsync(async root => {
    writeFileSync(join(root, 'notes.txt'), 'hello world\n', 'utf8');
    const proposal = proposeEdit(root, 'notes.txt', [
      '@@ SEARCH',
      'hello world',
      '@@ REPLACE',
      'hello curser',
      '@@',
    ].join('\n'));
    const applied = await applyWithCheckpoint(root, proposal);
    writeFileSync(join(root, 'notes.txt'), 'hand edit\n', 'utf8');
    await assert.rejects(
      undoCheckpoint(root, applied.checkpointId, {
        expectedPostWrite: new Map([['notes.txt', Buffer.from('hello curser\n', 'utf8')]]),
      }),
      UndoConflictError,
    );
    assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), 'hand edit\n');
  });
});
