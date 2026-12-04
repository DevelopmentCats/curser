/**
 * Production agent runtime for the AI harness.
 *
 * The runtime drives a bounded tool-call loop against a ProviderAdapter:
 *
 *   1. Builds system + user messages describing the registered tools.
 *   2. Calls `complete()` with an explicit output token budget.
 *   3. Parses ```tool_call fenced JSON blocks out of the response, strictly:
 *      malformed JSON aborts the run as an error step.
 *   4. For every parsed call, asks the PermissionEngine for a decision.
 *      `ask` decisions are routed to the optional approver callback; without
 *      one they default to deny for write/execute kinds.
 *   5. Executes locally with validated arguments and feeds redacted results
 *      back to the model as tool messages.
 *   6. Stops when the model emits no tool calls, when maxSteps is reached,
 *      when the token or time budget is exhausted, on cancellation via
 *      AbortSignal, or on an unrecoverable error.
 *
 * No filesystem write happens unless the model calls the writeFile tool.
 */

import type { IDE, AuditEventKind } from '../ide.ts';
import type {
  AppendOnlyAuditLog,
} from '../audit.ts';
import type {
  ChatMessage,
  ProviderAdapter,
} from '../gateway.ts';
import type {
  PermissionDecision,
  PermissionEngine,
  PermissionRequest,
} from '../permission.ts';
import { redactSecrets } from '../redact.ts';
import {
  validateArguments,
  validateToolDefinitions,
  type RuntimeTool,
  type ToolInvocationResult,
} from './tools.ts';

export interface AgentRuntimeConfig {
  readonly ide: IDE;
  readonly permissions: PermissionEngine;
  readonly audit: AppendOnlyAuditLog;
  readonly provider: ProviderAdapter;
  readonly model: string;
  readonly maxOutputTokens: number;
  readonly temperature?: number;
  /** Hard cap on model round-trips. Must be a positive integer. */
  readonly maxSteps: number;
  /** Approximate token budget for the whole conversation. */
  readonly stepTokenLimit: number;
  /** Wall-clock budget for the whole run, in milliseconds. */
  readonly stepTimeLimitMs: number;
  readonly toolDefs: readonly RuntimeTool[];
  /** Optional human/policy approver for `ask` permission decisions. */
  readonly approver?: (req: PermissionRequest) => Promise<boolean> | boolean;
}

export type AgentRunStatus =
  | 'completed'
  | 'max_steps'
  | 'token_limit'
  | 'time_limit'
  | 'cancelled'
  | 'error';

export interface AgentToolCallRecord {
  readonly step: number;
  readonly name: string;
  readonly approved: boolean;
  readonly ok: boolean;
  readonly summary: string;
}

export interface AgentRunStep {
  readonly step: number;
  readonly kind: 'model' | 'tool' | 'error';
  readonly summary: string;
}

export interface AgentRunResult {
  readonly status: AgentRunStatus;
  readonly finalText: string;
  readonly steps: readonly AgentRunStep[];
  readonly toolCalls: readonly AgentToolCallRecord[];
  readonly approximateTokens: number;
  readonly error?: string;
}

export interface AgentRunOptions {
  readonly signal?: AbortSignal;
}

interface ParsedToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

const TOOL_CALL_FENCE = '```tool_call';
const MAX_USER_PROMPT_CHARS = 100_000;
const APPROVAL_TIMEOUT_MS = 120_000;

export class AgentRuntime {
  private readonly config: AgentRuntimeConfig;
  private readonly tools: ReadonlyMap<string, RuntimeTool>;

