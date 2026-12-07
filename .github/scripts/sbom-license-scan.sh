#!/usr/bin/env bash
# Governance SBOM + license scan.
# Builds /tmp/curser-sbom.json from the top-level 'packages' maps of the v3
# lockfiles packages/{ai-core,curser-studio,curser-server}/package-lock.json
# (root entry '' skipped), then audits PRODUCTION dependencies (dev:false):
#   - FAIL if a production dependency license is missing (reported as UNKNOWN),
#   - FAIL if it contains one of the disallowed SPDX ids (AGPL/GPL family,
#     BSL-1.0, BUSL-1.1, SSPL-1.0),
#   - PASS if it is on the approved list (MIT, ISC, Apache-2.0, BSD-*,
#     CC0-1.0, 0BSD, Unicode-3.0, BlueOak-1.0.0); anything else is WARN.
# Only the SPDX id is ever printed, never full license text. Output goes to
# stdout with PASS/FAIL lines. Exits 1 if any check fails.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT" || { echo "FAIL: cannot read repository root $REPO_ROOT"; exit 1; }

SBOM_OUT="/tmp/curser-sbom.json"
LOCKFILES=(
  packages/ai-core/package-lock.json
  packages/curser-studio/package-lock.json
  packages/curser-server/package-lock.json
)

echo "== sbom-license-scan =="

# ---------------------------------------------------------------------------
# 0. Lockfiles must exist and be readable before doing any work.
# ---------------------------------------------------------------------------
missing=0
for lf in "${LOCKFILES[@]}"; do
  if [ ! -f "$lf" ]; then
    echo "FAIL: lockfile not found: $lf"
    missing=$((missing + 1))
  fi
done
if [ "$missing" -ne 0 ]; then
  echo "== sbom-license-scan summary =="
  echo "SBOM LICENSE SCAN: FAIL ($missing lockfile(s) unreadable)"
  exit 1
fi

# ---------------------------------------------------------------------------
# 1. Generate the SBOM and audit production licenses.
#    The node program prints the full report (never license text, only SPDX
#    ids) and exits non-zero if any production dependency fails the audit.
#    Identical (name, version, license, dev) entries appearing in more than
#    one lockfile are deduplicated; entries are ordered by name, then version.
# ---------------------------------------------------------------------------
echo "-- [1/1] SBOM generation and production license audit"

GENERATED_AT="$(node -e "process.stdout.write(new Date().toISOString())")"
if [ -z "$GENERATED_AT" ]; then
  echo "FAIL: unable to compute UTC timestamp"
  echo "== sbom-license-scan summary =="
  echo "SBOM LICENSE SCAN: FAIL"
  exit 1
fi

node - "$SBOM_OUT" "$GENERATED_AT" "${LOCKFILES[@]}" <<'NODE'
const fs = require('fs');
const outPath = process.argv[2];
const generatedAt = process.argv[3];
const lockfiles = process.argv.slice(4);

const DENY_SPDX = [
  'AGPL-1.0-only', 'AGPL-3.0-only',
  'GPL-2.0-only', 'GPL-3.0-only',
  'GPL-2.0-or-later', 'GPL-3.0-or-later',
  'BSL-1.0', 'BUSL-1.1', 'SSPL-1.0',
];
const APPROVED_SPDX = [
  'MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause',
  'CC0-1.0', '0BSD', 'Unicode-3.0', 'BlueOak-1.0.0',
];

let failures = 0;
const seen = new Map(); // dedupe key -> entry

