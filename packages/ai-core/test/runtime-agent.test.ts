import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  IDE,
  AuditEvent,
  WorkspacePath,
  TextDocumentRef,
} from '../src/ide.ts';
import type {
  ChatRequest,
  ChatResponse,
  ChatChunk,
  ProviderAdapter,
  ProviderCapabilities,
} from '../src/gateway.ts';
import { PermissionEngine } from '../src/permission.ts';
import { AppendOnlyAuditLog, InMemoryAuditSink } from '../src/audit.ts';
import {
  AgentRuntime,
  type AgentRuntimeConfig,
} from '../src/runtime/agent-runtime.ts';
import { defaultToolDefs } from '../src/runtime/tools.ts';

let tmpDir: string;
let workspaceDir: string;

before(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'curser-agent-runtime-'));
  workspaceDir = path.join(tmpDir, 'workspace');
  await fs.mkdir(path.join(workspaceDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(workspaceDir, '.git'), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, 'src', 'hello.ts'), 'export const hello = "world";\n');
  await fs.writeFile(path.join(workspaceDir, 'src', 'notes.txt'), 'agent harness notes\nsecret word: pineapple\n');
  await fs.writeFile(path.join(workspaceDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
});

after(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

class FileSystemIDE implements IDE {
  private readonly roots: WorkspacePath[];
  private readonly files: Map<string, string> = new Map();
  private active: TextDocumentRef | null = null;

  constructor(rootAbsolute: string) {
    this.roots = [
      { absolute: rootAbsolute, relative: '' },
    ];
  }

  workspaceRoots(): Promise<WorkspacePath[]> {
    return Promise.resolve([...this.roots]);
  }

  readFile(p: WorkspacePath): Promise<string | null> {
    return fs.readFile(p.absolute, 'utf8').catch(() => null);
  }

  async writeFile(p: WorkspacePath, contents: string): Promise<void> {
    await fs.mkdir(path.dirname(p.absolute), { recursive: true });
    await fs.writeFile(p.absolute, contents, 'utf8');
    this.files.set(p.absolute, contents);
  }

  async searchText(query: string, options?: { maxResults?: number }): Promise<WorkspacePath[]> {
    const max = options?.maxResults ?? 10;
    const results: WorkspacePath[] = [];
    const walk = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (results.length >= max) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === '.git') continue;
          await walk(full);
        } else if (entry.isFile()) {
          try {
            const text = await fs.readFile(full, 'utf8');
            if (text.includes(query)) {
              results.push({
                absolute: full,
                relative: path.relative(workspaceDir, full).split(path.sep).join('/'),
              });
            }
          } catch {
            // skip unreadable files
          }
        }
      }
    };
    await walk(this.roots[0]!.absolute);
    return results;
  }

  activeDocument(): Promise<TextDocumentRef | null> {
    return Promise.resolve(this.active);
  }

  audit(_event: AuditEvent): void {
    // No-op; runtime audit log is asserted separately.
  }
}

class ScriptedProvider implements ProviderAdapter {
  readonly id = 'scripted-provider';
  private readonly script: string[];
  private cursor = 0;
  readonly requests: ChatRequest[] = [];

  constructor(script: string[]) {
    this.script = script;
  }

  capabilities(): ProviderCapabilities {
    return { supportsStreaming: false, supportsTools: true, contextWindowTokens: 32_000 };
  }

  complete(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(request);
    if (request.signal?.aborted === true) {
      return Promise.resolve({ text: '', finishReason: 'cancelled' });
    }
    const next = this.script[this.cursor];
    this.cursor += 1;
    if (next === undefined) {
      return Promise.resolve({ text: 'END OF SCRIPT', finishReason: 'stop' });
    }
    return Promise.resolve({ text: next, finishReason: 'stop' });
  }

  async *stream(): AsyncGenerator<ChatChunk, void, void> {
    yield { delta: '', done: true };
  }
}

