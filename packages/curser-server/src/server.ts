/**
 * HTTP server for @developmentcats/curser-server.
 *
 * Routes:
 *   GET  /            minimal self-contained HTML page (no external assets)
 *   GET  /healthz     200 {"status":"ok"} — no auth
 *   POST /api/ask     Bearer auth; {prompt} -> {text, elapsedMs, estimatedTokens}
 *   GET  /api/files   Bearer auth; relative posix paths under the workspace root
 *
 * Tokens are never written to logs. Provider errors are redacted before
 * being returned to the client.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { redactSecrets } from '../../ai-core/src/redact.ts';
import type { ChatRequest } from '../../ai-core/src/gateway.ts';
import { extractBearer, verifyToken } from './auth.ts';
import type { ServerConfig } from './types.ts';
import { createProviderAdapter, type AdapterOptions } from './provider.ts';
import { listWorkspaceFiles } from './workspace.ts';

export interface CurserServerOptions extends AdapterOptions {
  readonly config: ServerConfig;
  readonly now?: (() => number) | undefined;
  readonly logger?: ((message: string) => void) | undefined;
}

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end(html);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejectPromise(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectPromise);
  });
}

function isAuthorized(req: IncomingMessage, config: ServerConfig): boolean {
  const presented = extractBearer(req.headers['authorization']);
  if (presented === null) {
    return false;
  }
  return verifyToken(presented, config.token);
}

function logLine(logger: (message: string) => void, method: string, path: string, status: number): void {
  logger(`${method} ${path} -> ${status}`);
}

export function createCurserServer(options: CurserServerOptions): Server {
  const { config } = options;
  const logger = options.logger ?? (() => {});
  const now = options.now ?? (() => Date.now());

  const server = createServer((req, res) => {
    void handle(req, res).catch(error => {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      logger(`unhandled error: ${message}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal error' });
      } else {
        res.end();
      }
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (method === 'GET' && path === '/healthz') {
      sendJson(res, 200, { status: 'ok' });
      logLine(logger, method, path, 200);
      return;
    }

    if (method === 'GET' && path === '/') {
      sendHtml(res, INDEX_HTML);
      logLine(logger, method, path, 200);
      return;
    }

    if (path === '/api/ask' && method === 'POST') {
      if (!isAuthorized(req, config)) {
        sendJson(res, 401, { error: 'unauthorized' });
        logLine(logger, method, path, 401);
        return;
      }
      let rawBody: string;
      try {
        rawBody = await readBody(req);
      } catch {
        sendJson(res, 400, { error: 'request body too large' });
        logLine(logger, method, path, 400);
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, { error: 'invalid JSON body' });
        logLine(logger, method, path, 400);
        return;
      }
      const prompt =
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)['prompt']
          : undefined;
      if (typeof prompt !== 'string' || prompt.trim() === '') {
        sendJson(res, 400, { error: 'missing prompt' });
        logLine(logger, method, path, 400);
        return;
      }

      const adapter = createProviderAdapter(config, {
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
      });
      const redactedPrompt = redactSecrets(prompt);
      const request: ChatRequest = {
        model: config.model,
        messages: [{ role: 'user', content: redactedPrompt }],
        maxOutputTokens: config.maxOutputTokens,
        temperature: 0,
      };
      const started = now();
      try {
        const response = await adapter.complete(request);
        const elapsedMs = Math.max(0, now() - started);
        const text = redactSecrets(response.text);
        const estimatedTokens = Math.max(1, Math.ceil((redactedPrompt.length + text.length) / 4));
        sendJson(res, 200, { text, elapsedMs, estimatedTokens });
        logLine(logger, method, path, 200);
      } catch (error) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        logger(`provider error: ${message}`);
        sendJson(res, 500, { error: `provider error: ${message}` });
        logLine(logger, method, path, 500);
      }
      return;
    }

    if (path === '/api/files' && method === 'GET') {
      if (!isAuthorized(req, config)) {
        sendJson(res, 401, { error: 'unauthorized' });
        logLine(logger, method, path, 401);
        return;
      }
      const result = await listWorkspaceFiles(config.workspaceRoot);
      sendJson(res, 200, { files: result.files, truncated: result.truncated });
      logLine(logger, method, path, 200);
      return;
    }

    sendJson(res, 404, { error: 'not found' });
    logLine(logger, method, path, 404);
  }

  return server;
}

/** Starts listening; port 0 selects an ephemeral port. */
export function listen(server: Server, port: number, host: string): Promise<AddressInfo> {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, host, () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        rejectPromise(new Error('failed to determine listening address'));
        return;
      }
      resolvePromise(address);
    });
  });
}

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Curser Server</title>
<style>
body{font-family:system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;background:#0f1115;color:#e6e6e6}
h1{font-size:1.25rem}label{display:block;margin:.75rem 0 .25rem;font-size:.85rem;color:#9aa4b2}
input,textarea,button{font:inherit;color:inherit;background:#1a1d24;border:1px solid #2c313c;border-radius:6px;padding:.45rem .6rem;width:100%;box-sizing:border-box}
button{width:auto;cursor:pointer;margin-right:.5rem}button:hover{border-color:#4b5568}
pre{background:#14161c;border:1px solid #2c313c;border-radius:6px;padding:.75rem;white-space:pre-wrap;word-break:break-word;max-height:24rem;overflow:auto}
small{color:#9aa4b2}
</style>
</head>
<body>
<h1>Curser Server</h1>
<small>Self-hosted AI IDE API. Token is kept in sessionStorage only and is never sent anywhere except this server.</small>
<label for="token">API token</label>
<input id="token" type="password" autocomplete="off" spellcheck="false" placeholder="CURSER_SERVER_TOKEN">
<label for="prompt">Prompt</label>
<textarea id="prompt" rows="4" placeholder="Ask something, or type :status / :ls"></textarea>
<p><button id="send" type="button">Send</button><button id="status" type="button">:status</button><button id="ls" type="button">:ls</button></p>
<pre id="out">ready</pre>
<script>
(function () {
  'use strict';
  var tokenInput = document.getElementById('token');
  var promptInput = document.getElementById('prompt');
  var out = document.getElementById('out');
  var stored = null;
  try { stored = window.sessionStorage.getItem('curser-token'); } catch (e) { stored = null; }
  if (stored) { tokenInput.value = stored; }
  tokenInput.addEventListener('input', function () {
    try { window.sessionStorage.setItem('curser-token', tokenInput.value); } catch (e) { /* session-only */ }
  });
  function show(text) { out.textContent = text; }
  function authHeaders() {
    var t = tokenInput.value.trim();
    return t ? { 'authorization': 'Bearer ' + t, 'content-type': 'application/json' } : { 'content-type': 'application/json' };
  }
  function runHealth() {
    fetch('/healthz').then(function (r) { return r.json(); }).then(function (j) {
      show('status: ' + (j && j.status ? j.status : 'unknown'));
    }).catch(function (err) { show('status error: ' + err); });
  }
  function runLs() {
    fetch('/api/files', { headers: authHeaders() }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); }).then(function (res) {
      if (!res.ok) { show('files error: ' + ((res.j && res.j.error) || res.ok)); return; }
      var lines = (res.j.files || []).join('\\n');
      show((res.j.truncated ? '(truncated to 500 entries)\\n' : '') + (lines || '(no files)'));
    }).catch(function (err) { show('files error: ' + err); });
  }
  function runAsk(prompt) {
    fetch('/api/ask', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ prompt: prompt }) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok) { show('ask error: ' + ((res.j && res.j.error) || 'request failed')); return; }
        show(res.j.text + '\\n\\n' + res.j.elapsedMs + ' ms · ~' + res.j.estimatedTokens + ' tokens');
      }).catch(function (err) { show('ask error: ' + err); });
  }
  document.getElementById('status').addEventListener('click', runHealth);
  document.getElementById('ls').addEventListener('click', runLs);
  document.getElementById('send').addEventListener('click', function () {
    var value = promptInput.value.trim();
    if (value === ':status') { runHealth(); return; }
    if (value === ':ls') { runLs(); return; }
    if (!value) { show('enter a prompt, :status or :ls'); return; }
    runAsk(value);
  });
})();
</script>
</body>
</html>
`;
