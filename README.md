# Curser

Curser is an open-source, self-hostable AI IDE for people who want a local-first, no-account alternative to hosted AI editors. It is an independent project and is not affiliated with, endorsed by, or connected to Cursor, Anysphere, Microsoft, or GitHub.

**Status: pre-alpha. Nothing here is stable yet.** AI harness and terminal/server shells are implemented; the forked editor binding (editor core) is not merged yet.

## What we are building toward

- **BYO keys and local models** — OpenAI-compatible endpoints, Anthropic, and local runtimes such as Ollama are first-class. No mandatory cloud account. A `@developmentcats/curser` npm scope is intended for the published artifacts, but nothing is published yet.
- **No telemetry by default** — any diagnostics are opt-in and documented. Never sends your code, prompts, file paths, or secrets unless you explicitly enable it.
- **Permissive license** — new code is licensed under Apache-2.0 (see `LICENSE`, pending final project confirmation).
- **Original AI harness** — provider-agnostic gateway, permission engine, audit log, redaction, and diff/apply flow being built from scratch in `packages/ai-core`. No third-party AI IDE code or proprietary prompts are copied into this repository.

## Non-goals for v0.1

- No FIM-style autocomplete (or only behind a flag), no embeddings index, no MCP client, no autonomous write/exec agent, no hosted backend, no built-in accounts or Settings Sync, no auto-update or telemetry.
- No bundled proprietary model access and no claims of "drop-in replacement" for any other product.

## Repository layout

```
packages/ai-core        Editor-agnostic AI harness (gateway adapters, permission engine, audit log, redaction, diff/apply)
packages/curser-studio  Interactive terminal AI IDE shell (provider chat, git status, reviewed edits)
packages/curser-server  Self-hostable HTTP API server (bearer-authed /api/ask, /api/files, /healthz)
deploy/                 Compose and Helm deploy examples
```

## Run the shells

```bash
npm --prefix packages/ai-core run check
npm --prefix packages/curser-studio run check
npm --prefix packages/curser-server run check
npm run studio   # launches packages/curser-studio/src/main.ts
```

## Contributing

See `CONTRIBUTING.md`. By contributing you agree to the Developer Certificate of Origin (DCO) `Signed-off-by` process described there.

## Trademarks and nominative references

"Curser" is under consideration and not yet cleared in all jurisdictions; do not ship public branding until that is resolved. References to other products are nominative only. See `TRADEMARK.md`.

## License

Apache-2.0 for original code, unless a specific inherited portion states otherwise. See `NOTICE` for third-party attributions.
