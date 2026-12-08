import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_RULES_BYTES,
  RULES_RELATIVE_PATH,
  loadRules,
  renderRulesBlock,
} from '../src/rules.ts';

const SECRET = 'sk-ABCDEFGHIJKLMNOP1234567890';

function withTempWorkspaceAsync(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-rules-'));
  return fn(root).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

test('loadRules: returns null when .curser/rules.md is absent', async () => {
  await withTempWorkspaceAsync(async root => {
    assert.equal(await loadRules(root), null);
  });
});

test('loadRules: reads text and redacts secret-looking content', async () => {
  await withTempWorkspaceAsync(async root => {
    mkdirSync(join(root, '.curser'), { recursive: true });
    writeFileSync(
      join(root, '.curser', 'rules.md'),
      `Always prefer small diffs. Token: ${SECRET}\n`,
      'utf8',
    );
    const bundle = await loadRules(root);
    assert.ok(bundle);
    assert.equal(bundle.path, RULES_RELATIVE_PATH);
    assert.equal(bundle.path, '.curser/rules.md');
    assert.equal(bundle.truncated, false);
    assert.equal(bundle.text.includes(SECRET), false);
    assert.ok(bundle.text.includes('[REDACTED:openai-key]'));
    assert.equal(bundle.bytes, Buffer.byteLength(bundle.text, 'utf8'));
  });
});

test('loadRules: caps oversized files, truncated=true with marker', async () => {
  await withTempWorkspaceAsync(async root => {
    mkdirSync(join(root, '.curser'), { recursive: true });
    writeFileSync(join(root, '.curser', 'rules.md'), 'x'.repeat(MAX_RULES_BYTES + 100), 'utf8');
    const bundle = await loadRules(root);
    assert.ok(bundle);
    assert.equal(bundle.truncated, true);
    assert.ok(bundle.text.endsWith('… [truncated]'));
    assert.equal(bundle.bytes, Buffer.byteLength(bundle.text, 'utf8'));
  });
});

test('loadRules: returns null when .curser/rules.md is a directory', async () => {
  await withTempWorkspaceAsync(async root => {
    mkdirSync(join(root, '.curser', 'rules.md'), { recursive: true });
    assert.equal(await loadRules(root), null);
  });
});

test('renderRulesBlock: null renders empty string; bundle renders block', async () => {
  assert.equal(renderRulesBlock(null), '');
  await withTempWorkspaceAsync(async root => {
    mkdirSync(join(root, '.curser'), { recursive: true });
    writeFileSync(join(root, '.curser', 'rules.md'), 'Be terse.\n', 'utf8');
    const bundle = await loadRules(root);
    assert.ok(bundle);
    const rendered = renderRulesBlock(bundle);
    assert.ok(rendered.startsWith('--- rules: .curser/rules.md ---'));
    assert.ok(rendered.includes('--- end rules ---'));
    assert.equal(
      rendered,
      `--- rules: .curser/rules.md ---\n${bundle.text}\n--- end rules ---`,
    );
  });
});
