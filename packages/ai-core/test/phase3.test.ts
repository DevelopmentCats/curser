import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppendOnlyAuditLog, InMemoryAuditSink } from '../src/audit.ts';
import { containsSecret, redactSecrets } from '../src/redact.ts';
import { RepoMap } from '../src/services/repo-map.ts';
import { McpApprovals } from '../src/services/mcp-approvals.ts';
import { loadCurserignore } from '../src/services/ignore.ts';

const SECRET = 'sk-test1234567890abcdefghijkl';

async function makeTmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'curser-phase3-'));
}

async function rmDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

function makeAudit(): { audit: AppendOnlyAuditLog; sink: InMemoryAuditSink } {
  const sink = new InMemoryAuditSink();
  return { audit: new AppendOnlyAuditLog(sink), sink };
}

test('repo-map scans code files, skips node_modules/.git, and extracts symbols', async () => {
  const dir = await makeTmpDir();
  try {
    await fs.writeFile(path.join(dir, 'a.ts'), [
      'export function alpha(): number { return 1; }',
      'export class Beta { }',
      'const hidden = 42;',
      'export const GAMMA = 3;',
    ].join('\n'));
    await fs.writeFile(path.join(dir, 'b.py'), [
      'def helper():',
      '    return 1',
      'class Thing:',
      '    pass',
    ].join('\n'));
    await fs.mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(dir, 'node_modules', 'pkg', 'ignored.ts'), 'export function nope(): void {}\n');
    await fs.mkdir(path.join(dir, '.git'), { recursive: true });
    await fs.writeFile(path.join(dir, '.git', 'config.ts'), 'export function gitInternal(): void {}\n');

    const map = new RepoMap([dir]);
    const entries = await map.scan();
    const byPath = new Map(entries.map(entry => [entry.relPath, entry]));

    assert.ok(byPath.has('a.ts'), 'expected a.ts to be scanned');
    assert.ok(byPath.has('b.py'), 'expected b.py to be scanned');
    assert.ok(![...byPath.keys()].some(key => key.includes('node_modules')), 'node_modules must be skipped');
    assert.ok(![...byPath.keys()].some(key => key.includes('.git')), '.git must be skipped');

    const aTs = byPath.get('a.ts');
    assert.ok(aTs, 'missing a.ts entry');
    assert.ok(aTs.symbols.includes('alpha'), 'expected exported function symbol alpha');
    assert.ok(aTs.symbols.includes('Beta'), 'expected exported class symbol Beta');
    assert.ok(!aTs.symbols.includes('hidden'), 'non-exported const must not be extracted');
    assert.equal(aTs.score, aTs.symbols.length);

    const bPy = byPath.get('b.py');
    assert.ok(bPy, 'missing b.py entry');
    assert.ok(bPy.symbols.includes('helper'), 'expected def symbol helper');
    assert.ok(bPy.symbols.includes('Thing'), 'expected class symbol Thing');

    for (const key of byPath.keys()) {
      assert.ok(!key.startsWith('/'), 'relPath must be relative');
      assert.ok(!key.includes('\\'), 'relPath must use POSIX separators');
    }
  } finally {
    await rmDir(dir);
  }
});

test('repo-map renders a redacted map truncated to maxChars with a marker', async () => {
  const dir = await makeTmpDir();
  try {
    await fs.writeFile(path.join(dir, 'a.ts'), 'export function one(): void {}\nexport function two(): void {}\n');
    await fs.writeFile(path.join(dir, 'secret-file.py'), `class Config:\n    pass\n# token ${SECRET}\n`);
    const map = new RepoMap([dir]);
    const entries = await map.scan();
    const full = map.render(4096);
    assert.ok(full.length > 0, 'full render must not be empty');

    const small = map.render(24, entries);
    assert.ok(small.length <= 24, 'rendered output must fit maxChars');
    if (small.length < full.length) {
      assert.ok(small.includes('[repo-map truncated]') || small.length === 24, 'truncation must be explicit');
    }
    assert.ok(!containsSecret(full), 'rendered output must not leak secrets');
    assert.equal(map.render(0, entries), '');
  } finally {
    await rmDir(dir);
  }
});

test('mcp approvals: read allowed in workspace, denied outside, write requires grant', async () => {
  const dir = await makeTmpDir();
  const other = await makeTmpDir();
  const { audit, sink } = makeAudit();
  try {
    const approvals = new McpApprovals(audit, [dir]);
    approvals.register([
      { id: 'docs', label: 'Read docs', servers: ['docs-server'], kind: 'read' },
      { id: 'writer', label: 'Write files', servers: ['write-server'], kind: 'write' },
    ]);

    assert.equal(approvals.isAllowed('docs', 'read', path.join(dir, 'a.ts')), true);
    assert.equal(approvals.isAllowed('docs', 'read', path.join(other, 'a.ts')), false);
    assert.equal(approvals.isAllowed('docs', 'read', path.join(dir, '..', 'escape.txt')), false);
    assert.equal(approvals.isAllowed('writer', 'write', path.join(dir, 'a.ts')), false);
    assert.equal(approvals.isAllowed('writer', 'execute', path.join(dir, 'a.ts')), false);

    assert.equal(approvals.grant('writer', 'approver-1', 60), true);
    assert.equal(approvals.isAllowed('writer', 'write', path.join(dir, 'a.ts')), true);
    assert.equal(approvals.isAllowed('writer', 'execute', path.join(dir, 'a.ts')), true);

    for (const event of sink.events) {
      assert.ok(!containsSecret(event.summary), 'audit summaries must be redacted');
    }
  } finally {
    await rmDir(dir);
    await rmDir(other);
  }
});

