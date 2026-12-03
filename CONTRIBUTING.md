# Contributing to Curser

Thanks for considering a contribution. Curser is pre-alpha; please read the README before filing substantial changes.

## Ways to help now

- File issues from the templates in `.github/ISSUE_TEMPLATE`.
- Small fixes to `packages/ai-core` or docs are welcome by PR.

## Guidelines

1. **No copying of proprietary work.** Do not paste proprietary code, prompts, UI text, icons, or assets from other products. Reimplement from public documentation and ideas. Open-source code reused under the project license and governance process is fine; record it in `NOTICE`.
2. **Original design preferred.** The AI harness and editor UX should be original. If you adapt an existing open-source pattern, say so in the PR.
3. **Developer Certificate of Origin (DCO).** Every commit must carry a `Signed-off-by: Name <email>` trailer (`git commit -s`). By signing off you certify the DCO 1.1 (https://developercertificate.org/). We do not use a Contributor License Agreement.
4. **Inbound = outbound.** Contributions are licensed under the project license (Apache-2.0 for original code).
5. **No relicensing to non-OSI terms.** The project pledges not to relicense original contributions under non-OSI terms.
6. **AI assistance policy.** If you used an AI tool to draft the change, you are still responsible for it. Do not include proprietary source code belonging to others in prompts you copy output from. Keep commits focused and reviewable.
7. **No secrets.** Never commit keys, tokens, `.env` files, private endpoints, or personal data. Redaction logic lives in `packages/ai-core`.

## Build / test

Prerequisites: Node.js 22+ and npm.

```bash
npm install
npm run check     # typecheck + tests for packages/ai-core
```

## Code standards

- TypeScript strict mode. No `any` without a comment explaining why.
- No imports of editor-specific APIs in `packages/ai-core`; the AI harness is editor-agnostic and sits behind internal interfaces.
- New behavior ships with tests. Gateway adapters must be exercised against recorded fixtures, never live APIs with real keys.

## Commit and PR style

- Keep commits small and self-descriptive; scope tags like `ai-core:` or `docs:` are acceptable.
- PRs should state: what changed, why, and how verified.
- Maintainers may ask for changes to keep the harness editor-agnostic and secret-redacting.

## Reporting security issues

See `SECURITY.md`; do not use public issues for vulnerabilities.
