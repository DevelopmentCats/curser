# Curser — Code - OSS editor overlay

Path A overlay for building Curser on top of an upstream `microsoft/vscode`
tag (the Code - OSS build, MIT). This directory pins the upstream reference
and carries the Curser-specific branding and configuration that can't live in
this repo as a full fork.

## Status: overlay applied to scratch, compile clean

The overlay `editor/config/product.json` has been applied to the scratch clone
`~/projects/vscode-src` (tag `1.149.0`, commit
`fd90a6deb021003d28f232fd2199a70348aa3d28`). After `VSCODE_SKIP_NODE_VERSION_CHECK=1
pnpm install --frozen-lockfile`, `pnpm run compile` finished with 0 errors.
`node out/cli.js --help` prints `Curser 1.149.0` (the NLS messages file
`out/nls.messages.json` is absent in the raw sources, which `out/cli.js`
tolerates with a startup warning). A headless server smoke test also passed:
`node out/server-main.js --host 127.0.0.1 --port <port> --without-connection-token
--accept-server-license-terms --telemetry-level off --server-data-dir <tmp>`
logged `Web UI available at http://127.0.0.1:<port>` and served HTTP 200 on
`/`. Electron graphical launch has not been performed (no display in this
environment). The fork has not been pulled into this repo; the patch series stays
pending until the editor binding phase, because the overlay here is a minimal
`product.json` and `curser.desktop` swap, not a source fork.

## Layout

- `config/product.json` — Curser-flavoured `product.json` overlay. Replaces
  the upstream `Code - OSS` metadata with Curser metadata:
  `nameShort/nameLong = "Curser"`, `applicationName = "curser"`,
  `dataFolderName = ".curser"`, `urlProtocol = "curser"`,
  `linuxDesktopName = "com.developmentcats.Curser"`,
  `linuxIconName = "curser"`, `darwinBundleIdentifier = "com.developmentcats.curser"`,
  `extensionsGallery` → Open VSX (`https://open-vsx.org/api`) instead of the
  Microsoft Marketplace, and `builtInExtensions` emptied so no MS-bundled
  extensions ship by default.
- `config/curser.desktop` — Linux desktop entry (name
  `Curser`, `StartupWMClass=curser`, `Icon=curser`).
- `resources/linux/curser.png` — Linux app icon (user-supplied
  `assets/logo-emblem.png`, 1254×1254).
- `resources/server/curser.png` — server-side favicon placeholder, same source.
- `resources/linux/curser-mark.png`,
  `resources/server/curser-mark.png` — cropped emblem mark for in-app icons
  (`assets/logo-mark-transparent.png`).
- `patches/` — reserved for git-apply patch series against the pinned tag.
  Empty until the editor binding exists; do not land speculative patches.

## Applying the overlay (manual, no script yet)

1. Clone `microsoft/vscode` at the pinned tag `1.149.0`.
2. Copy `config/product.json` over `<repo>/product.json`.
3. Copy `resources/linux/curser.png` (or another appropriately sized icon)
   over `<repo>/resources/linux/code.png`; replace `resources/linux/code.desktop`
   and `resources/linux/code.appdata.xml` accordingly.
4. Keep `LICENSE.txt` (MIT) and attribution in `NOTICE`. Do not remove
   Microsoft copyright headers. Do not ship Microsoft or
   `vscode`-branded assets beyond what remains nominative.

## Rules that still apply

- Open VSX only; never the Microsoft marketplace.
- No telemetry by default; remove/ignore upstream telemetry and update
  endpoints in the fork before any public build.
- BYO keys/local models only.
- No MS marks in Curser branding.
