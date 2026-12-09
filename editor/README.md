# Curser — Code - OSS editor overlay

Path A overlay for building Curser on top of an upstream `microsoft/vscode`
tag (the Code - OSS build, MIT). This directory pins the upstream reference
and carries the Curser-specific branding and configuration that can't live in
this repo as a full fork.

## Status: config overlay applied to scratch, compile clean, headless launch OK

The overlay has been applied to the scratch clone `~/projects/vscode-src`
(tag `1.149.0`, commit `fd90a6deb021003d28f232fd2199a70348aa3d28`) with
`editor/apply.sh <upstream-tree>`. After `VSCODE_SKIP_NODE_VERSION_CHECK=1
pnpm install --frozen-lockfile`, `pnpm run compile` finished with 0 errors.
`node out/cli.js --help` prints `Curser 1.149.0` (the NLS messages file
`out/nls.messages.json` is absent in the raw sources, which `out/cli.js`
tolerates with a startup warning). A headless server smoke test also passed:
`node out/server-main.js --host 127.0.0.1 --port <port> --without-connection-token
--accept-server-license-terms --telemetry-level off --server-data-dir <tmp>`
logged `Web UI available at http://127.0.0.1:<port>` and served HTTP 200 on
`/`. This also worked after the updated overlay was copied in (Telemetry
disabled via `product.json`, Curser-branded desktop/appdata/icon files).
Electron graphical launch has not been performed (no display in this
environment). The fork has not been pulled into this repo; the overlay is a
config and asset swap, not a source fork.

## Layout

- `config/product.json` — Curser-flavoured `product.json` overlay. Replaces
  the upstream `Code - OSS` metadata with Curser metadata:
  `nameShort/nameLong = "Curser"`, `applicationName = "curser"`,
  `dataFolderName = ".curser"`, `urlProtocol = "curser"`,
  `linuxDesktopName = "com.developmentcats.Curser"`,
  `linuxIconName = "curser"`, `darwinBundleIdentifier = "com.developmentcats.curser"`,
  `extensionsGallery` → Open VSX (`https://open-vsx.org/api`) instead of the
  Microsoft Marketplace, `builtInExtensions` emptied, and
  `enableTelemetry: false` so the built product does not send telemetry.
- `config/curser.desktop` — Linux desktop entry (name
  `Curser`, `StartupWMClass=curser`, `Icon=curser`).
- `config/curser.appdata.xml` — Linux AppStream metadata (homepage
  https://github.com/DevelopmentCats/curser).
- `config/curser-workspace.xml` — MIME registration for `.curser-workspace`.
- `resources/linux/curser-url-handler.desktop` — NoDisplay desktop entry
  registering `x-scheme-handler/curser`.
- `resources/linux/curser.png`, `resources/server/curser.png` — Linux app icon /
  server favicon placeholder (user-supplied `assets/logo-emblem.png`, 1254×1254).
- `resources/linux/curser-mark.png`,
  `resources/server/curser-mark.png` — cropped emblem mark for in-app icons
  (`assets/logo-mark-transparent.png`).
- `patches/` — reserved for git-apply patch series against the pinned tag.
  Empty; the overlay only replaces config and assets, it does not modify
  upstream source yet. Do not land speculative patches.
- `apply.sh` — copies the overlay files into an upstream checkout.

## Applying the overlay

Run `editor/apply.sh <path-to-upstream-vscode-tree>` and rebuild. Or manually:

1. Clone `microsoft/vscode` at the pinned tag `1.149.0`.
2. Run `editor/apply.sh` against it. It replaces:
   - `product.json`
   - `resources/linux/code.desktop`
   - `resources/linux/code-url-handler.desktop`
   - `resources/linux/code.appdata.xml`
   - `resources/linux/code-workspace.xml`
   - `resources/linux/code.png`
3. Keep `LICENSE.txt` (MIT) and attribution in `NOTICE`. Do not remove
   Microsoft copyright headers. Do not ship Microsoft or
   `vscode`-branded assets beyond what remains nominative.

## Rules that still apply

- Open VSX only; never the Microsoft marketplace.
- No telemetry by default; `enableTelemetry: false` is set in
  `config/product.json`. Any future fork patch must keep telemetry off.
- BYO keys/local models only.
- No MS marks in Curser branding.
