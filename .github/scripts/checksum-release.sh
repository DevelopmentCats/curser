#!/usr/bin/env bash
# Build a deterministic release artifact from the tracked tree.
#   $1 = semver version WITHOUT leading v (strict, e.g. 1.2.3, 1.2.3-rc.1)
#   $2 = channel (preview|alpha|beta|rc)
# Creates /tmp/curser-release-artifacts/curser-<version>-<channel>.tar via
# `git archive --format=tar HEAD` (tracked files only; node_modules and .git
# are never included) and a SHA256SUMS file alongside it. Deterministic for
# a given commit: git archive embeds the commit timestamp, so the hash does
# not change when re-run on the same HEAD, but WILL differ across commits.
# All output goes to stdout with clear PASS/FAIL lines. Exit 1 on failure.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT" || { echo "FAIL: cannot read repository root $REPO_ROOT"; exit 1; }

ARTIFACT_DIR="/tmp/curser-release-artifacts"
INPUT="${1:-}"
CHANNEL="${2:-}"

echo "== checksum-release =="

# ---------------------------------------------------------------------------
# Input validation
# ---------------------------------------------------------------------------
if [ -z "$INPUT" ]; then
  echo "FAIL: missing semver argument (usage: checksum-release.sh <semver> <channel>)"
  exit 1
fi
SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?(\+((0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?$'
if ! printf '%s' "$INPUT" | grep -E "$SEMVER_RE" >/dev/null; then
  echo "FAIL: version '$INPUT' is not strict semver (expected MAJOR.MINOR.PATCH with optional -prerelease and +build, no leading v)"
  exit 1
fi
case "$CHANNEL" in
  preview|alpha|beta|rc) ;;
  *)
    echo "FAIL: channel '$CHANNEL' is not one of preview|alpha|beta|rc"
    exit 1
    ;;
esac

# ---------------------------------------------------------------------------
# Artifact assembly (tracked files only)
# ---------------------------------------------------------------------------
ARTIFACT_NAME="curser-${INPUT}-${CHANNEL}.tar"
ARTIFACT_PATH="${ARTIFACT_DIR}/${ARTIFACT_NAME}"
SUMS_PATH="${ARTIFACT_DIR}/SHA256SUMS"

if ! mkdir -p "$ARTIFACT_DIR"; then
  echo "FAIL: cannot create artifact directory $ARTIFACT_DIR"
  exit 1
fi
rm -f "$ARTIFACT_PATH" "$SUMS_PATH"

echo "Building $ARTIFACT_PATH from git archive HEAD (tracked files only)"
if ! git archive --format=tar -o "$ARTIFACT_PATH" HEAD; then
  echo "FAIL: git archive failed for HEAD"
  rm -f "$ARTIFACT_PATH"
  exit 1
fi
if ! tar -tf "$ARTIFACT_PATH" >/dev/null 2>&1; then
  echo "FAIL: artifact $ARTIFACT_PATH failed tar integrity listing"
  rm -f "$ARTIFACT_PATH"
  exit 1
fi
if tar -tf "$ARTIFACT_PATH" | grep -E '(^|/)node_modules(/|$)|(^|/)\.git(/|$)' >/dev/null; then
  echo "FAIL: artifact unexpectedly contains node_modules or .git entries"
  rm -f "$ARTIFACT_PATH"
  exit 1
fi

echo "Writing $SUMS_PATH"
( cd "$ARTIFACT_DIR" && sha256sum "$ARTIFACT_NAME" > SHA256SUMS )
if [ ! -s "$SUMS_PATH" ]; then
  echo "FAIL: SHA256SUMS was not written"
  exit 1
fi

SHA256="$(cd "$ARTIFACT_DIR" && sha256sum "$ARTIFACT_NAME" | awk '{print $1}')"

echo "PASS: artifact path: $ARTIFACT_PATH"
echo "PASS: SHA256SUMS path: $SUMS_PATH"
echo "PASS: sha256: $SHA256  $ARTIFACT_NAME"
exit 0
