# Curser

<p align="center">
  <img src="assets/logo-full.png" alt="Curser — cursed purple prism emblem beside the Curser wordmark" width="640">
</p>

Curser is an open-source, self-hostable AI IDE for people who want a local-first, no-account alternative to hosted AI editors. It is an independent project and is not affiliated with, endorsed by, or connected to Cursor, Anysphere, Microsoft, or GitHub.

**Status: pre-alpha. Nothing here is stable yet.** AI harness and terminal/server shells are implemented and CI-green; the forked-editor binding (editor core) is not merged yet. No releases, tags, or packages are published; GitHub Actions produce only artifacts and summaries.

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
assets/                 Curser logo assets: `logo-full.png` (emblem + wordmark), `logo-mark.png` (emblem only, cropped from `logo-full.png`), `logo-mark-transparent.png` (emblem with background keyed to alpha), `logo-emblem.png` (standalone 1254×1254 emblem render)
```

## Run the shells

```bash
npm --prefix packages/ai-core run check
npm --prefix packages/curser-studio run check
npm --prefix packages/curser-server run check
# Studio:
npm run studio -- <workspaceRoot> [--provider ollama|openai|anthropic]
# Server:
CURSER_SERVER_TOKEN=<token> npm --prefix packages/curser-server start
```

Studio commands include `:checkpoint` (metadata-only list) and `:undo [checkpoint-id]`.
`:apply` creates a checkpoint of the target file before writing; `:undo` restores the
pre-apply bytes when the file still matches the bytes the reviewed apply produced. If
the file was touched after apply, `:undo` fails closed and no files are written.

`:ask` and `:agent` in the Studio resolve `@file:`/`@search:` mentions against the
workspace before contacting a provider. `@search:` runs the workspace search
(case-insensitive substring, skipping `node_modules`/`.git`/`.curser`, max 20 matches);
matched files are included as capped, redacted context blocks. `@search:` therefore
injects **redacted workspace content into prompts** — read SECURITY.md before pointing
the assistant at sensitive trees.

## Contributing

See `CONTRIBUTING.md`. By contributing you agree to the Developer Certificate of Origin (DCO) `Signed-off-by` process described there.

## Trademarks and nominative references

"Curser" is under consideration and not yet cleared in all jurisdictions; do not ship public branding until that is resolved. References to other products are nominative only. See `TRADEMARK.md`.

## License

Apache-2.0 for original code, unless a specific inherited portion states otherwise. See `NOTICE` for third-party attributions.
