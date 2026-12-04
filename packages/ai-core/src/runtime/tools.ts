/**
 * Local tool registry for the agent runtime.
 *
 * Every tool ships a local handler that executes against the injected IDE
 * contract. Handlers never trust model-supplied arguments: arguments are
 * validated against a JSON-schema-like contract, paths are normalized and
 * contained to workspace roots, and command execution uses execFile with
 * an argument array (no shell).
 */

import path from 'node:path';
import { execFile } from 'node:child_process';

import type { IDE, WorkspacePath } from '../ide.ts';
import { redactSecrets } from '../redact.ts';
import type { ToolKind } from '../permission.ts';

export type ToolParameterType = 'string' | 'number' | 'integer' | 'boolean' | 'array';

export interface ToolParameterProperty {
  readonly type: ToolParameterType;
  readonly description?: string;
  readonly items?: ToolParameterProperty;
  readonly enum?: readonly string[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly maxLength?: number;
}

export interface ToolParametersSchema {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, ToolParameterProperty>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
}

export interface ToolExecuteContext {
  readonly ide: IDE;
  readonly signal?: AbortSignal;
}

export interface ToolInvocationResult {
  readonly ok: boolean;
  readonly content: string;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolExecuteContext,
) => Promise<ToolInvocationResult>;

export interface RuntimeTool {
  readonly name: string;
  readonly kind: ToolKind;
  readonly description: string;
  readonly parameters: ToolParametersSchema;
  /**
   * Local executor. When omitted the runtime records the call as a
   * proposal-only model action instead of executing anything.
   */
  readonly handler?: ToolHandler;
}

const TOOL_NAME_PATTERN = /^[a-z][a-zA-Z0-9_-]{0,63}$/;
const PARAMETER_TYPES: readonly ToolParameterType[] = ['string', 'number', 'integer', 'boolean', 'array'];
const MAX_STRING_LENGTH = 20_000;
const MAX_COMMAND_ARGS = 32;
const MAX_COMMAND_ARG_LENGTH = 512;
const MAX_OUTPUT_CHARS = 4_000;
const MAX_FILE_CHARS = 20_000;
const COMMAND_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type ValidationOutcome =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidParameterType(value: unknown): value is ToolParameterType {
  return typeof value === 'string' && (PARAMETER_TYPES as readonly string[]).includes(value);
}

function validatePropertySchema(name: string, property: unknown): string | null {
  if (!isPlainObject(property)) {
    return `parameter "${name}" must be an object schema`;
  }
  if (!isValidParameterType(property.type)) {
    return `parameter "${name}" has missing or invalid type`;
  }
  if (property.description !== undefined && typeof property.description !== 'string') {
    return `parameter "${name}" description must be a string`;
  }
  if (property.enum !== undefined) {
    if (!Array.isArray(property.enum) || property.enum.length === 0) {
      return `parameter "${name}" enum must be a non-empty array`;
    }
    for (const entry of property.enum) {
      if (typeof entry !== 'string' || entry.length === 0) {
        return `parameter "${name}" enum entries must be non-empty strings`;
      }
    }
  }
  for (const key of ['minItems', 'maxItems', 'maxLength'] as const) {
    const value = property[key];
    if (value !== undefined && (!Number.isInteger(value) || (value as number) < 0)) {
      return `parameter "${name}" ${key} must be a non-negative integer`;
    }
  }
  if (property.type === 'array') {
    if (property.items === undefined) {
      return `parameter "${name}" of type array requires an items schema`;
    }
    return validatePropertySchema(`${name}[]`, property.items);
  }
  return null;
}

export function validateToolParameters(schema: unknown): string | null {
  if (!isPlainObject(schema)) {
    return 'parameters must be an object JSON schema';
  }
  if (schema.type !== 'object') {
    return 'parameters schema must have type "object"';
  }
  if (!isPlainObject(schema.properties)) {
    return 'parameters schema must declare a properties object';
  }
  for (const [name, property] of Object.entries(schema.properties)) {
    const problem = validatePropertySchema(name, property);
    if (problem !== null) {
      return problem;
    }
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) {
      return 'parameters schema required must be an array of strings';
    }
    const seen = new Set<string>();
    for (const entry of schema.required) {
      if (typeof entry !== 'string' || entry.length === 0) {
        return 'parameters schema required entries must be non-empty strings';
      }
      if (!Object.prototype.hasOwnProperty.call(schema.properties, entry)) {
        return `required parameter "${entry}" is not declared in properties`;
      }
      if (seen.has(entry)) {
        return `required parameter "${entry}" is listed twice`;
      }
      seen.add(entry);
    }
  }
  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== 'boolean'
  ) {
    return 'parameters schema additionalProperties must be a boolean';
  }
  return null;
}