test('mcp approvals: zero TTL grant expires immediately; revoke removes it', async () => {
  const dir = await makeTmpDir();
  const { audit, sink } = makeAudit();
  try {
    const approvals = new McpApprovals(audit, [dir]);
    approvals.register([
      { id: 'runner', label: 'Run commands', servers: ['run-server'], kind: 'execute' },
    ]);

    assert.equal(approvals.grant('runner', 'approver-2', 0), true);
    assert.equal(approvals.isAllowed('runner', 'execute'), false, 'ttl=0 grants expire immediately');

    assert.equal(approvals.grant('runner', 'approver-3', 120), true);
    assert.equal(approvals.isAllowed('runner', 'execute'), true);
    assert.equal(approvals.revoke('runner'), true);
    assert.equal(approvals.isAllowed('runner', 'execute'), false);
    assert.equal(approvals.revoke('runner'), false, 'double revoke reports false');

    assert.ok(sink.events.some(event => event.summary.includes('mcp grant accepted')), 'grants must be audited');
    assert.ok(sink.events.some(event => event.summary.includes('mcp revoke')), 'revokes must be audited');
    for (const event of sink.events) {
      assert.ok(!containsSecret(event.summary), 'audit summaries must be redacted');
    }
  } finally {
    await rmDir(dir);
  }
});

test('mcp approvals: register validates duplicates and empty inputs', async () => {
  const dir = await makeTmpDir();
  const { audit } = makeAudit();
  try {
    const approvals = new McpApprovals(audit, [dir]);
    approvals.register([{ id: 'x', label: 'X', servers: ['s1'], kind: 'read' }]);
    assert.throws(() => approvals.register([{ id: 'x', label: 'X2', servers: ['s2'], kind: 'read' }]), /duplicate/i);
    assert.throws(() => approvals.register([{ id: '', label: 'Y', servers: ['s'], kind: 'read' }]), /empty/i);
    assert.throws(() => approvals.register([{ id: 'y', label: 'Y', servers: [], kind: 'read' }]), /at least one/i);
    assert.throws(
      () => approvals.register([{ id: 'z', label: 'Z', servers: ['a'], kind: 'read' }, { id: 'z', label: 'Z2', servers: ['b'], kind: 'read' }]),
      /duplicate/i,
    );
  } finally {
    await rmDir(dir);
  }
});

test('mcp approvals: list returns redacted summaries with no secrets', async () => {
  const dir = await makeTmpDir();
  const { audit, sink } = makeAudit();
  try {
    const approvals = new McpApprovals(audit, [dir]);
    approvals.register([
      { id: 'svc-1', label: `Deploy using ${SECRET}`, servers: ['deploy-server'], kind: 'write', description: SECRET },
    ]);
    assert.equal(approvals.grant('svc-1', 'approver-4', 60), true);
    const listed = approvals.list();
    assert.equal(listed.length, 1);
    const summary = listed[0]!;
    assert.equal(summary.id, 'svc-1');
    assert.equal(summary.granted, true);
    assert.ok(summary.expiresAt !== undefined, 'granted summaries include expiry');
    assert.equal(summary.serverCount, 1);
    assert.ok(!containsSecret(summary.label), 'listed labels must be redacted');
    assert.ok(!containsSecret(JSON.stringify(listed)), 'listed summaries must not carry secrets');
    for (const event of sink.events) {
      assert.ok(!containsSecret(event.summary), 'audit summaries must be redacted');
    }
    // Summary redaction is the same helper used by the sink; assert directly.
    assert.equal(redactSecrets(SECRET), '[REDACTED:openai-key]');
  } finally {
    await rmDir(dir);
  }
});

test('repo-map honors .curserignore: ignored-dir/ excludes files beneath it', async () => {
  const dir = await makeTmpDir();
  try {
    await fs.writeFile(path.join(dir, 'kept.ts'), 'export function kept(): void {}\n');
    await fs.mkdir(path.join(dir, 'secret-dir'), { recursive: true });
    await fs.writeFile(path.join(dir, 'secret-dir', 'hidden.ts'), 'export function hidden(): void {}\n');
    await fs.writeFile(path.join(dir, '.curserignore'), 'secret-dir/\n');

    const map = new RepoMap([dir], loadCurserignore(dir));
    const entries = await map.scan();
    const paths = entries.map(entry => entry.relPath);
    assert.ok(paths.includes('kept.ts'), 'kept file must be scanned');
    assert.ok(!paths.some(p => p.includes('secret-dir')), 'ignored directory must be pruned');
  } finally {
    await rmDir(dir);
  }
});

test('repo-map honors .curserignore: glob pattern excludes matching files', async () => {
  const dir = await makeTmpDir();
  try {
    await fs.writeFile(path.join(dir, 'component.snap.ts'), 'export function snap(): void {}\n');
    await fs.writeFile(path.join(dir, 'component.ts'), 'export function component(): void {}\n');
    await fs.writeFile(path.join(dir, '.curserignore'), '*.snap.ts\n');

    const map = new RepoMap([dir], loadCurserignore(dir));
    const entries = await map.scan();
    const paths = entries.map(entry => entry.relPath);
    assert.ok(paths.includes('component.ts'), 'non-matching file must be scanned');
    assert.ok(!paths.includes('component.snap.ts'), 'glob-ignored file must be excluded');
  } finally {
    await rmDir(dir);
  }
});
