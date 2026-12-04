#!/usr/bin/env bash
# Release validation for the given semver version ($1).
# All output goes to stdout with clear PASS/FAIL lines.
# Exits 1 if any check fails; a WARN for current branch == main never fails.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT" || { echo "FAIL: cannot read repository root $REPO_ROOT"; echo "RELEASE VALIDATION: FAIL"; exit 1; }

failures=0
pass()     { echo "PASS: $*"; }
fail_line() { echo "FAIL: $*"; failures=$((failures + 1)); }
warn()     { echo "WARN: $*"; }

INPUT="${1:-}"

echo "== release-validate =="

# ---------------------------------------------------------------------------
# 1. Strict semantic version check for $1.
#    Official semver grammar (https://semver.org): no leading zeros in numeric
#    identifiers, no leading 'v', no empty string. Build metadata is allowed.
# ---------------------------------------------------------------------------
echo "-- version input"

if [ -z "$INPUT" ]; then
  fail_line "missing version argument (usage: release-validate.sh <semver>)"
else
  if [ "$INPUT" = "main" ]; then
    fail_line "'main' is not a valid tag target name; pass a semver string like 1.2.3"
  fi
  if [[ "$INPUT" == v* ]]; then
    fail_line "version must not carry a leading 'v' (tag prefix is added by automation): $INPUT"
  fi
  SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?(\+((0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?$'
  if printf '%s' "$INPUT" | grep -E "$SEMVER_RE" >/dev/null; then
    pass "version '$INPUT' is strict semver"
  else
    fail_line "version '$INPUT' is not strict semver (expected MAJOR.MINOR.PATCH with optional -prerelease and +build)"
  fi
fi

# ---------------------------------------------------------------------------
# 2. Last reachable tag matching v* (or none).
# ---------------------------------------------------------------------------
echo "-- existing tags"

LAST_TAG="$(git describe --tags --match 'v*' 2>/dev/null || true)"
if [ -n "$LAST_TAG" ]; then
  echo "last tag: $LAST_TAG"
else
  echo "last tag: none"
fi

# ---------------------------------------------------------------------------
# 3. Required governance files must exist.
# ---------------------------------------------------------------------------
echo "-- required files"

for required in LICENSE NOTICE README.md CONTRIBUTING.md; do
  if [ -f "$required" ]; then
    pass "$required exists"
  else
    fail_line "$required is missing from the repository root"
  fi
done

# ---------------------------------------------------------------------------
# 4. No .env files may be committed.
# ---------------------------------------------------------------------------
echo "-- committed .env files"

ENV_FILES="$(git ls-files | grep -E '(^|/)\.env($|\.)' || true)"
if [ -n "$ENV_FILES" ]; then
  while IFS= read -r env_file; do
    [ -z "$env_file" ] && continue
    fail_line ".env-style file committed: $env_file"
  done <<< "$ENV_FILES"
else
  pass "no .env files are committed"
fi

# ---------------------------------------------------------------------------
# 5. packages/ai-core/package.json must declare private=true. Any future
#    publish is intentional (manuel npm publish), never implicit in CI.
# ---------------------------------------------------------------------------
echo "-- packages/ai-core private flag"

if [ ! -f packages/ai-core/package.json ]; then
  fail_line "packages/ai-core/package.json not found"
else
  if node -e "const p=require('./packages/ai-core/package.json'); process.exit(p.private===true?0:1);"; then
    pass "packages/ai-core/package.json private=true"
  else
    fail_line "packages/ai-core/package.json private is not true; refusing any accidental publish"
  fi
fi

# ---------------------------------------------------------------------------
# 6. Current branch in this local clone must not be main (warning only).
# ---------------------------------------------------------------------------
echo "-- current branch"

BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
if [ "$BRANCH" = "main" ]; then
  warn "current branch is 'main'; releases are normally cut from a release or chore/feat branch"
else
  pass "current branch is '$BRANCH' (not main)"
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
echo "== release-validate summary =="
if [ "$failures" -ne 0 ]; then
  echo "RELEASE VALIDATION: FAIL ($failures failure(s))"
  exit 1
fi
echo "RELEASE VALIDATION: PASS"
exit 0
