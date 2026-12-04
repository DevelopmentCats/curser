/**
 * Curser Server — entry point.
 *
 *   node --experimental-strip-types src/main.ts [--port <n>] [--help]
 *
 * Exit codes:
 *   0  clean shutdown (after signal or --help)
 *   1  fatal runtime error (e.g. bind failure)
 *   2  usage error (unknown flag, bad --port value)
 *   3  configuration error (missing CURSER_SERVER_TOKEN or invalid env)
 *
 * Bind address: defaults to 127.0.0.1 so the server is not reachable from the
 * network unless the operator opts in via CURSER_BIND (e.g. CURSER_BIND=0.0.0.0).
 * Port: PORT env var or --port flag; defaults to 4178.
 */

import { createCurserServer, listen } from './server.ts';
import { ConfigError, loadConfig } from './config.ts';

const EXIT_OK = 0;
const EXIT_FATAL = 1;
const EXIT_USAGE = 2;
const EXIT_CONFIG = 3;

const DEFAULT_PORT = 4178;

const HELP_TEXT = [
  'Curser Server — self-hostable AI IDE API server',
  '',
  'Usage:',
  '  node --experimental-strip-types src/main.ts [--port <n>] [--help]',
  '',
  'Options:',
  '  --port <n>   Port to listen on. Overrides PORT. Default: 4178.',
  '  --help       Show this help and exit.',
  '',
  'Environment:',
  '  CURSER_SERVER_TOKEN   (required) Bearer token for the API. Never printed.',
  '  CURSER_WORKSPACE_ROOT (default: cwd) Root served by /api/files.',
  '  CURSER_PROVIDER       ollama | openai-compatible | anthropic (default ollama).',
  '  CURSER_BASE_URL       Provider base URL (default http://127.0.0.1:11434).',
  '  CURSER_MODEL          Model name (default llama3.2).',
  '  CURSER_MAX_OUTPUT_TOKENS  Max completion tokens (default 512).',
  '  CURSER_READONLY       true | false (default true).',
  '  CURSER_API_KEY        Provider API key (openai-compatible / anthropic).',
  '                        Read from the environment only; never logged.',
  '  CURSER_BIND           Bind address (default 127.0.0.1).',
  '                        Set to 0.0.0.0 to expose the server to the network.',
  '  PORT                  Port to listen on (default 4178). Overridden by --port.',
  '',
  'Routes:',
  '  GET  /          Minimal self-contained HTML page (token kept in sessionStorage).',
  '  GET  /healthz   {"status":"ok"} — no auth.',
  '  POST /api/ask   Bearer auth; body {"prompt":"..."} -> {text, elapsedMs, estimatedTokens}.',
  '  GET  /api/files Bearer auth; relative posix paths under the workspace root.',
  '',
  'Exit codes:',
  '  0  clean shutdown (signal or --help)',
  '  1  fatal runtime error (e.g. bind failure)',
  '  2  usage error (unknown flag, invalid --port value)',
  '  3  configuration error (missing CURSER_SERVER_TOKEN or invalid env)',
].join('\n');

interface ParsedArgs {
  readonly port: number | null;
  readonly help: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let port: number | null = null;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--port') {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new UsageError('--port requires a value');
      }
      port = parsePort(value);
      index += 1;
      continue;
    }
    if (arg !== undefined && arg.startsWith('--port=')) {
      port = parsePort(arg.slice('--port='.length));
      continue;
    }
    throw new UsageError(`unknown argument: ${arg ?? ''}`);
  }
  return { port, help };
}

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

function parsePort(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > 65535) {
    throw new UsageError(`--port must be an integer between 1 and 65535 (got '${raw}')`);
  }
  return value;
}

function resolvePort(flagPort: number | null, env: NodeJS.ProcessEnv): number {
  if (flagPort !== null) {
    return flagPort;
  }
  const fromEnv = env['PORT'];
  if (fromEnv === undefined || fromEnv.trim() === '') {
    return DEFAULT_PORT;
  }
  return parsePort(fromEnv.trim());
}

async function main(): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`usage error: ${error.message}\n`);
      return EXIT_USAGE;
    }
    throw error;
  }

  if (args.help) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return EXIT_OK;
  }

  let config;
  try {
    config = loadConfig({ env: process.env });
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`configuration error: ${error.message}\n`);
      return EXIT_CONFIG;
    }
    throw error;
  }

  let port: number;
  try {
    port = resolvePort(args.port, process.env);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`usage error: ${error.message}\n`);
      return EXIT_USAGE;
    }
    throw error;
  }

  const server = createCurserServer({
    config,
    logger: message => process.stdout.write(`${message}\n`),
  });

  try {
    const address = await listen(server, port, config.bind);
    process.stdout.write(`curser-server listening on ${config.bind}:${address.port}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`fatal: failed to bind ${config.bind}:${port}: ${message}\n`);
    return EXIT_FATAL;
  }

  return await new Promise<number>(resolvePromise => {
    const shutdown = (): void => {
      server.close(() => resolvePromise(EXIT_OK));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

try {
  const code = await main();
  process.exit(code);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fatal: ${message}\n`);
  process.exit(EXIT_FATAL);
}
