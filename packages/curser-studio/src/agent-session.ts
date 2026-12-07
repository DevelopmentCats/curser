/**
 * Agent session factory for Curser Studio.
 *
 * Wires the AI harness (IDE, permission engine, provider) into a
 * single-run AgentRuntime session and persists the audit trail to an
 * append-only JSONL file on disk.
 */

import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

import type { IDE, AuditEvent } from '../../ai-core/src/ide.ts';
import type { PermissionEngine, PermissionRequest } from '../../ai-core/src/permission.ts';
import type { ProviderAdapter } from '../../ai-core/src/gateway.ts';
import {
  AppendOnlyAuditLog,
  type AuditSink,
} from '../../ai-core/src/audit.ts';
import {
  AgentRuntime,
  type AgentRunStatus,
} from '../../ai-core/src/runtime/agent-runtime.ts';
import { defaultToolDefs } from '../../ai-core/src/runtime/tools.ts';

export interface AgentSessionDeps {
  readonly ide: IDE;
  readonly permissions: PermissionEngine;
  readonly provider: ProviderAdapter;
  readonly model: string;
  readonly maxOutputTokens: number;
  readonly temperature?: number;
  readonly maxSteps: number;
  readonly stepTokenLimit: number;
  readonly stepTimeLimitMs: number;
  readonly auditPath: string;
  readonly approver: (req: PermissionRequest) => boolean;
}

export interface AgentSessionResult {
  readonly finalText: string;
  readonly status: AgentRunStatus;
  readonly steps: number;
  readonly toolCalls: number;
  readonly auditPath: string;
}

/**
 * Append-only sink that writes one JSON line per audit event.
 * The underlying file descriptor is opened lazily on the first write so
 * constructing the sink never creates the file; `close()` is synchronous
 * and any `write` after `close()` throws.
 */
export class FileAuditSink implements AuditSink {
  private readonly auditPath: string;
  private fd: number | null = null;
  private closed = false;

  constructor(auditPath: string) {
    if (typeof auditPath !== 'string' || auditPath.trim().length === 0) {
      throw new TypeError('auditPath must be a non-empty string');
    }
    this.auditPath = auditPath;
  }

  write(event: AuditEvent): void {
    if (this.closed) {
      throw new Error('FileAuditSink is closed');
    }
    const fd = this.ensureOpen();
    const line = JSON.stringify({
      kind: event.kind,
      timestamp: event.timestamp,
      summary: event.summary,
      ...(event.data !== undefined ? { data: event.data } : {}),
    });
    writeSync(fd, `${line}\n`);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.fd !== null) {
      closeSync(this.fd);
      this.fd = null;
    }
  }

  private ensureOpen(): number {
    if (this.fd === null) {
      mkdirSync(dirname(this.auditPath), { recursive: true });
      this.fd = openSync(this.auditPath, 'a');
    }
    return this.fd;
  }
}

export function createAgentSession(
  deps: AgentSessionDeps,
): { run(task: string): Promise<AgentSessionResult> } {
  if (deps === null || typeof deps !== 'object') {
    throw new TypeError('deps is required');
  }

  return {
    async run(task: string): Promise<AgentSessionResult> {
      const sink = new FileAuditSink(deps.auditPath);
      try {
        const audit = new AppendOnlyAuditLog(sink);
        const runtime = new AgentRuntime({
          ide: deps.ide,
          permissions: deps.permissions,
          provider: deps.provider,
          model: deps.model,
          maxOutputTokens: deps.maxOutputTokens,
          ...(deps.temperature !== undefined ? { temperature: deps.temperature } : {}),
          maxSteps: deps.maxSteps,
          stepTokenLimit: deps.stepTokenLimit,
          stepTimeLimitMs: deps.stepTimeLimitMs,
          toolDefs: defaultToolDefs(),
          audit,
          approver: deps.approver,
        });
        const result = await runtime.run(task);
        return {
          finalText: result.finalText,
          status: result.status,
          steps: result.steps.length,
          toolCalls: result.toolCalls.length,
          auditPath: deps.auditPath,
        };
      } finally {
        sink.close();
      }
    },
  };
}
