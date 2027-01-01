# runapp

[![npm version](https://img.shields.io/npm/v/%40gitcodepublic%2Frunapp?logo=npm)](https://www.npmjs.com/package/@gitcodepublic/runapp)

Turn small web projects and scripts into **desktop shortcuts and registered apps** — no Electron or Chromium bundled.

`runapp` (`@gitcodepublic/runapp`) reuses a Chromium-based browser already installed on your system, starts your commands, opens a clean window with its own profile, and stops everything when you close it. Use it through the **SDK** (`launchApp`), **Dashboard** (`runapp dashboard`), or **CLI** (`runapp list | status | stop`).


https://github.com/user-attachments/assets/87b975c7-b067-4b26-93d5-eb6a98ee6fac


Walkthrough & overview: [adityacodepublic.github.io/runapp](https://adityacodepublic.github.io/runapp/)

## Features

- **Zero-Electron Window Management**: Reuses your installed Chromium browser (no per-project browser download) for standalone app windows or standard multi-tab windows, with an isolated persistent profile per app by default.
- **Sequential Service Startup**: Boots background services in order, waiting for ports/URLs to become healthy before continuing.
- **Automatic Lifecycle Cleanup**: Monitors browser windows via CDP and automatically stops all background services and child process trees when all managed windows close.
- **Single Instance & Shared Coordination**: Running instances share background services across multiple script launches with the same app name.
- **Native OS Integration (Node & Bun)**: Generate Desktop shortcuts and register apps in Windows Start Menu, macOS Spotlight (`~/Applications`), or Linux App Menus with custom icons — launching with no terminal window. Supports Windows, WSL, macOS, and Linux.
- **Visual Dashboard & CLI**: Self-hosted management GUI (dark/light theme, live PID/port inspector, `~/.runapp/apps` library, cross-platform folder/icon picker, and `package.json` auto-detection) plus CLI tools to inspect and stop running instances.

## Installation

```bash
npm install @gitcodepublic/runapp
```

## Quick Start

```javascript
import { launchApp } from "@gitcodepublic/runapp";

await launchApp({
  name: "MyApp",
  icon: "./assets/icon.svg",

  browser: {
    preferBrowser: "chrome",
    windows: ["http://localhost:3000"],
  },

  commands: [
    {
      command: "node server.js",
      path: "./server",
      portCheck: { url: "http://localhost:3000" },
    },
  ],
});
```

## How It Works

1. **Start Services**: Runs `commands` in order (skipping commands whose `portCheck.url` is already running), polling until each service is ready.
2. **Launch Windows**: Opens `browser.windows` in standalone app mode or browser tab mode.
3. **Monitor Process Tree**: Tracks browser windows and all child processes.
4. **Auto-Cleanup**: When all managed windows close, gracefully shuts down background processes (SIGINT/SIGTERM, killing child process trees).

---

## Configuration Options

| Option | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `name` | string | ✓ | Application name (used for single-instance lock and shortcut naming) |
| `mutexName` | string | | Custom single-instance mutex identifier (auto-derived from `name` if omitted) |
| `mode` | string | | `"window"` (default if windows defined), `"service"`, or `"detached"` |
| `browser` | object | | Browser settings and window configurations (required in `"window"` mode) |
| `commands` | array | | Background services to spawn and monitor |
| `icon` | string | | Path to icon file (`.png`, `.svg`, `.ico`, etc.) for shortcuts and window assets |
| `retry` | object | | Service crash recovery policy (`maxCrashes`, `windowMs`, `restartDelayMs`) |
| `logsDir` | string | | Directory to write stdout/stderr logs (omit to disable logging) |
| `debug` | boolean | | Enable detailed process tree logging (default: `false`) |
| `onReady` | function | | Lifecycle callback invoked when commands are ready and browser connects |
| `onClose` | function | | Lifecycle callback invoked when managed windows close (before shutdown) |
| `onError` | function | | Lifecycle callback invoked on fatal startup or runtime errors |

### Browser Configuration

```javascript
browser: {
  preferBrowser: "chrome",          // "helium" | "chrome" | "edge" | "brave" | "vivaldi" | "opera" | "chromium" | "ungoogled chromium" | "arc"
  executable: "C:\\path\\chrome.exe", // optional path to pinned browser executable
  args: ["--incognito"],           // default CLI flags passed to browser
  profileDir: "./.profile",         // optional; defaults to an isolated persistent profile per app
  windows: [
    "http://localhost:3000",        // string shorthand -> { mode: "app", url: "..." }
    {
      mode: "app",                  // standalone app window without browser UI
      url: "http://localhost:3100",
      preferBrowser: "edge",        // per-window browser override
    },
    {
      mode: "browser",              // standard browser window with tabs
      urls: ["https://github.com", "https://news.ycombinator.com"],
    },
  ],
}
```

- **App Mode (`mode: "app"`)**: Spawns a clean, chromeless application window dedicated to a single URL.
- **Browser Mode (`mode: "browser"`)**: Spawns a standard browser window opening one or more URLs as tabs.

### Command Configuration

```javascript
commands: [
  {
    command: "pnpm dev",           // Shell command string executed via system shell
    // -- OR structured executable:
    // cmd: "node",
    // args: ["server.js"],
    path: "./packages/api",        // Working directory
    env: { PORT: "3000" },         // Custom environment variables
    portCheck: {
      url: "http://localhost:3000",// Runs only if port is free; skips command if already listening
      timeout: 60000,              // Readiness timeout in ms (default: 60000)
    },
  },
]
```

### Crash Recovery & Retry

```javascript
retry: {
  maxCrashes: 10,       // Maximum restarts before giving up (default: 10)
  windowMs: 60000,      // Time window in ms for counting crashes (default: 60000)
  restartDelayMs: 1000, // Delay before restarting a failed process (default: 1000)
}
```

### Lifecycle Callbacks

```javascript
onReady: () => {
  console.log("Services are ready and browser connected!");
},
onClose: async () => {
  // Perform custom cleanup before launcher terminates
},
onError: (error) => {
  console.error("Fatal launcher error:", error);
},
```

### Launch Modes

- **`window`** *(inferred when `browser.windows` is present)*: Keeps running while managed windows are open; terminates when all windows close.
- **`service`** *(inferred when only `commands` are present)*: Keeps background services running until explicitly stopped via CLI or SIGINT.
- **`detached`** *(must be explicit)*: Starts commands and exits immediately without keeping an active runner process.

---

## Desktop Shortcuts & OS Search Registration

Every launcher script powered by `launchApp` automatically supports built-in shortcut and system catalog management:

```bash
# Place clickable shortcuts on your Desktop screen and next to your script:
node your-launcher.js --create-app

# Register app in your OS application catalog for system search (Start Menu / Spotlight):
node your-launcher.js --register-app

# Remove app from your OS application catalog:
node your-launcher.js --unregister-app
```

> **Tip:** You can combine `--create-app --register-app` to create a Desktop shortcut and register in system search simultaneously.

### Target Locations Across Platforms

| Target | Windows / WSL | macOS | Linux |
| :--- | :--- | :--- | :--- |
| **Desktop Screen** (`--create-app`) | `Desktop\<Name>.lnk` | `~/Desktop/<Name>.app` | `~/Desktop/<Name>.desktop` |
| **System Catalog** (`--register-app`) | Start Menu Programs | `~/Applications/<Name>.app` | `~/.local/share/applications/` |

---

## CLI & Management Dashboard

`runapp` provides a command-line interface and built-in management GUI:

```bash
# Run directly via npx without global install:
npx @gitcodepublic/runapp dashboard

# Or install globally:
# npm install -g @gitcodepublic/runapp

# Open the visual GUI management dashboard
runapp dashboard

# Register Dashboard into your OS application catalog (Start Menu / Spotlight)
runapp dashboard --register-app

# Create a Desktop shortcut for the Dashboard
runapp dashboard --create-app

# Remove Dashboard from OS application catalog
runapp dashboard --unregister-app

# Run dashboard in headless web server mode
runapp dashboard --headless

# Inspect and stop running instances
runapp list [--json]
runapp status <name|mutex> [--json]
runapp stop <name|mutex>
```

---

## Browser Auto-Detection

When `browser.executable` is omitted, `runapp` scans the system for installed Chromium browsers:
- **Supported Browsers**: Helium, Google Chrome (Stable/Beta/Dev/Canary), Microsoft Edge (Stable/Beta/Dev), Brave (Stable/Beta/Nightly), Vivaldi, Opera, Opera GX, Arc, Chromium, and Ungoogled Chromium.
- **Platform Native**: Automatically locates standard installs across Windows, WSL, macOS, and Linux without requiring environment configuration.

You can also use the browser detector programmatically:

```javascript
import { detectBrowsers } from "@gitcodepublic/runapp";
// Or subpath import: import { detectBrowsers } from "@gitcodepublic/runapp/lib/browser-detector";

const browsers = await detectBrowsers();
// → [{ name: "Chrome", path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" }, ...]
```

---

## Shared Instance Coordination

When multiple scripts (or subsequent launches) share the same `name`:
1. The first launcher process becomes the owner.
2. Subsequent launches check if required services are already running (matching `portCheck.url`).
3. Any missing services are started by the owner process.
4. New browser windows are opened by the owner process, and the secondary launcher exits immediately.
5. When all windows across all sessions close, the owner process cleans up all background services.

---

## License

MIT