/** Throws on any missing or invalid tool metadata. Used at construction time. */
export function validateToolDefinitions(tools: readonly RuntimeTool[]): void {
  if (!Array.isArray(tools)) {
    throw new TypeError('toolDefs must be an array');
  }
  const names = new Set<string>();
  for (const tool of tools) {
    if (!isPlainObject(tool)) {
      throw new TypeError('each tool definition must be an object');
    }
    if (typeof tool.name !== 'string' || !TOOL_NAME_PATTERN.test(tool.name)) {
      throw new TypeError(`tool name "${String(tool.name)}" is missing or invalid`);
    }
    if (names.has(tool.name)) {
      throw new TypeError(`duplicate tool name "${tool.name}"`);
    }
    names.add(tool.name);
    if (tool.kind !== 'read' && tool.kind !== 'write' && tool.kind !== 'execute') {
      throw new TypeError(`tool "${tool.name}" has invalid kind "${String(tool.kind)}"`);
    }
    if (typeof tool.description !== 'string' || tool.description.trim().length === 0) {
      throw new TypeError(`tool "${tool.name}" is missing a description`);
    }
    if (tool.description.length > 512) {
      throw new TypeError(`tool "${tool.name}" description exceeds 512 characters`);
    }
    const parameterProblem = validateToolParameters(tool.parameters);
    if (parameterProblem !== null) {
      throw new TypeError(`tool "${tool.name}" parameters invalid: ${parameterProblem}`);
    }
    if (tool.handler !== undefined && typeof tool.handler !== 'function') {
      throw new TypeError(`tool "${tool.name}" handler must be a function when provided`);
    }
  }
}

function checkValueAgainstProperty(
  name: string,
  value: unknown,
  property: ToolParameterProperty,
): string | null {
  switch (property.type) {
    case 'string': {
      if (typeof value !== 'string') {
        return `parameter "${name}" must be a string`;
      }
      const cap = property.maxLength ?? MAX_STRING_LENGTH;
      if (value.length > cap) {
        return `parameter "${name}" exceeds maxLength ${cap}`;
      }
      if (property.enum !== undefined && !property.enum.includes(value)) {
        return `parameter "${name}" must be one of ${property.enum.join(', ')}`;
      }
      return null;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return `parameter "${name}" must be a finite number`;
      }
      return null;
    }
    case 'integer': {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return `parameter "${name}" must be an integer`;
      }
      return null;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') {
        return `parameter "${name}" must be a boolean`;
      }
      return null;
    }
    case 'array': {
      if (!Array.isArray(value)) {
        return `parameter "${name}" must be an array`;
      }
      if (property.minItems !== undefined && value.length < property.minItems) {
        return `parameter "${name}" requires at least ${property.minItems} items`;
      }
      if (property.maxItems !== undefined && value.length > property.maxItems) {
        return `parameter "${name}" allows at most ${property.maxItems} items`;
      }
      if (property.items !== undefined) {
        for (let i = 0; i < value.length; i += 1) {
          const itemProblem = checkValueAgainstProperty(`${name}[${i}]`, value[i], property.items);
          if (itemProblem !== null) {
            return itemProblem;
          }
        }
      }
      return null;
    }
  }
}