for (const lf of lockfiles) {
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(lf, 'utf8'));
  } catch (err) {
    console.log('FAIL: unable to parse lockfile ' + lf);
    failures++;
    continue;
  }
  const pkgs = lock && typeof lock === 'object' ? lock.packages : null;
  if (!pkgs || typeof pkgs !== 'object') {
    console.log('FAIL: lockfile ' + lf + ' has no top-level packages map');
    failures++;
    continue;
  }
  for (const key of Object.keys(pkgs)) {
    if (key === '') continue; // skip root package
    const info = pkgs[key] || {};
    const idx = key.lastIndexOf('node_modules/');
    const name = idx >= 0 ? key.slice(idx + 'node_modules/'.length) : key;
    const version = typeof info.version === 'string' && info.version.trim()
      ? info.version.trim()
      : 'UNKNOWN';
    const rawLicense = typeof info.license === 'string' ? info.license.trim() : '';
    const license = rawLicense ? rawLicense : 'UNKNOWN';
    const dev = info.dev === true;
    const dedupeKey = name + '\n' + version + '\n' + license + '\n' + dev;
    if (!seen.has(dedupeKey)) {
      seen.set(dedupeKey, { name, version, license, dev });
    }
  }
}

const packages = [...seen.values()].sort((a, b) =>
  a.name.localeCompare(b.name) ||
  a.version.localeCompare(b.version) ||
  a.license.localeCompare(b.license) ||
  Number(a.dev) - Number(b.dev));

const byLicenseAll = {};
for (const p of packages) byLicenseAll[p.license] = (byLicenseAll[p.license] || 0) + 1;

const sbom = {
  generatedAt,
  packages,
  summary: { total: packages.length, byLicense: byLicenseAll },
};

try {
  fs.writeFileSync(outPath, JSON.stringify(sbom, null, 2) + '\n');
  console.log('PASS: wrote SBOM to ' + outPath + ' (' + packages.length + ' package(s))');
} catch (err) {
  console.log('FAIL: unable to write SBOM to ' + outPath);
  failures++;
}

// ---------------------------------------------------------------------------
// Production audit (dev:false only).
// ---------------------------------------------------------------------------
const production = packages.filter(p => !p.dev);
const prodByLicense = {};
for (const p of production) prodByLicense[p.license] = (prodByLicense[p.license] || 0) + 1;

console.log('production packages: ' + production.length);
console.log('production license distribution (count desc):');
const distEntries = Object.entries(prodByLicense)
  .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
if (distEntries.length === 0) {
  console.log('  (none)');
} else {
  for (const [id, count] of distEntries) console.log('  ' + id + ': ' + count);
}

const approvedSeen = new Set();
const warnSeen = new Set();

for (const p of production) {
  if (p.license === 'UNKNOWN') {
    console.log('FAIL: ' + p.name + ' production dependency license is missing');
    failures++;
    continue;
  }
  const denied = DENY_SPDX.find(id => p.license.includes(id));
  if (denied) {
    console.log('FAIL: ' + p.name + ' production dependency license ' + denied + ' is not allowed');
    failures++;
    continue;
  }
  const approved = APPROVED_SPDX.find(id => p.license.includes(id));
  if (approved) {
    approvedSeen.add(approved);
  } else {
    console.log('WARN: ' + p.name + ' production dependency license ' + p.license + ' is not on the approved list');
    warnSeen.add(p.license);
  }
}

console.log('approved list: ' + (approvedSeen.size ? [...approvedSeen].sort().join(', ') : '(none observed)'));
console.log('WARN list: ' + (warnSeen.size ? [...warnSeen].sort().join(', ') : '(none)'));

process.exit(failures === 0 ? 0 : 1);
NODE
audit_status=$?

# ---------------------------------------------------------------------------
# 2. License distribution, printed via node with entries sorted by count desc.
# ---------------------------------------------------------------------------
if [ -f "$SBOM_OUT" ]; then
  node -e "
    const d = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'));
    const sorted = Object.entries(d.summary.byLicense)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    console.log('sbom summary: total=' + d.summary.total + ' byLicense (count desc):');
    for (const [id, count] of sorted) console.log('  ' + id + ': ' + count);
  " "$SBOM_OUT" || echo "WARN: unable to print SBOM distribution"
fi

echo "== sbom-license-scan summary =="
if [ "$audit_status" -ne 0 ]; then
  echo "SBOM LICENSE SCAN: FAIL"
  exit 1
fi
echo "SBOM LICENSE SCAN: PASS"
exit 0
