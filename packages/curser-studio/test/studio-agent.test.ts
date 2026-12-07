import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

import { createAgentSession, FileAuditSink } from '../src/agent-session.ts';
import { AppendOnlyAuditLog } from '../../ai-core/src/audit.ts';
import { PermissionEngine, type PermissionRequest } from '../../ai-core/src/permission.ts';
import type {
  AuditEvent,
  IDE,
  TextDocumentRef,
  WorkspacePath,
} from '../../ai-core/src/ide.ts';
import type {
  ChatChunk,
  ChatRequest,
  ChatResponse,
  ProviderAdapter,
  ProviderCapabilities,
} from '../../ai-core/src/gateway.ts';

const SECRET_FIXTURE = 'sk-ABCDEFGHIJKLMNOP1234';

function toWorkspacePath(root: string, absolute: string): WorkspacePath {
  return {
    absolute,
    relative: relative(root, absolute).split(sep).join('/'),
  };
}

class TmpIde implements IDE {
  private readonly root: string;
  private readonly events: AuditEvent[] = [];

  constructor(root: string) {
    this.root = root;
  }

  async workspaceRoots(): Promise<WorkspacePath[]> {
    return [{ absolute: this.root, relative: '' }];
  }

  async readFile(path: WorkspacePath): Promise<string | null> {
    try {
      return readFileSync(path.absolute, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  async writeFile(path: WorkspacePath, contents: string): Promise<void> {
    writeFileSync(path.absolute, contents, 'utf8');
  }

  async searchText(
    query: string,
    options?: { maxResults?: number },
  ): Promise<WorkspacePath[]> {
    const maxResults = options?.maxResults ?? 10;
    const matches: WorkspacePath[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (matches.length >= maxResults) {
          return;
        }
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === '.git') {
            continue;
          }
          walk(full);
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }
        let text: string;
        try {
          text = readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        if (text.includes(query)) {
          matches.push(toWorkspacePath(this.root, full));
        }
      }
    };
    walk(this.root);
    return matches;
  }

  async activeDocument(): Promise<TextDocumentRef | null> {
    return null;
  }

  audit(event: AuditEvent): void {
    this.events.push(event);
  }

  auditCount(): number {
    return this.events.length;
  }
}

/** Scripted provider: returns queued responses in order. */
class ScriptedProvider implements ProviderAdapter {
  readonly id = 'scripted-test-provider';
  private readonly responses: ChatResponse[];
  private cursor = 0;

  constructor(responses: readonly ChatResponse[]) {
    this.responses = [...responses];
  }

  capabilities(): ProviderCapabilities {
    return { supportsStreaming: false, supportsTools: true, contextWindowTokens: 8_192 };
  }

  async complete(_request: ChatRequest): Promise<ChatResponse> {
    const response = this.responses[this.cursor];
    if (response === undefined) {
      throw new Error('ScriptedProvider ran out of queued responses');
    }
    this.cursor += 1;
    return response;
  }

