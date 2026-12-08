/**
 * Workspace rules loading for Curser Studio prompts.
 *
 * Rules are user-authored instructions the user writes for the assistant.
 * They live at `.curser/rules.md` under the workspace root (a hidden dot
 * directory, consistent with the existing `.curser/config.json` convention).
 * This module reads that fixed path, redacts secret-looking content, caps
 * the text to MAX_RULES_BYTES of UTF-8 at a code-point boundary, and renders
 * a prompt section. It never throws: any internal error results in null.
 */

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { redactSecrets } from '../../ai-core/src/redact.ts';

export const RULES_RELATIVE_PATH = '.curser/rules.md';
export const MAX_RULES_BYTES = 8192;

export interface RulesBundle {
  /** The capped, redacted rules text. */
  readonly text: string;
  readonly path: string; // workspace-relative POSIX path actually read, i.e. '.curser/rules.md'
  readonly truncated: boolean;
  readonly bytes: number; // byte length of `text` as read (after capping), not the original
}

function truncateToBytes(content: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(content, 'utf8');
  if (buffer.length <= maxBytes) {
    return { text: content, truncated: false };
  }
  let boundary = maxBytes;
  // Back off to a UTF-8 code-point boundary so mojibake is never emitted.
  while (boundary > 0 && ((buffer[boundary] ?? 0) & 0xc0) === 0x80) {
    boundary -= 1;
  }
  const text = buffer.subarray(0, boundary).toString('utf8');
  return { text: `${text}… [truncated]`, truncated: true };
}

/**
 * Reads <workspaceRoot>/.curser/rules.md.
 * - Returns null if the file does not exist, is not a regular file, or cannot be read.
 * - Refuses nothing else; the path is fixed and constant.
 * - Content is redacted via redactSecrets and capped to MAX_RULES_BYTES
 *   bytes of UTF-8 at a code-point boundary. Appends '… [truncated]' when
 *   capped; truncated=true.
 * - Never throws: any internal error results in null.
 */
export async function loadRules(workspaceRoot: string): Promise<RulesBundle | null> {
  try {
    const absolute = join(workspaceRoot, RULES_RELATIVE_PATH);
    const info = await stat(absolute);
    if (!info.isFile()) {
      return null;
    }
    const raw = await readFile(absolute, 'utf8');
    const redacted = redactSecrets(raw);
    const { text, truncated } = truncateToBytes(redacted, MAX_RULES_BYTES);
    return {
      text,
      path: RULES_RELATIVE_PATH,
      truncated,
      bytes: Buffer.byteLength(text, 'utf8'),
    };
  } catch {
    return null;
  }
}

/**
 * Renders the prompt section for rules. Returns an empty string when bundle
 * is null.
 */
export function renderRulesBlock(bundle: RulesBundle | null): string {
  if (bundle === null) {
    return '';
  }
  return `--- rules: ${RULES_RELATIVE_PATH} ---\n${bundle.text}\n--- end rules ---`;
}
