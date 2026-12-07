# Security policy

## Reporting a vulnerability

Do **not** open a public issue for a security vulnerability in Curser.

Report privately via GitHub Security Advisories on `DevelopmentCats/curser` ("Report a vulnerability" on the Security tab) or via the private contact listed in repository metadata. Include:

1. A description of the vulnerability and its impact
2. Steps to reproduce or a proof of concept
3. Affected versions or commit ranges
4. Any suggested mitigation

We will acknowledge within 7 days and aim to triage within 14. Please allow reasonable time for a fix before public disclosure.

## Scope

Curser is a pre-alpha open-source AI IDE project. Security issues that are in scope:

- Prompt injection causing unintended tool use or file writes
- Approval/permission bypass for agent write or execute tools
- Secret or credential leakage into logs, context, network calls, or files (redaction failures in `packages/ai-core`)
- Path traversal or symlink escape when writing files
- Supply-chain risks: compromised dependencies or build scripts
- Symlink escape when writing files (checkpoint rollback, IDE writeFile, reviewed `:apply`) — writes confined to the workspace via realpath containment
- Vulnerabilities in the self-hostable/server deployment surface
- Audit evidence integrity: the per-run `.curser/audit.jsonl` is a local, append-style log of redacted decisions and tool calls; it is not a tamper-evident chain. Treat it as operational telemetry, not as legal proof of authorization.

Out of scope (for now): social engineering, physical security, third-party model provider vulnerabilities (report those to the provider), and denial-of-service against external APIs you operate yourself.

## Handling of secrets

- Curser must never log API keys, tokens, `.env` values, private endpoints, or personally identifiable information.
- CI must not contain real credentials. Integration tests use recorded fixtures and mock servers only.
- If you accidentally commit a secret, rotate it first, then remove it from history as a separate cleanup task.