  async *stream(_request: ChatRequest): AsyncGenerator<ChatChunk, void, void> {
    return;
  }
}

const SEARCH_CALL =
  'Looking for matches.\n```tool_call\n{"name":"searchText","arguments":{"query":"alpha"}}\n```';
const FINAL_TEXT = 'Search complete: found the alpha files.';

function makeDeps(
  root: string,
  auditPath: string,
  approver: (req: PermissionRequest) => boolean,
) {
  const ide = new TmpIde(root);
  const provider = new ScriptedProvider([
    { text: SEARCH_CALL, finishReason: 'stop' },
    { text: FINAL_TEXT, finishReason: 'stop' },
  ]);
  return {
    ide,
    deps: {
      ide,
      permissions: new PermissionEngine(),
      provider,
      model: 'test-model',
      maxOutputTokens: 512,
      maxSteps: 5,
      stepTokenLimit: 10_000,
      stepTimeLimitMs: 10_000,
      auditPath,
      approver,
    },
  };
}

test('agent session runs tool loop and writes redacted JSONL audit trail', async () => {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-agent-'));
  try {
    writeFileSync(join(root, 'notes.txt'), 'alpha beta\n', 'utf8');
    const auditPath = join(root, 'audit', 'session.jsonl');
    const { deps } = makeDeps(root, auditPath, () => true);

    const session = createAgentSession(deps);
    // File must not exist before the session runs.
    assert.equal(existsSync(auditPath), false);

    const result = await session.run(`find the alpha files, token ${SECRET_FIXTURE}`);

    assert.equal(result.status, 'completed');
    assert.equal(result.finalText, FINAL_TEXT);
    assert.equal(result.toolCalls, 1);
    assert.ok(result.steps >= 2);
    assert.equal(result.auditPath, auditPath);

    assert.equal(existsSync(auditPath), true);
    const raw = readFileSync(auditPath, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    assert.ok(lines.length > 0, 'audit file must contain at least one line');
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      assert.equal(typeof parsed.kind, 'string');
      assert.equal(typeof parsed.timestamp, 'string');
      assert.equal(typeof parsed.summary, 'string');
      // Line-level structure: envelope keys, plus `data` when the runtime recorded it.
      const keys = Object.keys(parsed).sort();
      assert.ok(keys.join(',') === 'kind,summary,timestamp' || keys.join(',') === 'data,kind,summary,timestamp');
      if ('data' in parsed) {
        assert.equal(typeof parsed.data, 'object');
      }
    }
    // No secret fixture words may appear anywhere in the audit file.
    assert.equal(raw.includes(SECRET_FIXTURE), false);
    assert.equal(raw.includes('sk-'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('approver deny scenario: write call is denied and recorded in the audit trail', async () => {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-agent-'));
  try {
    writeFileSync(join(root, 'draft.txt'), 'alpha draft\n', 'utf8');
    const auditPath = join(root, 'audit.jsonl');
    const provider = new ScriptedProvider([
      {
        text: '```tool_call\n{"name":"writeFile","arguments":{"path":"out.txt","contents":"alpha written"}}\n```',
        finishReason: 'stop',
      },
      { text: 'Write was denied; stopping there.', finishReason: 'stop' },
    ]);
    const ide = new TmpIde(root);
    const deps = {
      ide,
      permissions: new PermissionEngine(),
      provider,
      model: 'test-model',
      maxOutputTokens: 512,
      maxSteps: 5,
      stepTokenLimit: 10_000,
      stepTimeLimitMs: 10_000,
      auditPath,
      approver: () => false,
    };

    const session = createAgentSession(deps);
    const result = await session.run('write out.txt please');

    assert.equal(result.status, 'completed');
    assert.equal(result.finalText, 'Write was denied; stopping there.');
    assert.equal(result.toolCalls, 1);
    // Write never happened because the approver denied it.
    assert.equal(existsSync(join(root, 'out.txt')), false);
    const raw = readFileSync(auditPath, 'utf8');
    assert.ok(raw.includes('denied'), 'audit should record the denial');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('FileAuditSink writes redacted lines and close() prevents further writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-sink-'));
  try {
    const auditPath = join(root, 'nested', 'dir', 'events.jsonl');
    const sink = new FileAuditSink(auditPath);

    // File is not created until the first write.
    assert.equal(existsSync(auditPath), false);

    const log = new AppendOnlyAuditLog(sink);
    log.record({ kind: 'model.request', summary: `request with key ${SECRET_FIXTURE}`, data: { model: 'x', maxSteps: 4 } });
    sink.close();

    assert.equal(existsSync(auditPath), true);
    const raw = readFileSync(auditPath, 'utf8');
    assert.equal(raw.includes(SECRET_FIXTURE), false);
    assert.equal(raw.includes('[REDACTED:openai-key]'), true);
    assert.equal(raw.includes('"data":{"model":"x","maxSteps":4}'), true);

    assert.throws(() => sink.write({
      kind: 'error',
      timestamp: new Date().toISOString(),
      summary: 'after close',
    }), /closed/);

    // close() is idempotent.
    sink.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('FileAuditSink mkdirSync creates missing parent directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'curser-studio-sink-'));
  try {
    const auditPath = join(root, 'a', 'b', 'c', 'deep.jsonl');
    const sink = new FileAuditSink(auditPath);
    sink.write({
      kind: 'error',
      timestamp: new Date().toISOString(),
      summary: 'deep write',
    });
    sink.close();
    assert.equal(statSync(auditPath).isFile(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
