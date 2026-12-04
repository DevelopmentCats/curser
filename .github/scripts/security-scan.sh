#!/usr/bin/env bash
# Governance security scan.
# Checks:
#   1. No committed source files match common secret/key patterns (sk-, ghp_,
#      AKIA, BEGIN PRIVATE KEY). Synthetic test fixtures under test/, tests/,
#      fixtures/, mocks/ are ignored. Prints file path and pattern class only,
#      never the secret value itself. Fails if any match is found otherwise.
#   2. packages/ai-core passes `npm run check`.
#   3. CI workflow files under .github/workflows declare a top-level
#      `permissions:` block with contents: read or explicit minimal permissions.
# All output goes to stdout. Exits 1 if any check fails.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT" || { echo "FAIL: cannot read repository root $REPO_ROOT"; exit 1; }

failures=0

echo "== security-scan: $(basename "$REPO_ROOT") =="

# ---------------------------------------------------------------------------
# 1. Secret pattern scan over committed files.
#    Uses grep -rI over the working tree with node_modules and .git excluded,
#    and this script itself excluded. Matches are filtered to files tracked by
#    git so uncommitted scratch files do not fail the gate.
# ---------------------------------------------------------------------------
echo "-- [1/3] secret pattern scan (committed files)"

TRACKED_FILES="$(git ls-files)"

if [ -z "$TRACKED_FILES" ]; then
  echo "FAIL: git ls-files returned no tracked files"
  failures=$((failures + 1))
else
  # Synthetic test fixtures match the scanner by design; only fail on
  # matches outside test/fixture directories.
  scan_pattern() {
    class_name="$1"
    regex="$2"
    count=0
    ignored=0
    while IFS= read -r match; do
      [ -z "$match" ] && continue
      file_path="${match%%:*}"
      file_path="${file_path#./}"
      if ! printf '%s\n' "$TRACKED_FILES" | grep -Fxq -- "$file_path"; then
        continue
      fi
      if [[ "$file_path" =~ (^|/)(test|tests|__fixtures__|fixtures|mocks)(/|$) ]]; then
        ignored=$((ignored + 1))
        continue
      fi
      echo "FAIL: committed file $file_path matches pattern class $class_name"
      count=$((count + 1))
    done < <(grep -rInIE \
                --exclude-dir=node_modules \
                --exclude-dir=.git \
                --exclude='security-scan.sh' \
                -e "$regex" \
                . || true)
    if [ "$count" -eq 0 ]; then
      echo "PASS: no committed source files match pattern class $class_name (ignored synthetic test matches: $ignored)"
    else
      failures=$((failures + count))
    fi
  }

  scan_pattern "OPENAI_STYLE_KEY (sk-)"      'sk-[A-Za-z0-9_-]{8,}'
  scan_pattern "GITHUB_TOKEN (ghp_)"         'ghp_[A-Za-z0-9]{8,}'
  scan_pattern "AWS_ACCESS_KEY_ID (AKIA)"    'AKIA[0-9A-Z]{16}'
  scan_pattern "PRIVATE_KEY (BEGIN PRIVATE KEY)" 'BEGIN PRIVATE KEY'
fi

# ---------------------------------------------------------------------------
# 2. packages/ai-core must pass `npm run check`.
# ---------------------------------------------------------------------------
echo "-- [2/3] packages/ai-core npm run check"

if [ ! -f packages/ai-core/package.json ]; then
  echo "FAIL: packages/ai-core/package.json not found"
  failures=$((failures + 1))
else
  if (cd packages/ai-core && npm run check); then
    echo "PASS: packages/ai-core npm run check succeeded"
  else
    echo "FAIL: packages/ai-core npm run check failed"
    failures=$((failures + 1))
  fi
fi

# ---------------------------------------------------------------------------
# 3. CI workflow files must declare minimal top-level permissions.
#    Allowed without restriction: contents: read, any non-quoted *: read,
#    *: none. security-events: write is allowed (needed by CodeQL upload).
#    Any other write permission is broader than minimal and fails.
# ---------------------------------------------------------------------------
echo "-- [3/3] workflow permissions check (.github/workflows)"

node_perm_check="$(cat <<'NODE'
const fs = require('fs');
const path = require('path');
const dir = '.github/workflows';
let failures = 0;
const files = fs.readdirSync(dir).filter(f => /\.(yml|yaml)$/.test(f));
if (files.length === 0) {
  console.log('FAIL: no workflow files found in .github/workflows');
  process.exit(1);
}
const WRITE_OK = new Set(['security-events']);
for (const f of files) {
  const full = path.join(dir, f);
  const text = fs.readFileSync(full, 'utf8');
  const blockMatch = text.match(/^permissions:[^\S\n]*\n((?:[ \t]+[^\n]*\n?)*)/m);
  const inlineMatch = text.match(/^permissions:[ \t]+(\{[^\n]*\}|[A-Za-z-]+:[ \t]*[A-Za-z]+)[ \t]*$/m);
  let entries = [];
  if (blockMatch) {
    entries = blockMatch[1].split('\n')
      .map(l => l.replace(/#.*$/, '').trim())
      .filter(Boolean);
  } else if (inlineMatch) {
    const raw = inlineMatch[1].trim();
    const inner = raw.startsWith('{') ? raw.slice(1, -1) : raw;
    entries = inner.split(',').map(s => s.trim()).filter(Boolean);
  } else {
    console.log('FAIL: ' + f + ' is missing a top-level permissions: block');
    failures++;
    continue;
  }
  let fileOk = true;
  for (const entry of entries) {
    const m = entry.match(/^([A-Za-z-]+):[ \t]*([A-Za-z]+)$/);
    if (!m) {
      console.log('FAIL: ' + f + ' has unparseable permissions entry: ' + entry);
      fileOk = false;
      failures++;
      continue;
    }
    const key = m[1];
    const value = m[2].toLowerCase();
    if (value === 'read' || value === 'none') continue;
    if (value === 'write' && WRITE_OK.has(key)) continue;
    console.log('FAIL: ' + f + ' permission ' + key + ': ' + value +
      ' is broader than minimal (expected read, none, or security-events: write)');
    fileOk = false;
    failures++;
  }
  if (fileOk) console.log('PASS: ' + f + ' declares minimal permissions');
}
process.exit(failures === 0 ? 0 : 1);
NODE
)"

if node -e "$node_perm_check"; then
  echo "PASS: workflow permissions check succeeded"
else
  echo "FAIL: one or more workflow files are missing or exceed minimal permissions"
  failures=$((failures + 1))
fi

echo "== security-scan summary =="
if [ "$failures" -ne 0 ]; then
  echo "SECURITY SCAN: FAIL ($failures failure(s))"
  exit 1
fi
echo "SECURITY SCAN: PASS"
exit 0
