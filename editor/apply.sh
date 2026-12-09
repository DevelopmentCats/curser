#!/usr/bin/env bash
set -euo pipefail

upstream="${1:-}"
if [[ -z "$upstream" ]]; then
  echo 'Usage: editor/apply.sh <path-to-upstream-vscode-tree>' >&2
  exit 1
fi
if [[ ! -d "$upstream" ]]; then
  echo "apply.sh: $upstream is not a directory" >&2
  exit 1
fi
if [[ ! -f "$upstream/product.json" ]]; then
  echo "apply.sh: $upstream does not look like a microsoft/vscode checkout (missing product.json)" >&2
  exit 1
fi

echo "apply.sh: overlaying Curser config into $upstream"
cp "$(dirname "$0")/config/product.json" "$upstream/product.json"
cp "$(dirname "$0")/resources/linux/curser.desktop" "$upstream/resources/linux/code.desktop"
cp "$(dirname "$0")/resources/linux/curser-url-handler.desktop" "$upstream/resources/linux/code-url-handler.desktop"
cp "$(dirname "$0")/config/curser.appdata.xml" "$upstream/resources/linux/code.appdata.xml"
cp "$(dirname "$0")/config/curser-workspace.xml" "$upstream/resources/linux/code-workspace.xml"
cp "$(dirname "$0")/resources/linux/curser.png" "$upstream/resources/linux/code.png"

echo "apply.sh: done. Copy icons as packages require (resources/linux/code.png -> usr/share/pixmaps/curser.png handled by packaging templates)."
echo "apply.sh: rebuild with \`pnpm run compile\` in the upstream tree."