function toolCall(name: string, args: Record<string, unknown>): string {
  return '```tool_call\n' + JSON.stringify({ name, arguments: args }) + '\n```';
}

function makeRuntime(
  ide: IDE,
  provider: ProviderAdapter,
  overrides: Partial<AgentRuntimeConfig> = {},
): { runtime: AgentRuntime; sink: InMemoryAuditSink } {
  const sink = new InMemoryAuditSink();
  const config: AgentRuntimeConfig = {
    ide,
    permissions: new PermissionEngine(),
    audit: new AppendOnlyAuditLog(sink),
    provider,
    model: 'test-model',
    maxOutputTokens: 256,
    temperature: 0,
    maxSteps: 8,
    stepTokenLimit: 50_000,
    stepTimeLimitMs: 10_000,
    toolDefs: defaultToolDefs(),
    ...overrides,
  };
  return { runtime: new AgentRuntime(config), sink };
}

test('multi-step loop: search, read, then final answer', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const provider = new ScriptedProvider([
    'Searching for the phrase.\n' + toolCall('searchText', { query: 'pineapple' }),
    'Reading the match.\n' + toolCall('readFile', { path: 'src/notes.txt' }),
    'The notes file mentions pineapple. Done.',
  ]);
  const { runtime, sink } = makeRuntime(ide, provider);
  const result = await runtime.run('Find the pineapple note');

  assert.equal(result.status, 'completed');
  assert.ok(result.finalText.includes('pineapple'));
  assert.equal(result.toolCalls.length, 2);
  assert.deepEqual(
    result.toolCalls.map((c) => c.name),
    ['searchText', 'readFile'],
  );
  assert.ok(result.toolCalls.every((c) => c.ok && c.approved));
  const kinds = sink.events.map((e) => e.kind);
  assert.ok(kinds.includes('tool.call') || kinds.includes('tool.result'));
  assert.ok(kinds.includes('permission.decision'));
});

test('write flow denied by approver feeds denial back to the model', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const provider = new ScriptedProvider([
    'Writing the file.\n' + toolCall('writeFile', { path: 'out/denied.txt', contents: 'should not persist' }),
    'Understood, the write was denied. I will not write the file.',
  ]);
  const { runtime } = makeRuntime(ide, provider, {
    approver: () => false,
  });
  const result = await runtime.run('write a file');

  assert.equal(result.status, 'completed');
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0]!.approved, false);
  assert.equal(result.toolCalls[0]!.ok, false);
  await assert.rejects(fs.readFile(path.join(workspaceDir, 'out', 'denied.txt'), 'utf8'));
});

test('write flow approved by approver writes the file', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const provider = new ScriptedProvider([
    'Writing the file.\n' + toolCall('writeFile', { path: 'out/approved.txt', contents: 'approved contents\n' }),
    'File written successfully.',
  ]);
  const { runtime } = makeRuntime(ide, provider, {
    approver: () => true,
  });
  const result = await runtime.run('write a file');

  assert.equal(result.status, 'completed');
  assert.equal(result.toolCalls[0]!.approved, true);
  assert.equal(result.toolCalls[0]!.ok, true);
  const written = await fs.readFile(path.join(workspaceDir, 'out', 'approved.txt'), 'utf8');
  assert.equal(written, 'approved contents\n');
});

test('write without approver is denied by default for ask decisions', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const provider = new ScriptedProvider([
    toolCall('writeFile', { path: 'out/no-approver.txt', contents: 'nope' }),
    'The write could not be approved, so nothing was written.',
  ]);
  const { runtime } = makeRuntime(ide, provider);
  const result = await runtime.run('write a file');

  assert.equal(result.status, 'completed');
  assert.equal(result.toolCalls[0]!.approved, false);
  await assert.rejects(fs.readFile(path.join(workspaceDir, 'out', 'no-approver.txt'), 'utf8'));
});