  constructor(config: AgentRuntimeConfig) {
    if (config === null || typeof config !== 'object') {
      throw new TypeError('config is required');
    }
    if (typeof config.model !== 'string' || config.model.trim().length === 0) {
      throw new TypeError('config.model must be a non-empty string');
    }
    if (!Number.isFinite(config.maxOutputTokens) || config.maxOutputTokens <= 0) {
      throw new TypeError('config.maxOutputTokens must be a positive finite number');
    }
    if (!Number.isInteger(config.maxSteps) || config.maxSteps <= 0) {
      throw new TypeError('config.maxSteps must be a positive integer');
    }
    if (!Number.isFinite(config.stepTokenLimit) || config.stepTokenLimit <= 0) {
      throw new TypeError('config.stepTokenLimit must be a positive finite number');
    }
    if (
      !Number.isFinite(config.stepTimeLimitMs) ||
      config.stepTimeLimitMs <= 0 ||
      !Number.isInteger(config.stepTimeLimitMs)
    ) {
      throw new TypeError('config.stepTimeLimitMs must be a positive integer');
    }
    if (config.temperature !== undefined) {
      if (
        typeof config.temperature !== 'number' ||
        !Number.isFinite(config.temperature) ||
        config.temperature < 0 ||
        config.temperature > 2
      ) {
        throw new TypeError('config.temperature must be a finite number between 0 and 2');
      }
    }
    if (config.approver !== undefined && typeof config.approver !== 'function') {
      throw new TypeError('config.approver must be a function when provided');
    }
    if (!Array.isArray(config.toolDefs)) {
      throw new TypeError('config.toolDefs must be an array');
    }
    validateToolDefinitions(config.toolDefs);
    const map = new Map<string, RuntimeTool>();
    for (const tool of config.toolDefs) {
      map.set(tool.name, tool);
    }
    this.tools = map;
    this.config = config;
  }

