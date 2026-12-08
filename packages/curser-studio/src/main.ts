/**
 * Curser Studio — interactive terminal AI IDE shell.
 *
 * Entry: `npm run start -- <workspaceRoot> [--provider ollama|openai|anthropic] [--help]`
 * Pure Node 22 builtins + relative imports from @developmentcats/ai-core sources.
 */

import { existsSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import {
  gitStatusSummary,
  proposeEdit,
  resolveTargetPath,
  type EditProposal,
} from './editor.ts';
import {
  UsageError,
  applyPolicy,
  findProvider,
  formatPolicy,
  runAsk,
  selectProviderId,
  verifyProvider,
  type VerifyFetch,
} from './provider.ts';
import {
  ConfigError,
  loadConfig,
  resolveApiKeyEnvName,
} from './config.ts';
import { buildChatRequest } from './context.ts';
import { loadRules, renderRulesBlock } from './rules.ts';
import { GitStatus } from '../../ai-core/src/services/git-status.ts';
import { loadCurserignore } from '../../ai-core/src/services/ignore.ts';
import { redactSecrets } from '../../ai-core/src/redact.ts';
import type { PermissionRequest } from '../../ai-core/src/permission.ts';
import { PermissionEngine } from '../../ai-core/src/permission.ts';
import { createAgentSession } from './agent-session.ts';
import { StudioIDE, StudioProviderAdapter } from './ide.ts';
import {
  UndoConflictError,
  applyWithCheckpoint,
  expectedPostApplyBytes,
  formatCheckpointEntry,
  listCheckpointEntries,
  undoCheckpoint,
} from './checkpoints.ts';
import type { ProviderFlag, StudioConfig } from './types.ts';

const EXIT_OK = 0;
const EXIT_FATAL = 1;
const EXIT_USAGE = 2;

const HELP_TEXT = [
  'Curser Studio — interactive terminal AI IDE shell',
  '',
  'Usage:',
  '  npm run start -- <workspaceRoot> [--provider ollama|openai|anthropic]',
  '  node --experimental-strip-types src/main.ts <workspaceRoot> [--provider ollama|openai|anthropic]',
  '',
  'Options:',
  '  --provider <id>   Provider to use for this session (ollama, openai, anthropic).',
  '                    Overrides CURSER_PROVIDER and the config default.',
  '  --help            Show this help and exit.',
  '',
  'Commands (typed on stdin):',
  '  :help             Show the command list.',
  '  :ls               List changed files (read-only git status).',
  '                    Files matching .curserignore are hidden.',
  '  :ask <prompt>     Send the prompt to the selected provider.',
  '                    Supports @file:<path>, @search:<query> and @git: context mentions.',
  '                    @git: includes the working-tree diff vs HEAD (capped).',
  '                    Prints elapsed milliseconds and an estimated token count',
  '                    (characters / 4). Output is redacted before printing.',
  '  :edit <relative-file>',
  '                    Collect @@ SEARCH / REPLACE blocks from subsequent stdin',
  '                    lines (until the next : command) and show a diff.',
  '  :apply            Write the pending reviewed edit. Refuses absolute paths,',
  '                    paths escaping the workspace, and .git/.vscode segments.',
  '                    Creates a checkpoint of the target file first and prints',
  '                    the checkpoint id with the file path.',
  '  :discard          Drop the pending reviewed edit.',
  '  :checkpoint       List checkpoints (id, label, createdAt, fileCount,',
  '                    totalBytes). No checkpoint contents are printed.',
  '  :undo [id]        Roll back a checkpoint recorded by :apply. With no',
  '                    argument, rolls back the most recent checkpoint. If',
  '                    rollback would conflict, no files are written; the',
  '                    conflicting files are printed for manual inspection.',
  '  :verify           Ping the selected provider\'s model endpoint and print the',
  '                    result. Never prints key material or session state.',
  '  :policy           Print the effective enterprise policy (no secrets).',
  '  :agent <task>     Run a bounded agent session against the selected provider.',
  '                    Audit goes to <workspaceRoot>/.curser/audit.jsonl.',
  '                    Non-interactive: read tools approved, write/execute denied.',
  '  :quit             Exit the session.',
  '',
  'Configuration:',
  '  <workspaceRoot>/.curser/config.json — created with safe defaults on first',
  '  run (Ollama at http://127.0.0.1:11434, model llama3.2). Stores provider',
  '  entries (name/id/baseUrl/apiKeyEnv), model, temperature, maxOutputTokens',
  '  and maxSteps. apiKeyEnv holds the *name* of an environment variable, never',
  '  a secret. Key values are read at request time and never printed.',
  '  <workspaceRoot>/.curser/rules.md — if present, injected into :ask prompts',
  '                    (rules for the assistant, capped 8 KiB, redacted).',
].join('\n');

const COMMANDS_HELP = [
  'Commands:',
  '  :help             Show this list.',
  '  :ls               List changed files (read-only git status).',
  '                    Files matching .curserignore are hidden.',
  '  :ask <prompt>     Send a prompt; prints elapsed ms and estimated tokens (chars/4).',
  '                    Supports @file:<path>, @search:<query> and @git: mentions',
  '                    (@git: includes the working-tree diff vs HEAD, capped).',
  '  :edit <file>      Edit mode: following stdin lines (@@ SEARCH / @@ REPLACE / @@)',
  '                    form edit blocks until the next : command; shows a diff.',
  '  :apply            Write the pending edit to disk. Creates a checkpoint first;',
  '                    prints the checkpoint id with the file path.',
  '  :discard          Drop the pending edit without writing.',
  '  :checkpoint       List checkpoints (id, label, createdAt, fileCount, totalBytes).',
  '  :undo [id]        Roll back a checkpoint (default: most recent). Refuses to',
  '                    overwrite files changed since the checkpoint; prints conflicts.',
  '  :verify           Check provider connectivity (GET model-list endpoint, 4s timeout).',
  '  :policy           Print the effective enterprise policy.',
  '  :agent <task>     Run a bounded agent session (read tools approved, write/exec denied).',
  '  :quit             Exit.',
].join('\n');

interface CliArgs {
  readonly workspaceRoot: string | null;
  readonly providerFlag: ProviderFlag | null;
  readonly help: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let workspaceRoot: string | null = null;
  let providerFlag: ProviderFlag | null = null;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--provider') {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new UsageError('--provider requires a value (ollama|openai|anthropic)');
      }
      if (value !== 'ollama' && value !== 'openai' && value !== 'anthropic') {
        throw new UsageError(`unsupported provider: ${redactSecrets(value)}`);
      }
      providerFlag = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--provider=')) {
      const value = arg.slice('--provider='.length);
      if (value !== 'ollama' && value !== 'openai' && value !== 'anthropic') {
        throw new UsageError(`unsupported provider: ${redactSecrets(value)}`);
      }
      providerFlag = value;
      continue;
    }
    if (arg.startsWith('--')) {
      throw new UsageError(`unknown flag: ${redactSecrets(arg)}`);
    }
    if (workspaceRoot !== null) {
      throw new UsageError(`unexpected extra argument: ${redactSecrets(arg)}`);
    }
    workspaceRoot = arg;
  }

  return { workspaceRoot, providerFlag, help };
}