/** Validates model-supplied arguments against the tool parameter schema. */
export function validateArguments(
  schema: ToolParametersSchema,
  args: unknown,
): ValidationOutcome {
  if (!isPlainObject(args)) {
    return { ok: false, error: 'tool arguments must be a JSON object' };
  }
  const required = schema.required ?? [];
  for (const name of required) {
    if (!Object.prototype.hasOwnProperty.call(args, name)) {
      return { ok: false, error: `missing required argument "${name}"` };
    }
  }
  const allowAdditional = schema.additionalProperties !== false;
  for (const [key, value] of Object.entries(args)) {
    const property = schema.properties[key];
    if (property === undefined) {
      if (!allowAdditional) {
        return { ok: false, error: `unexpected argument "${key}"` };
      }
      continue;
    }
    const problem = checkValueAgainstProperty(key, value, property);
    if (problem !== null) {
      return { ok: false, error: problem };
    }
  }
  return { ok: true, value: { ...args } };
}

export type ResolveOutcome =
  | {
      readonly ok: true;
      readonly absolute: string;
      readonly relative: string;
      readonly root: WorkspacePath;
    }
  | { readonly ok: false; readonly error: string };

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function isContained(rootAbsolute: string, targetAbsolute: string): boolean {
  const rootNorm = path.normalize(rootAbsolute);
  const targetNorm = path.normalize(targetAbsolute);
  if (targetNorm === rootNorm) {
    return true;
  }
  const prefix = rootNorm.endsWith(path.sep) ? rootNorm : rootNorm + path.sep;
  return targetNorm.startsWith(prefix);
}

/**
 * Normalizes and validates that an absolute or root-relative path stays
 * inside one of the provided workspace roots. Relative paths resolve
 * against the first root they fall inside.
 */
