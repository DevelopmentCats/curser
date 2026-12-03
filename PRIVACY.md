# Privacy

Curser is built to be self-hostable and local-first.

## Default behavior

- **No telemetry by default.** Curser does not collect usage analytics, crash reports, or logs containing your code or prompts unless you explicitly enable it.
- **No network egress by default** other than calls you initiate to the model providers you configure (BYO keys or local runtimes such as Ollama).
- **Keys and secrets** remain on your machine (SecretStorage or environment references) and are never logged; redaction logic in `packages/ai-core` exists to keep them out of traces.

## What you send to model providers

When you use a configured provider, the prompts and code context you approve are transmitted to that provider's API (or stay on-device if you point at a local runtime). Review your provider's data policy; Curser itself is not a data controller for those calls.

## Diagnostics you opt into

If we later add diagnostics, they must be:

- Off by default
- Documented in this file
- Free of code, prompt, path, and secret content unless you opt in per category
- Removable by disabling the setting, with no residual identifiers

## Self-hosted instances

Operators of a self-hosted Curser server are responsible for their own log retention, access control, and compliance posture. Curser will not phone home to the project maintainers by default.

## Changes

This document changes only through the governance process. Material changes will be called out in release notes.
