import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets, containsSecret } from '../src/redact.ts';
import { AppendOnlyAuditLog, InMemoryAuditSink } from '../src/audit.ts';
import { PermissionEngine, defaultPermissionPolicy } from '../src/permission.ts';

test('redactSecrets masks common key shapes', () => {
  const input = 'key is sk-abcdefghijklmnop1234567890 and ghp_abcdefghijklmnopqrstuvwxyz123456';
  const out = redactSecrets(input);
  assert.equal(out.includes('sk-abcdef'), false);
  assert.equal(out.includes('ghp_abc'), false);
  assert.ok(out.includes('[REDACTED:openai-key]'));
  assert.ok(out.includes('[REDACTED:github-token]'));
});

test('redactSecrets masks private key blocks', () => {
  const input = '-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----';
  assert.equal(redactSecrets(input), '[REDACTED:private-key]');
});

test('containsSecret detects unredacted input', () => {
  assert.equal(containsSecret('token ghp_abcdefghijklmnopqrstuvwxyz123456'), true);
  assert.equal(containsSecret('nothing secret here'), false);
});

test('audit log redacts secrets in summaries', () => {
  const sink = new InMemoryAuditSink();
  const log = new AppendOnlyAuditLog(sink);
  log.record({ kind: 'model.request', summary: 'sending sk-abcdefghijklmnop1234567890 to provider' });
  assert.equal(sink.events.length, 1);
  assert.ok(!sink.events[0]!.summary.includes('sk-abcdef'));
});

test('default permission policy allows workspace reads, asks for writes/exec', () => {
  const engine = new PermissionEngine(defaultPermissionPolicy());
  assert.equal(engine.decide({ tool: 'read', scope: 'workspace', summary: 'read file' }).status, 'allow');
  assert.equal(engine.decide({ tool: 'write', scope: 'workspace', summary: 'write file' }).status, 'ask');
  assert.equal(engine.decide({ tool: 'execute', scope: 'workspace', summary: 'run cmd' }).status, 'ask');
  assert.equal(engine.decide({ tool: 'read', scope: 'outside-workspace', summary: 'read /etc/passwd' }).status, 'ask');
});