test('path traversal outside the workspace root is denied', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const provider = new ScriptedProvider([
    toolCall('readFile', { path: '../../etc/passwd' }),
    'That path is outside the workspace, so I could not read it.',
  ]);
  const { runtime } = makeRuntime(ide, provider);
  const result = await runtime.run('read a secret');

  assert.equal(result.status, 'completed');
  assert.equal(result.toolCalls[0]!.ok, false);
  assert.ok(result.toolCalls[0]!.summary.includes('outside') || result.toolCalls[0]!.summary.includes('error'));
});

test('absolute path outside the workspace root is denied', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const absolute = path.join(os.tmpdir(), 'curser-outside-secret.txt');
  await fs.writeFile(absolute, 'top secret\n');
  const provider = new ScriptedProvider([
    toolCall('readFile', { path: absolute }),
    'Cannot read that file from inside the workspace.',
  ]);
  const { runtime } = makeRuntime(ide, provider);
  const result = await runtime.run('read a secret');

  assert.equal(result.status, 'completed');
  assert.equal(result.toolCalls[0]!.ok, false);
});

test('writing into .git is refused by the tool handler', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const provider = new ScriptedProvider([
    toolCall('writeFile', { path: '.git/config', contents: '[core]\n' }),
    'I could not write into .git.',
  ]);
  const { runtime } = makeRuntime(ide, provider, { approver: () => true });
  const result = await runtime.run('update git config');

  assert.equal(result.status, 'completed');
  assert.equal(result.toolCalls[0]!.ok, false);
  const head = await fs.readFile(path.join(workspaceDir, '.git', 'HEAD'), 'utf8');
  assert.equal(head, 'ref: refs/heads/main\n');
});

test('maxSteps stops the loop when the model never finishes', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const provider = new ScriptedProvider(
    Array.from({ length: 10 }, (_v, i) =>
      `Step ${i}\n` + toolCall('listRoots', {})),
  );
  const { runtime } = makeRuntime(ide, provider, { maxSteps: 3 });
  const result = await runtime.run('keep listing forever');

  assert.equal(result.status, 'max_steps');
  assert.equal(result.toolCalls.length, 3);
});

test('malformed tool_call JSON yields an error step and stops safely', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const provider = new ScriptedProvider([
    'broken:\n```tool_call\n{not valid json}\n```',
  ]);
  const { runtime, sink } = makeRuntime(ide, provider);
  const result = await runtime.run('do something');

  assert.equal(result.status, 'error');
  assert.ok(result.error !== undefined);
  assert.ok(result.steps.some((s) => s.kind === 'error'));
  assert.ok(sink.events.some((e) => e.kind === 'error'));
});

test('cancellation via AbortSignal is honored before the provider call', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const provider = new ScriptedProvider(['should never be consumed']);
  const controller = new AbortController();
  controller.abort();
  const { runtime } = makeRuntime(ide, provider);
  const result = await runtime.run('do nothing', { signal: controller.signal });

  assert.equal(result.status, 'cancelled');
  assert.equal(provider.requests.length, 0);
});

test('runCommand executes inside the workspace and returns redacted output', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const provider = new ScriptedProvider([
    toolCall('runCommand', { command: 'node', args: ['--version'] }),
    'Node is available.',
  ]);
  const { runtime } = makeRuntime(ide, provider, { approver: () => true });
  const result = await runtime.run('check node version');

  assert.equal(result.status, 'completed');
  const call = result.toolCalls[0]!;
  assert.equal(call.ok, true);
  assert.ok(call.summary.includes('v'));
});

test('runCommand rejects shell-style command strings', async () => {
  const ide = new FileSystemIDE(workspaceDir);
  const provider = new ScriptedProvider([
    toolCall('runCommand', { command: 'node; rm -rf /' }),
    'That command was rejected.',
  ]);
  const { runtime } = makeRuntime(ide, provider, { approver: () => true });
  const result = await runtime.run('run something risky');

  assert.equal(result.status, 'completed');
  assert.equal(result.toolCalls[0]!.ok, false);
});