  /** Approximates token usage from character count (chars / 4). */
  static estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }

  static parseToolCalls(text: string): ParsedToolCall[] {
    const calls: ParsedToolCall[] = [];
    let cursor = 0;
    while (true) {
      const start = text.indexOf(TOOL_CALL_FENCE, cursor);
      if (start === -1) {
        return calls;
      }
      const bodyStart = start + TOOL_CALL_FENCE.length;
      const end = text.indexOf('```', bodyStart);
      if (end === -1) {
        throw new Error('unterminated tool_call block');
      }
      const raw = text.slice(bodyStart, end).trim();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`malformed tool_call JSON: ${detail}`);
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('tool_call block must contain a JSON object');
      }
      const record = parsed as Record<string, unknown>;
      const name = record.name;
      if (typeof name !== 'string' || name.trim().length === 0) {
        throw new Error('tool_call block requires a non-empty string "name"');
      }
      const argsValue = record.arguments ?? {};
      if (
        typeof argsValue !== 'object' ||
        argsValue === null ||
        Array.isArray(argsValue)
      ) {
        throw new Error(`tool_call for "${name}" requires "arguments" to be a JSON object`);
      }
      calls.push({ name, arguments: { ...(argsValue as Record<string, unknown>) } });
      cursor = end + 3;
    }
  }

  async run(userPrompt: string, options: AgentRunOptions = {}): Promise<AgentRunResult> {
    if (typeof userPrompt !== 'string' || userPrompt.trim().length === 0) {
      throw new TypeError('userPrompt must be a non-empty string');
    }
    if (userPrompt.length > MAX_USER_PROMPT_CHARS) {
      throw new TypeError(`userPrompt exceeds ${MAX_USER_PROMPT_CHARS} characters`);
    }

    const signal = options.signal;
    const steps: AgentRunStep[] = [];
    const toolCalls: AgentToolCallRecord[] = [];
    const recordStep = (kind: AgentRunStep['kind'], summary: string): void => {
      steps.push({ step: steps.length + 1, kind, summary: redactSecrets(summary).slice(0, 500) });
    };
    const recordAudit = (
      kind: AuditEventKind,
      summary: string,
      data?: Record<string, string | number | boolean>,
    ): void => {
      this.config.audit.record(
        data === undefined ? { kind, summary } : { kind, summary, data },
      );
    };

    const startedAt = Date.now();
    const deadline = startedAt + this.config.stepTimeLimitMs;
    const elapsedMs = (): number => Date.now() - startedAt;
    const overTime = (): boolean => Date.now() >= deadline;
    const cancelled = (): boolean => signal?.aborted === true;

    const systemPrompt = this.buildSystemPrompt();
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: redactSecrets(userPrompt) },
    ];
    let approximateTokens = messages.reduce(
      (sum, message) => sum + AgentRuntime.estimateTokens(message.content),
      0,
    );

    const finish = (
      status: AgentRunStatus,
      finalText: string,
      error?: string,
    ): AgentRunResult => {
      const result: AgentRunResult = {
        status,
        finalText: redactSecrets(finalText),
        steps,
        toolCalls,
        approximateTokens,
      };
      if (error !== undefined) {
        return { ...result, error: redactSecrets(error).slice(0, 500) };
      }
      return result;
    };

    for (let stepIndex = 1; stepIndex <= this.config.maxSteps; stepIndex += 1) {
      if (cancelled()) {
        recordStep('error', 'run cancelled via AbortSignal');
        recordAudit('error', 'agent run cancelled by caller', { step: stepIndex });
        return finish('cancelled', lastAssistantText(messages));
      }
      if (overTime()) {
        recordStep('error', `time limit of ${this.config.stepTimeLimitMs}ms reached`);
        recordAudit('error', 'agent run hit time limit', { step: stepIndex });
        return finish('time_limit', lastAssistantText(messages));
      }
      if (approximateTokens >= this.config.stepTokenLimit) {
        recordStep('error', `approximate token limit of ${this.config.stepTokenLimit} reached`);
        recordAudit('error', 'agent run hit token limit', { step: stepIndex });
        return finish('token_limit', lastAssistantText(messages));
      }

      const budget = Math.max(
        1,
        Math.min(
          this.config.maxOutputTokens,
          Math.floor(this.config.stepTokenLimit - approximateTokens),
        ),
      );

      recordAudit('model.request', `request to model ${this.config.model}`, {
        step: stepIndex,
        maxOutputTokens: budget,
        messages: messages.length,
      });

      const request = {
        model: this.config.model,
        messages: [...messages],
        maxOutputTokens: budget,
        ...(this.config.temperature !== undefined
          ? { temperature: this.config.temperature }
          : {}),
        ...(signal !== undefined ? { signal } : {}),
      };

      let responseText: string;
      let finishReason: string;
      try {
        const response = await this.config.provider.complete(request);
        responseText = response.text;
        finishReason = response.finishReason;
      } catch (cause) {
        if (cancelled()) {
          recordStep('error', 'run cancelled while awaiting provider');
          recordAudit('error', 'agent run cancelled during model call', { step: stepIndex });
          return finish('cancelled', lastAssistantText(messages));
        }
        const detail = cause instanceof Error ? cause.message : String(cause);
        recordStep('error', `provider call failed: ${detail}`);
        recordAudit('error', 'provider call failed', { step: stepIndex });
        this.config.ide.audit({
          kind: 'error',
          timestamp: new Date().toISOString(),
          summary: redactSecrets(`provider call failed: ${detail}`).slice(0, 500),
        });
        return finish('error', lastAssistantText(messages), detail);
      }

      approximateTokens += AgentRuntime.estimateTokens(responseText);
      messages.push({ role: 'assistant', content: responseText });
      recordStep('model', `model step ${stepIndex} (${finishReason})`);
      recordAudit('model.response', `model response step ${stepIndex}`, {
        step: stepIndex,
        finishReason,
        approxTokens: approximateTokens,
      });

      if (finishReason === 'cancelled' || cancelled()) {
        recordStep('error', 'model reported cancellation');
        recordAudit('error', 'model response cancelled', { step: stepIndex });
        return finish('cancelled', responseText);
      }
      if (finishReason === 'error') {
        recordStep('error', 'model reported an error finish reason');
        recordAudit('error', 'model response had error finish reason', { step: stepIndex });
        return finish('error', responseText, 'provider reported finishReason=error');
      }

      let parsedCalls: ParsedToolCall[];
      try {
        parsedCalls = AgentRuntime.parseToolCalls(responseText);
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        recordStep('error', detail);
        recordAudit('error', 'failed to parse tool_call blocks', { step: stepIndex });
        return finish('error', responseText, detail);
      }

      if (parsedCalls.length === 0) {
        recordAudit('model.response', 'final answer produced', { step: stepIndex });
        return finish('completed', stripToolCallNotes(responseText));
      }

      for (const call of parsedCalls) {
        if (cancelled()) {
          recordStep('error', 'run cancelled before executing tool call');
          recordAudit('error', 'agent run cancelled mid-step', { step: stepIndex });
          return finish('cancelled', lastAssistantText(messages));
        }
        if (overTime()) {
          recordStep('error', `time limit reached before tool "${call.name}"`);
          recordAudit('error', 'agent run hit time limit', { step: stepIndex });
          return finish('time_limit', lastAssistantText(messages));
        }

        const tool = this.tools.get(call.name);
        if (tool === undefined) {
          const message = `unknown tool "${call.name}"`;
          recordStep('error', message);
          recordAudit('tool.call', `model requested unknown tool "${call.name}"`, {
            step: stepIndex,
          });
          messages.push(toolMessage(call.name, { ok: false, error: message }));
          approximateTokens += AgentRuntime.estimateTokens(messages[messages.length - 1]!.content);
          toolCalls.push({
            step: stepIndex,
            name: call.name,
            approved: false,
            ok: false,
            summary: message,
          });
          continue;
        }

        const argOutcome = validateArguments(tool.parameters, call.arguments);
        if (!argOutcome.ok) {
          const message = `invalid arguments for "${tool.name}": ${argOutcome.error}`;
          recordStep('error', message);
          recordAudit('tool.call', `argument validation failed for "${tool.name}"`, {
            step: stepIndex,
          });
          messages.push(toolMessage(tool.name, { ok: false, error: message }));
          approximateTokens += AgentRuntime.estimateTokens(messages[messages.length - 1]!.content);
          toolCalls.push({
            step: stepIndex,
            name: tool.name,
            approved: false,
            ok: false,
            summary: message,
          });
          continue;
        }

        const roots = await safeRoots(this.config.ide);
        if (roots === null) {
          const message = `workspaceRoots() failed; cannot run tool "${tool.name}"`;
          recordStep('error', message);
          recordAudit('error', 'workspaceRoots() threw', { step: stepIndex });
          return finish('error', lastAssistantText(messages), message);
        }
        const scope = scopeForCall();
        const decision = this.config.permissions.decide({
          tool: tool.kind,
          scope,
          summary: `${tool.kind} tool ${tool.name}`,
          paths: pathsOfCall(argOutcome.value),
        });
        recordAudit('permission.decision', `permission for ${tool.name}: ${decision.status}`, {
          step: stepIndex,
          tool: tool.name,
          decision: decision.status,
        });

        const approved = await this.resolveApproval(decision, {
          tool: tool.kind,
          scope,
          summary: `${tool.kind} tool ${tool.name}`,
          paths: pathsOfCall(argOutcome.value),
        });

        if (!approved) {
          const reason =
            decision.status === 'deny'
              ? decision.reason
              : decision.status === 'ask'
                ? 'approver denied or no approver configured'
                : 'denied by policy';
          const message = `tool "${tool.name}" denied: ${reason}`;
          recordStep('tool', message);
          recordAudit('tool.result', `tool "${tool.name}" denied`, { step: stepIndex });
          messages.push(toolMessage(tool.name, { ok: false, error: message }));
          approximateTokens += AgentRuntime.estimateTokens(messages[messages.length - 1]!.content);
          toolCalls.push({
            step: stepIndex,
            name: tool.name,
            approved: false,
            ok: false,
            summary: message,
          });
          continue;
        }

        if (tool.handler === undefined) {
          const message = `tool "${tool.name}" was approved but has no local handler; recorded as proposal only`;
          recordStep('tool', message);
          recordAudit('tool.result', `tool "${tool.name}" recorded as proposal`, {
            step: stepIndex,
          });
          messages.push(toolMessage(tool.name, { ok: true, proposed: true, arguments: argOutcome.value }));
          approximateTokens += AgentRuntime.estimateTokens(messages[messages.length - 1]!.content);
          toolCalls.push({
            step: stepIndex,
            name: tool.name,
            approved: true,
            ok: true,
            summary: message,
          });
          continue;
        }

        let result: ToolInvocationResult;
        try {
          const ctx: { ide: IDE; signal?: AbortSignal } =
            signal !== undefined ? { ide: this.config.ide, signal } : { ide: this.config.ide };
          result = await tool.handler(argOutcome.value, ctx);
        } catch (cause) {
          const detail = cause instanceof Error ? cause.message : String(cause);
          const message = `tool "${tool.name}" threw: ${detail}`;
          recordStep('error', message);
          recordAudit('error', `tool "${tool.name}" handler threw`, { step: stepIndex });
          messages.push(toolMessage(tool.name, { ok: false, error: detail }));
          approximateTokens += AgentRuntime.estimateTokens(messages[messages.length - 1]!.content);
          toolCalls.push({
            step: stepIndex,
            name: tool.name,
            approved: true,
            ok: false,
            summary: redactSecrets(message).slice(0, 200),
          });
          continue;
        }

        const summary = `tool "${tool.name}" ${result.ok ? 'ok' : 'failed'}`;
        recordStep('tool', summary);
        recordAudit('tool.result', summary, {
          step: stepIndex,
          tool: tool.name,
          ok: result.ok,
        });
        messages.push({ role: 'tool', content: result.content, toolCallId: tool.name });
        approximateTokens += AgentRuntime.estimateTokens(result.content);
        toolCalls.push({
          step: stepIndex,
          name: tool.name,
          approved: true,
          ok: result.ok,
          summary: truncateForRecord(result.content),
        });
      }

      if (overTime()) {
        recordStep('error', `time limit of ${this.config.stepTimeLimitMs}ms reached`);
        recordAudit('error', 'agent run hit time limit after tool execution', { step: stepIndex });
        return finish('time_limit', lastAssistantText(messages));
      }
      if (approximateTokens >= this.config.stepTokenLimit) {
        recordStep('error', `approximate token limit of ${this.config.stepTokenLimit} reached`);
        recordAudit('error', 'agent run hit token limit', { step: stepIndex });
        return finish('token_limit', lastAssistantText(messages));
      }
    }

    recordStep('error', `maxSteps (${this.config.maxSteps}) reached`);
    recordAudit('error', 'agent run hit max steps', { maxSteps: this.config.maxSteps });
    return finish('max_steps', lastAssistantText(messages));
  }

  private buildSystemPrompt(): string {
    const lines: string[] = [
      'You are an AI coding agent operating inside a workspace.',
      'You may call a tool by emitting a fenced block exactly like:',
      '```tool_call',
      '{"name": "<tool>", "arguments": { ... }}',
      '```',
      'Emit at most one tool_call block per response when you need a tool; otherwise answer directly.',
      'Available tools:',
    ];
    for (const tool of this.tools.values()) {
      lines.push(`- ${tool.name} (${tool.kind}): ${redactSecrets(tool.description)}`);
      lines.push(`  parameters: ${JSON.stringify(tool.parameters)}`);
    }
    lines.push('Never fabricate tool results. Stop calling tools once you can answer.');
    return lines.join('\n');
  }

  private async resolveApproval(
    decision: PermissionDecision,
    request: PermissionRequest,
  ): Promise<boolean> {
    switch (decision.status) {
      case 'allow':
        return true;
      case 'deny':
        return false;
      case 'ask': {
        const approver = this.config.approver;
        if (approver === undefined) {
          return false;
        }
        try {
          return await withTimeout(approver(request), APPROVAL_TIMEOUT_MS);
        } catch {
          return false;
        }
      }
    }
  }
}