function printChangedFiles(files: readonly { porcelain: string; status: string; path: string; staged: boolean }[]): void {
  if (files.length === 0) {
    console.log('working tree clean (no changes reported)');
    return;
  }
  for (const file of files) {
    const where = file.staged ? 'staged' : 'worktree';
    console.log(`${file.porcelain} ${file.status} ${where} ${file.path}`);
  }
}

function parseUndoArgument(argument: string): { id?: string } | { error: string } {
  const parts = argument.split(/\s+/).filter(part => part !== '');
  if (parts.length === 0) {
    return {};
  }
  if (parts.length === 1) {
    return { id: parts[0] as string };
  }
  return { error: 'usage: :undo [checkpoint-id] — at most one checkpoint-id is accepted' };
}

async function run(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(HELP_TEXT);
    return EXIT_OK;
  }
  if (args.workspaceRoot === null) {
    throw new UsageError('missing <workspaceRoot> argument (see --help)');
  }

  const root = resolve(args.workspaceRoot);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new UsageError(`workspace root does not exist or is not a directory: ${root}`);
  }
  const workspaceIDE = new StudioIDE(root);

  const loaded = loadConfig(root);
  if (loaded.created) {
    console.log(`created default config at ${loaded.path} (Ollama http://127.0.0.1:11434, model llama3.2)`);
  }

  const application = applyPolicy(loaded.config);
  const config: StudioConfig = application.config;
  for (const note of application.notes) {
    console.log(note);
  }
  const providerId = selectProviderId(args.providerFlag, process.env, config);
  const provider = findProvider(config, providerId);
  const envName = resolveApiKeyEnvName(provider);
  const keyState = provider.id === 'ollama'
    ? 'no key required'
    : envName !== null && process.env[envName] !== undefined && process.env[envName] !== ''
      ? `key read from env var ${envName}`
      : `env var ${envName ?? '(unset)'} missing — requests sent without auth headers`;

  console.log(`curser studio — workspace: ${root}`);
  console.log(`provider: ${provider.id} (${provider.name}) — ${keyState}`);
  console.log(`model: ${config.model}  temperature: ${config.temperature}  maxOutputTokens: ${config.maxOutputTokens}  maxSteps: ${config.maxSteps}`);
  const effectivePolicy = application.policy;
  console.log(`policy: ${formatPolicy(effectivePolicy)}`);
  console.log("type ':help' for commands, ':quit' to exit");

  let collectingFor: string | null = null;
  let collected: string[] = [];
  const review: { pending: EditProposal | null } = { pending: null };
  // Tracks session-applied checkpoints so :undo restores pre-apply bytes without asking the user to restore them first.
  const sessionApplied: Array<{ checkpointId: string; expected: ReadonlyMap<string, Buffer>; relativeFile: string }> = [];

  const finalizeEdit = (): void => {
    if (collectingFor === null) {
      return;
    }
    const target = collectingFor;
    const body = collected.join('\n');
    collectingFor = null;
    collected = [];
    try {
      review.pending = proposeEdit(root, target, body);
      console.log(review.pending.diff.trimEnd());
      console.log(`pending edit for ${target} — ':apply' to write, ':discard' to drop`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`edit error: ${redactSecrets(message)}`);
    }
  };

  const rl = createInterface({ input: process.stdin, terminal: false });
  for await (const rawLine of rl) {
    const line = rawLine.replace(/\r$/, '');

    if (collectingFor !== null && !line.trim().startsWith(':')) {
      collected.push(line);
      continue;
    }

    if (collectingFor !== null) {
      finalizeEdit();
    }

    const trimmed = line.trim();
    if (trimmed === '') {
      continue;
    }
    if (!trimmed.startsWith(':')) {
      console.log(`unrecognized input: ${redactSecrets(trimmed)} — prefix commands with ':'`);
      continue;
    }
    const body = trimmed.slice(1);
    const spaceIndex = body.indexOf(' ');
    const verb = (spaceIndex === -1 ? body : body.slice(0, spaceIndex)).toLowerCase();
    const argument = spaceIndex === -1 ? '' : body.slice(spaceIndex + 1).trim();

    switch (verb) {
      case 'help':
        console.log(COMMANDS_HELP);
        break;
      case 'ls': {
        const summary = await gitStatusSummary(root);
        if (!summary.isRepo) {
          console.log('not a git work tree — no changed files to report');
          break;
        }
        const matcher = loadCurserignore(root);
        const visible = summary.files.filter(f => !matcher.isIgnored(f.path, false));
        if (visible.length !== summary.files.length) {
          console.log(`${summary.files.length - visible.length} changed file(s) hidden by .curserignore`);
        }
        printChangedFiles(visible);
        break;
      }
      case 'ask': {
        if (argument === '') {
          console.log('usage: :ask <prompt>');
          break;
        }
        try {
          const rules = await loadRules(root);
          const { finalPrompt: promptWithContext, bundle } = await buildChatRequest(argument, root, {
            searchText: (query, options) => workspaceIDE.searchText(query, options),
            gitDiff: (rootDir) => new GitStatus(rootDir).workingTreeDiff(rootDir),
          });
          const rulesBlock = renderRulesBlock(rules);
          const finalPrompt = rulesBlock === '' ? promptWithContext : `${rulesBlock}\n\n${promptWithContext}`;
          if (bundle.files.length > 0) {
            console.log(`context: ${bundle.files.length} file(s) in scope`);
          }
          if (rules !== null) {
            console.log('rules: .curser/rules.md in scope');
          }
          const result = await runAsk({ prompt: finalPrompt, config, provider });
          console.log(`provider=${result.providerId} model=${result.model} elapsed=${result.elapsedMs}ms estimatedTokens=${result.estimatedTokens} (chars/4)`);
          console.log(result.text);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.log(`ask failed: ${redactSecrets(message)}`);
        }
        break;
      }
      case 'edit': {
        if (argument === '') {
          console.log('usage: :edit <relative-file>');
          break;
        }
        if (review.pending !== null) {
          console.log(`a pending edit for ${review.pending.relativeFile} exists — use ':apply' or ':discard' first`);
          break;
        }
        try {
          // Fail fast on invalid relative paths before collecting stdin.
          resolveTargetPath(root, argument);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.log(`edit error: ${redactSecrets(message)}`);
          break;
        }
        collectingFor = argument;
        collected = [];
        console.log(`collecting edit blocks for ${argument} — end with the next ':' command`);
        break;
      }
      case 'verify': {
        const verifyFetch: VerifyFetch = (url, init) =>
          globalThis.fetch(url, {
            method: init.method,
            headers: { ...init.headers },
            signal: init.signal ?? null,
          });
        const result = await verifyProvider(provider.id, provider, envName, verifyFetch, process.env);
        console.log(`verify ${provider.id}: ${result.ok ? 'ok' : 'FAILED'} — ${result.detail}`);
        break;
      }
      case 'policy': {
        console.log(`policy: ${formatPolicy(effectivePolicy)}`);
        break;
      }
      case 'apply': {
        if (!applyPolicy(config, { command: 'apply' }).canApply) {
          console.log('policy: read-only mode, :apply refused');
          break;
        }
        if (review.pending === null) {
          console.log('no pending edit — use :edit first');
          break;
        }
        try {
          const pending = review.pending;
          if (pending === null) {
            console.log('no pending edit — use :edit first');
            break;
          }
          const result = await applyWithCheckpoint(root, pending);
          sessionApplied.push({ checkpointId: result.checkpointId, expected: expectedPostApplyBytes(pending), relativeFile: result.relativeFile });
          console.log(`checkpoint ${result.checkpointId.slice(0, 8)} applied to ${result.relativeFile} (id: ${result.checkpointId})`);
          review.pending = null;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.log(`apply failed: ${redactSecrets(message)}`);
        }
        break;
      }
      case 'checkpoint': {
        if (argument !== '') {
          console.log('usage: :checkpoint');
          break;
        }
        try {
          const entries = await listCheckpointEntries(root);
          if (entries.length === 0) {
            console.log('no checkpoints recorded');
            break;
          }
          for (const entry of entries) {
            console.log(formatCheckpointEntry(entry));
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.log(`checkpoint list failed: ${redactSecrets(message)}`);
        }
        break;
      }
      case 'undo': {
        const parsed = parseUndoArgument(argument);
        if ('error' in parsed) {
          console.log(parsed.error);
          break;
        }
        try {
          const targetTrack = parsed.id === undefined
            ? sessionApplied[sessionApplied.length - 1]
            : sessionApplied.find(entry => entry.checkpointId === parsed.id);
          const outcome = await undoCheckpoint(root, parsed.id, targetTrack !== undefined ? { expectedPostWrite: targetTrack.expected } : undefined);
          if (targetTrack !== undefined) {
            if (parsed.id === undefined) {
              sessionApplied.pop();
            } else {
              const idx = sessionApplied.findIndex(entry => entry.checkpointId === parsed.id);
              if (idx >= 0) {
                sessionApplied.splice(idx, 1);
              }
            }
          }
          console.log(`undone checkpoint ${outcome.checkpointId.slice(0, 8)} (id: ${outcome.checkpointId}) — restored: ${outcome.restored.join(', ')}`);
        } catch (error) {
          if (error instanceof UndoConflictError) {
            console.log(`undo refused — conflicting file(s): ${redactSecrets(error.conflicts.join(', '))} (changed since checkpoint creation); nothing was overwritten`);
            console.log(`inspect the conflicting file(s) manually — ':undo ${redactSecrets(error.checkpointId)}' will succeed only once the file matches the checkpoint contents`);
            break;
          }
          const message = error instanceof Error ? error.message : String(error);
          console.log(`undo failed: ${redactSecrets(message)}`);
        }
        break;
      }
      case 'discard': {
        if (review.pending === null) {
          console.log('no pending edit');
          break;
        }
        console.log(`discarded pending edit for ${review.pending.relativeFile}`);
        review.pending = null;
        break;
      }
      case 'agent': {
        if (argument === '') {
          console.log('usage: :agent <task>');
          break;
        }
        console.log('agent: write/exec approvals denied (non-interactive v0.1)');
        try {
          const ide = new StudioIDE(root);
          const session = createAgentSession({
            ide,
            permissions: new PermissionEngine(),
            provider: new StudioProviderAdapter(provider, envName),
            model: config.model,
            maxOutputTokens: config.maxOutputTokens,
            temperature: config.temperature,
            maxSteps: Math.max(1, config.maxSteps),
            stepTokenLimit: 100_000,
            stepTimeLimitMs: 60_000,
            auditPath: join(root, '.curser', 'audit.jsonl'),
            approver: (req: PermissionRequest) => req.tool === 'read',
          });
          const result = await session.run(argument);
          console.log(`agent: status=${result.status} steps=${result.steps} toolCalls=${result.toolCalls}`);
          console.log(result.finalText);
          console.log(`audit: ${result.auditPath}`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.log(`agent failed: ${redactSecrets(message)}`);
        }
        break;
      }
      case 'quit':
        if (review.pending !== null) {
          console.log(`note: pending edit for ${review.pending.relativeFile} was discarded unapplied`);
          review.pending = null;
        }
        rl.close();
        return EXIT_OK;
      default:
        console.log(`unknown command ':${redactSecrets(verb)}' — ':help' lists commands`);
    }
  }

  if (collectingFor !== null) {
    finalizeEdit();
  }

  if (review.pending !== null) {
    console.log(`note: pending edit for ${review.pending.relativeFile} was discarded unapplied`);
  }
  return EXIT_OK;
}

async function main(): Promise<void> {
  let code: number;
  try {
    code = await run(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError || error instanceof ConfigError) {
      console.error(`usage error: ${redactSecrets(error.message)}`);
      code = EXIT_USAGE;
    } else {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`fatal: ${redactSecrets(message)}`);
      code = EXIT_FATAL;
    }
  }
  process.exitCode = code;
}

void main();
