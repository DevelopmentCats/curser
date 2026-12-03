/**
 * Redaction helpers for anything that may reach logs, audit trails, diffs,
 * or model context. Patterns are conservative: they over-match rather than
 * under-match, because leaking a key is worse than over-masking text.
 */

const REDACTIONS: Array<{ name: string; pattern: RegExp; replacement: string }> = [
  {
    name: 'openai-style-key',
    pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED:openai-key]',
  },
  {
    name: 'anthropic-style-key',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED:anthropic-key]',
  },
  {
    name: 'github-pat',
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    replacement: '[REDACTED:github-token]',
  },
  {
    name: 'aws-access-key-id',
    pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED:aws-access-key]',
  },
  {
    name: 'bearer-header',
    pattern: /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
    replacement: 'Bearer [REDACTED]',
  },
  {
    name: 'private-key-block',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED:private-key]',
  },
];

/** Returns a copy of `input` with known secret patterns masked. */
export function redactSecrets(input: string): string {
  let out = input;
  for (const { pattern, replacement } of REDACTIONS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Returns true if the input still matches any known secret pattern. */
export function containsSecret(input: string): boolean {
  return REDACTIONS.some(({ pattern }) => {
    pattern.lastIndex = 0;
    return pattern.test(input);
  });
}
