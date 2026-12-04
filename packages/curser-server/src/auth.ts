/**
 * Bearer-token authentication for the HTTP API.
 *
 * Comparison is performed on SHA-256 hashes of the presented and expected
 * tokens via timingSafeEqual, so neither length nor content leaks through
 * early-exit comparisons. Tokens are never logged.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Extracts the bearer credential from an Authorization header value. */
export function extractBearer(header: string | undefined): string | null {
  if (header === undefined) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (match === null) {
    return null;
  }
  const value = match[1]?.trim();
  return value === undefined || value === '' ? null : value;
}

/** Constant-time token comparison (on hashed values). */
export function verifyToken(presented: string, expected: string): boolean {
  const a = hashToken(presented);
  const b = hashToken(expected);
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}
