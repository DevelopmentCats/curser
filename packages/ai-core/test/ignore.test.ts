import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseIgnoreLines,
  createIgnoreMatcher,
  loadCurserignore,
  isValidIgnoreRelPath,
  MAX_IGNORE_LINE_BYTES,
} from '../src/services/ignore.ts';

async function makeTmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'curser-ignore-'));
}

async function rmDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

test('parseIgnoreLines: comments, blanks, negation, dir-only, anchored', () => {
  const rules = parseIgnoreLines([
    '# comment',
    '',
    '   ',
    '!keep.gen.ts',
    'build/',
    '/root-only.ts',
    'pkg/secret.ts',
    'no-slash-here',
  ]);
  assert.equal(rules.length, 5);
  const [neg, dirOnly, rootAnchor, midAnchor, plain] = rules;
  assert.equal(neg!.negation, true);
  assert.deepEqual(neg!.segments, ['keep.gen.ts']);
  assert.equal(dirOnly!.directoryOnly, true);
  assert.equal(dirOnly!.anchored, false);
  assert.deepEqual(dirOnly!.segments, ['build']);
  assert.equal(rootAnchor!.anchored, true);
  assert.deepEqual(rootAnchor!.segments, ['root-only.ts']);
  assert.equal(midAnchor!.anchored, true);
  assert.deepEqual(midAnchor!.segments, ['pkg', 'secret.ts']);
  assert.equal(plain!.anchored, false);
  assert.equal(plain!.negation, false);
});

test('loadCurserignore: missing file and directory path return empty matcher', async () => {
  const dir = await makeTmpDir();
  try {
    const missing = loadCurserignore(dir);
    assert.equal(missing.isIgnored('anything/at/all.ts', false), false);
    assert.equal(missing.isIgnored('node_modules', true), false);
    // Passing the directory path itself (load from a root that is a dir) works,
    // but loadCurserignore joins CURSERIGNORE_RELATIVE_PATH. Point it at a path
    // whose child '.curserignore' is a directory to exercise non-file.
    await fs.mkdir(path.join(dir, '.curserignore'));
    const onDir = loadCurserignore(dir);
    assert.equal(onDir.isIgnored('x.ts', false), false);
  } finally {
    await rmDir(dir);
  }
});

test('isIgnored: basic dir-only, any-depth glob, anchored rules, negation last-match-wins', () => {
  const matcher = createIgnoreMatcher([
    'dist/',
    '*.gen.ts',
    '/build/out.ts',
    'pkg/secret.ts',
    '!keep.gen.ts',
  ]);
  assert.equal(matcher.isIgnored('dist/a.js', false), true);
  assert.equal(matcher.isIgnored('dist', true), true);
  assert.equal(matcher.isIgnored('src/dist/a.js', false), true);
  assert.equal(matcher.isIgnored('src/a.gen.ts', false), true);
  assert.equal(matcher.isIgnored('a.gen.ts', false), true);
  assert.equal(matcher.isIgnored('build/out.ts', false), true);
  assert.equal(matcher.isIgnored('src/build/out.ts', false), false);
  assert.equal(matcher.isIgnored('pkg/secret.ts', false), true);
  assert.equal(matcher.isIgnored('sub/pkg/secret.ts', false), false);
  assert.equal(matcher.isIgnored('keep.gen.ts', false), false);
});

test('isIgnored throws TypeError on invalid relPath', () => {
  const matcher = createIgnoreMatcher(['x']);
  assert.throws(() => matcher.isIgnored('/absolute.ts'), TypeError);
  assert.throws(() => matcher.isIgnored('a/../b.ts'), TypeError);
  assert.throws(() => matcher.isIgnored('.'), TypeError);
  assert.throws(() => matcher.isIgnored(''), TypeError);
  assert.throws(() => matcher.isIgnored('a//b.ts'), TypeError);
  assert.throws(() => matcher.isIgnored('a/./b.ts'), TypeError);
});

test('isValidIgnoreRelPath unit checks', () => {
  assert.equal(isValidIgnoreRelPath('a/b/c.ts'), true);
  assert.equal(isValidIgnoreRelPath('/a'), false);
  assert.equal(isValidIgnoreRelPath('a/..'), false);
  assert.equal(isValidIgnoreRelPath(''), false);
  assert.equal(isValidIgnoreRelPath('a/./b'), false);
  assert.equal(isValidIgnoreRelPath('.git/x'), true);
  assert.equal(isValidIgnoreRelPath('.curserignore'), true);
  assert.equal(isValidIgnoreRelPath('a//b'), false);
});

test('lines longer than MAX_IGNORE_LINE_BYTES are skipped', () => {
  const longName = 'a'.repeat(600);
  const matcher = createIgnoreMatcher([longName]);
  assert.equal(Buffer.byteLength(longName, 'utf8') > MAX_IGNORE_LINE_BYTES, true);
  assert.equal(matcher.isIgnored(longName, false), false);
});

test('CRLF line endings are parsed', () => {
  const matcher = createIgnoreMatcher(['dist/\r', 'keep.ts\r']);
  assert.equal(matcher.isIgnored('dist/x.ts', false), true);
  assert.equal(matcher.isIgnored('keep.ts', false), true);
});

test('empty rules file ignores nothing', () => {
  const matcher = createIgnoreMatcher([]);
  assert.equal(matcher.isIgnored('anything.ts', false), false);
  assert.equal(matcher.isIgnored('dir', true), false);
});

test('directory semantics: out/ matches any depth, anchored /out/ only root', () => {
  const anyDepth = createIgnoreMatcher(['out/']);
  assert.equal(anyDepth.isIgnored('out', true), true);
  assert.equal(anyDepth.isIgnored('out/a.ts', false), true);
  assert.equal(anyDepth.isIgnored('src/out/a.ts', false), true);
  assert.equal(anyDepth.isIgnored('outer/a.ts', false), false);

  const rooted = createIgnoreMatcher(['/out/']);
  assert.equal(rooted.isIgnored('out', true), true);
  assert.equal(rooted.isIgnored('out/a.ts', false), true);
  assert.equal(rooted.isIgnored('src/out/a.ts', false), false);
});

test('question-mark glob matches a single non-slash char; star does not cross slashes', () => {
  const matcher = createIgnoreMatcher(['file?.ts', 'a*.ts']);
  assert.equal(matcher.isIgnored('file1.ts', false), true);
  assert.equal(matcher.isIgnored('file.ts', false), false);
  assert.equal(matcher.isIgnored('a/b/c.ts', false), false); // '*' matches per segment; pattern has no slash but needs 2 segments
  assert.equal(matcher.isIgnored('axyz.ts', false), true);
});