export function resolveInsideRoots(
  roots: readonly WorkspacePath[],
  inputPath: string,
): ResolveOutcome {
  if (typeof inputPath !== 'string' || inputPath.trim().length === 0) {
    return { ok: false, error: 'path must be a non-empty string' };
  }
  if (inputPath.includes('\0')) {
    return { ok: false, error: 'path must not contain NUL bytes' };
  }
  if (roots.length === 0) {
    return { ok: false, error: 'no workspace roots are configured' };
  }
  if (path.isAbsolute(inputPath)) {
    const target = path.normalize(inputPath);
    for (const root of roots) {
      if (isContained(root.absolute, target)) {
        const relative = toPosix(path.relative(root.absolute, target));
        return { ok: true, absolute: target, relative, root };
      }
    }
    return { ok: false, error: `path "${inputPath}" is outside every workspace root` };
  }
  for (const root of roots) {
    const target = path.normalize(path.resolve(root.absolute, inputPath));
    if (isContained(root.absolute, target)) {
      const relative = toPosix(path.relative(root.absolute, target));
      return { ok: true, absolute: target, relative, root };
    }
  }
  return { ok: false, error: `path "${inputPath}" escapes every workspace root` };
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[truncated]`;
}

function auditSafeJson(value: Record<string, unknown>): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '{"error":"unserializable result"}';
  }
}

function failure(message: string): ToolInvocationResult {
  return { ok: false, content: auditSafeJson({ ok: false, error: redactSecrets(message) }) };
}

async function rootsOf(ctx: ToolExecuteContext): Promise<WorkspacePath[]> {
  return ctx.ide.workspaceRoots();
}

const readFileTool: RuntimeTool = {
  name: 'readFile',
  kind: 'read',
  description: 'Read a UTF-8 text file inside a workspace root. Path is workspace-relative or absolute inside a root.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Workspace-relative or absolute path of the file to read.', maxLength: 1_024 },
    },
    required: ['path'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const target = args.path;
    if (typeof target !== 'string') {
      return failure('path must be a string');
    }
    const roots = await rootsOf(ctx);
    const resolved = resolveInsideRoots(roots, target);
    if (!resolved.ok) {
      return failure(resolved.error);
    }
    const contents = await ctx.ide.readFile({ absolute: resolved.absolute, relative: resolved.relative });
    if (contents === null) {
      return failure(`file not found: ${resolved.relative}`);
    }
    return {
      ok: true,
      content: auditSafeJson({
        ok: true,
        path: resolved.relative,
        contents: truncate(contents, MAX_FILE_CHARS),
      }),
    };
  },
};

const searchTextTool: RuntimeTool = {
  name: 'searchText',
  kind: 'read',
  description: 'Search file contents across the workspace for an exact substring. Returns matching workspace-relative paths.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Substring to search for.', maxLength: 256 },
      maxResults: { type: 'integer', description: 'Maximum number of matches to return (1-50).' },
    },
    required: ['query'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const query = args.query;
    if (typeof query !== 'string' || query.length === 0) {
      return failure('query must be a non-empty string');
    }
    const rawMax = args.maxResults;
    const maxResults =
      typeof rawMax === 'number' && Number.isInteger(rawMax)
        ? Math.min(50, Math.max(1, rawMax))
        : 10;
    const matches = await ctx.ide.searchText(query, { maxResults });
    const paths = matches.slice(0, 50).map((match) => match.relative);
    return { ok: true, content: auditSafeJson({ ok: true, matches: paths }) };
  },
};

const listRootsTool: RuntimeTool = {
  name: 'listRoots',
  kind: 'read',
  description: 'List the absolute paths of the currently open workspace roots.',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  handler: async (_args, ctx) => {
    const roots = await rootsOf(ctx);
    return {
      ok: true,
      content: auditSafeJson({ ok: true, roots: roots.map((root) => root.absolute) }),
    };
  },
};

const activeDocumentTool: RuntimeTool = {
  name: 'activeDocument',
  kind: 'read',
  description: 'Return metadata about the currently active editor document, or null when there is none.',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  handler: async (_args, ctx) => {
    const doc = await ctx.ide.activeDocument();
    if (doc === null) {
      return { ok: true, content: auditSafeJson({ ok: true, activeDocument: null }) };
    }
    return {
      ok: true,
      content: auditSafeJson({
        ok: true,
        activeDocument: {
          path: doc.path.relative,
          languageId: doc.languageId,
          version: doc.version,
        },
      }),
    };
  },
};

const writeFileTool: RuntimeTool = {
  name: 'writeFile',
  kind: 'write',
  description: 'Write a full file replacement inside a workspace root. Never writes to .git or .vscode directories.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Workspace-relative or absolute path of the file to write.', maxLength: 1_024 },
      contents: { type: 'string', description: 'Full new contents of the file.', maxLength: 500_000 },
    },
    required: ['path', 'contents'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const target = args.path;
    const contents = args.contents;
    if (typeof target !== 'string') {
      return failure('path must be a string');
    }
    if (typeof contents !== 'string') {
      return failure('contents must be a string');
    }
    const roots = await rootsOf(ctx);
    const resolved = resolveInsideRoots(roots, target);
    if (!resolved.ok) {
      return failure(resolved.error);
    }
    const segments = resolved.relative.split('/');
    if (segments.some((segment) => segment === '.git' || segment === '.vscode')) {
      return failure('writes to .git or .vscode are not allowed');
    }
    await ctx.ide.writeFile({ absolute: resolved.absolute, relative: resolved.relative }, contents);
    return {
      ok: true,
      content: auditSafeJson({
        ok: true,
        written: resolved.relative,
        bytes: Buffer.byteLength(contents, 'utf8'),
      }),
    };
  },
};

interface ExecOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnError: string | null;
}

function execFileAsync(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<ExecOutcome> {
  return new Promise<ExecOutcome>((resolve) => {
    const options: {
      cwd: string;
      encoding: 'utf8';
      timeout: number;
      killSignal: NodeJS.Signals;
      maxBuffer: number;
      signal?: AbortSignal;
    } = {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGTERM',
      maxBuffer: 1024 * 1024,
    };
    if (signal !== undefined) {
      options.signal = signal;
    }
    execFile(command, [...args], options, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ exitCode: 0, stdout, stderr, timedOut: false, spawnError: null });
        return;
      }
      const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
      const aborted = signal?.aborted === true;
      const timedOut = !aborted && err.killed === true;
      const exitCode = typeof err.code === 'number' ? err.code : null;
      const spawnError = typeof err.code === 'string' || err.killed === true || aborted
        ? redactSecrets(err.message)
        : null;
      resolve({ exitCode, stdout, stderr, timedOut, spawnError });
    });
  });
}

const runCommandTool: RuntimeTool = {
  name: 'runCommand',
  kind: 'execute',
  description:
    'Run a command binary directly (no shell) with an argument array inside a workspace root. Output is truncated and redacted.',
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Binary name only, e.g. "git" or "node". No path separators or shell syntax.',
        maxLength: 64,
      },
      args: {
        type: 'array',
        description: 'Arguments passed verbatim to the binary. At most 32 entries, 512 chars each.',
        items: { type: 'string' },
        maxItems: MAX_COMMAND_ARGS,
      },
      cwd: {
        type: 'string',
        description: 'Working directory, workspace-relative or inside a root. Defaults to the first root.',
        maxLength: 1_024,
      },
      timeoutMs: {
        type: 'integer',
        description: 'Kill the process after this many milliseconds (1-30000). Defaults to 10000.',
      },
    },
    required: ['command'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const command = args.command;
    if (typeof command !== 'string' || !COMMAND_NAME_PATTERN.test(command)) {
      return failure('command must be a bare binary name (letters, digits, dot, dash, underscore)');
    }
    const rawArgs = args.args;
    const argList: string[] = [];
    if (rawArgs !== undefined) {
      if (!Array.isArray(rawArgs) || rawArgs.length > MAX_COMMAND_ARGS) {
        return failure(`args must be an array of at most ${MAX_COMMAND_ARGS} strings`);
      }
      for (const entry of rawArgs) {
        if (typeof entry !== 'string') {
          return failure('every args entry must be a string');
        }
        if (entry.length > MAX_COMMAND_ARG_LENGTH) {
          return failure(`args entries must be at most ${MAX_COMMAND_ARG_LENGTH} characters`);
        }
        if (entry.includes('\0')) {
          return failure('args entries must not contain NUL bytes');
        }
        argList.push(entry);
      }
    }
    const roots = await rootsOf(ctx);
    if (roots.length === 0) {
      return failure('no workspace roots are configured');
    }
    const firstRoot = roots[0];
    if (firstRoot === undefined) {
      return failure('no workspace roots are configured');
    }
    const cwdInput = args.cwd;
    let cwdAbsolute = firstRoot.absolute;
    let cwdRelative = '';
    if (cwdInput !== undefined) {
      if (typeof cwdInput !== 'string') {
        return failure('cwd must be a string');
      }
      const resolved = resolveInsideRoots(roots, cwdInput);
      if (!resolved.ok) {
        return failure(resolved.error);
      }
      cwdAbsolute = resolved.absolute;
      cwdRelative = resolved.relative;
    }
    const rawTimeout = args.timeoutMs;
    const timeoutMs =
      typeof rawTimeout === 'number' && Number.isInteger(rawTimeout)
        ? Math.min(30_000, Math.max(1, rawTimeout))
        : 10_000;
    const outcome = await execFileAsync(command, argList, cwdAbsolute, timeoutMs, ctx.signal);
    const stdout = truncate(redactSecrets(outcome.stdout), MAX_OUTPUT_CHARS);
    const stderr = truncate(redactSecrets(outcome.stderr), MAX_OUTPUT_CHARS);
    if (outcome.spawnError !== null) {
      return {
        ok: false,
        content: auditSafeJson({
          ok: false,
          command,
          error: outcome.spawnError,
          timedOut: outcome.timedOut,
        }),
      };
    }
    return {
      ok: true,
      content: auditSafeJson({
        ok: true,
        command,
        args: argList,
        cwd: cwdRelative,
        exitCode: outcome.exitCode,
        stdout,
        stderr,
      }),
    };
  },
};

/** The built-in local tool registry. Fresh array per call. */
export function defaultToolDefs(): RuntimeTool[] {
  return [
    readFileTool,
    searchTextTool,
    listRootsTool,
    activeDocumentTool,
    writeFileTool,
    runCommandTool,
  ];
}
