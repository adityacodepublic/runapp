# app-launcher — Project Context

## What It Does

Launches a Node.js/Bun app by:

1. Starting background commands (e.g. `pnpm dev`) and waiting for ports
2. Opening the app in a Chromium browser in `--app=` mode (no browser chrome)
3. Monitoring the browser process tree — shuts everything down when browser closes

Also creates a native double-click shortcut via `--create-app` flag so the app can be launched from the desktop without a terminal.

---

## Source Structure

```
src/
  index.ts               — launchApp() entry point, --create-app CLI handler
  lib/
    shortcut.ts          — cross-platform shortcut creation
    wsl.ts               — WSL detection, wslpath conversion, Windows temp dir
    browser-detector.ts  — finds installed Chromium browsers on all platforms
    process-manager.ts   — spawns/kills commands, port checking
    single-instance.ts   — mutex-based single-instance guard
    cdp-monitor.ts       — CDP WebSocket monitor (detects browser close)
    notify.ts            — cross-platform OS notifications
    ico-parser.ts        — pure-JS .ico → .png extractor (zero deps)
```

---

## Shortcut Creation (`src/lib/shortcut.ts`)

`createShortcut({ name, scriptPath, icon?, runtime? })` — called by `--create-app`.

### Dispatcher logic

| Platform     | Script location                   | Behavior                                                  |
| ------------ | --------------------------------- | --------------------------------------------------------- |
| `win32`      | `D:\...`                          | `createWindowsShortcut()`                                 |
| `win32`      | `\\wsl.localhost\Ubuntu\home\...` | Error → "run from WSL"                                    |
| `win32`      | `/home/...` (Linux path)          | Error → "run from WSL"                                    |
| WSL          | `/mnt/d/...` (Windows FS)         | Error → "run from PowerShell: `node D:\... --create-app`" |
| WSL          | `/home/...` (WSL FS)              | `createWSLShortcut()`                                     |
| `darwin`     | any                               | `createMacOSShortcut()`                                   |
| native Linux | any                               | `createLinuxShortcut()`                                   |

### Per-platform output files

**Windows** — `.vbs` + `.lnk`

- `.vbs`: `WScript.Shell.Run "runtime" "script"` (window=0, hidden)
- `.lnk`: points `wscript.exe` at the `.vbs` via PowerShell COM

**WSL** — `.sh` + `.vbs` + `.lnk`

- `.sh`: `#!/bin/bash`, prepends `dirname(runtime)` to `PATH`, `cd scriptDir`, `exec runtime script`
- `.vbs`: `wsl.exe -e "<name>.sh"` (no shell init — bypasses nvm/fnm/zinit lazy-loading entirely)
- `.lnk`: same Windows shortcut mechanism as above
- Why `.sh`? `wsl.exe -- zsh -lc "cmd"` silently fails for users with lazy-loaded plugins (e.g. `zinit wait lucid` for nvm — the deferred hook never fires without a real TTY). Using `wsl.exe -e script.sh` + absolute paths from `process.execPath` sidesteps all shell init.

**macOS** — `.app` bundle

- `Contents/MacOS/<name>`: shell script, `exec runtime script`
- `Contents/Info.plist`: `LSUIElement=true` (no Dock icon)
- Optional `.icns` converted from `.ico` via `sips` + `iconutil`

**Linux** — `.desktop` file

- `Exec="runtime" "script"`, `Terminal=false`
- PNG extracted from `.ico` via `ico-parser.ts`

---

## Key Design Decisions

- **Zero runtime dependencies** in shortcut.ts — only Node built-ins
- **`process.execPath`** is the default runtime — captures the exact binary that ran `--create-app`, so nvm/fnm/volta version is frozen at creation time (stable, intentional)
- **WSL PATH prepend** via `dirname(process.execPath)` — makes `pnpm`, `npx`, etc. available to child processes without any version manager loading
- **PS1 temp file** for `.lnk` creation from WSL — avoids bash stripping `$` signs from inline PowerShell `-Command` strings

---

## WSL Utilities (`src/lib/wsl.ts`)

- `isWSL()` — reads `/proc/version`, cached
- `toWindowsPath(wslPath)` — calls `wslpath -w`
- `getWindowsTempDir()` — resolves Windows `%TEMP%` via `cmd.exe`, needed to write PS1 temp file from WSL