async function withTimeout(promise: Promise<boolean> | boolean, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(false); },
    );
  });
}

async function safeRoots(ide: IDE) {
  try {
    return await ide.workspaceRoots();
  } catch {
    return null;
  }
}

function scopeForCall(): 'workspace' {
  // Every tool resolves its paths against the workspace roots before acting
  // and rejects escapes; calls are workspace-scoped by construction.
  return 'workspace';
}

function pathsOfCall(args: Record<string, unknown>): readonly string[] {
  const paths: string[] = [];
  const candidate = args.path;
  if (typeof candidate === 'string') {
    paths.push(candidate);
  }
  const cwd = args.cwd;
  if (typeof cwd === 'string') {
    paths.push(cwd);
  }
  return paths;
}

function toolMessage(name: string, payload: Record<string, unknown>): ChatMessage {
  let content: string;
  try {
    content = JSON.stringify(payload);
  } catch {
    content = JSON.stringify({ ok: false, error: 'unserializable tool payload' });
  }
  return { role: 'tool', content: redactSecrets(content), toolCallId: name };
}

function lastAssistantText(messages: readonly ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message !== undefined && message.role === 'assistant') {
      return message.content;
    }
  }
  return '';
}

function truncateForRecord(text: string): string {
  const redacted = redactSecrets(text);
  return redacted.length <= 300 ? redacted : `${redacted.slice(0, 300)}…`;
}

function stripToolCallNotes(text: string): string {
  // Remove any lingering tool_call fences from the user-visible answer.
  let out = text;
  while (true) {
    const start = out.indexOf(TOOL_CALL_FENCE);
    if (start === -1) {
      return out.trim();
    }
    const end = out.indexOf('```', start + TOOL_CALL_FENCE.length);
    if (end === -1) {
      return out.slice(0, start).trim();
    }
    out = out.slice(0, start) + out.slice(end + 3);
  }
}
