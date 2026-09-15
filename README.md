# runapp

Launch applications with background services and automatic cleanup when all managed app windows close.

## Install

```bash
npm install runapp
```

## Quick Start

```javascript
import { launchApp } from "runapp";

await launchApp({
  name: "MyApp",
  // mode is optional and inferred:
  // browser.windows -> window
  // commands-only   -> service
  // detached must be explicit
  mode: "window",
  browser: {
    preferBrowser: "chrome", // hard error if unsupported or not installed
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

1. **Start commands** sequentially - waits for each port to be ready
2. **Spawn windows** - launches requested `browser.windows` in app or browser mode
3. **Monitor process tree** - tracks browser and all child processes
4. **Auto-cleanup** - stops all services when all managed windows/sessions close
5. **Shared-instance command ensure** - when another launcher with the same `name` starts, it can ask the running instance to start missing services before opening a new window

## Options

| Option      | Type    | Required | Description                                                                                               |
| ----------- | ------- | -------- | --------------------------------------------------------------------------------------------------------- |
| `name`      | string  | ✓        | Application name; scripts with the same `name` share one launcher instance                               |
| `mode`      | string  |          | `window` \/ `service` \/ `detached`; inferred to window/service when omitted                              |
| `browser`   | object  |          | Browser defaults and windows; required only in `window` mode                                               |
| `icon`      | string  |          | Path to icon file (`.png`, `.jpg`, `.jpeg`, `.svg`, `.ico`, `.webp`) used for shortcut assets            |
| `commands`  | array   |          | Background services to start; on duplicate launches, missing commands are ensured by the running instance |
| `retry`     | object  |          | Global retry policy for crashed background services (`maxCrashes`, `windowMs`, `restartDelayMs`)         |
| `logsDir`   | string  |          | Log directory (omit to disable logging)                                                                   |
| `debug`     | boolean |          | Log process tree (default: `false`)                                                                       |

### Browser Options

```javascript
browser: {
  executable: "C:\\Path\\to\\chrome.exe", // optional pinned binary
  preferBrowser: "chrome", // optional preferred browser name
  args: ["--incognito"], // optional default args for all windows
  profileDir: "./.runapp-profile", // optional shared profile dir default
  windows: [
    "http://localhost:3000", // URL shorthand (app mode)
    {
      mode: "app",
      url: "http://localhost:3100",
      preferBrowser: "edge", // override default browser
      args: ["--app=http://localhost:3100"],
      profileDir: "./profiles/admin", // override default profile
    },
    {
      mode: "browser",
      urls: ["https://example.com", "https://news.ycombinator.com"],
      // --new-window is forced for browser mode
    },
  ],
}
```

Window config precedence is: per-window override → `browser` defaults → auto-detected browser.

Window target rules:

- URL string shorthand (`"https://..."`) maps to `{ mode: "app", url: "..." }`
- Object config must provide exactly one of `url` or `urls`
- `mode: "app"` supports exactly one URL
- `mode: "browser"` supports one or many URLs (opened as tabs in one new window)

Lifecycle semantics:

- Launch requests with the same `name` hand off to the first owner process.
- The owner ensures missing `commands`, opens requested `browser.windows`, and keeps running.
- The launcher exits only after all managed sessions/windows are closed.

### Launch Modes

- `window`: browser-owned runtime; auto-stop when all managed windows close
- `service`: no browser required; services run until explicit `runapp stop`
- `detached`: run-and-forget command launch; no owner lock or long-lived runtime

Mode inference:

- `browser.windows` present -> `window`
- no windows + `commands` present -> `service`
- `detached` is never inferred and must be explicit

Validation:

- `mode: "window"` requires `browser.windows.length > 0`
- `mode: "service"` requires `commands.length > 0`
- `mode: "detached"` requires commands and rejects `browser`

## Runtime CLI

Runapp provides a command-line interface for managing instances and launching the visual management dashboard:

```bash
# Launch the management GUI window
runapp dashboard

# Create desktop shortcut & register Dashboard in Windows Start Menu
runapp dashboard --register-app

# Create standalone desktop shortcut only
runapp dashboard --create-app

# Run dashboard web server without spawning a window
runapp dashboard --headless

# Process inspection & lifecycle control
runapp list [--json]
runapp status <name|mutex> [--json]
runapp stop <name|mutex>
```

Target resolution for `status`/`stop`:

- exact `mutexName` match first
- then exact `name` match
- error if ambiguous or not found

### Command Options

```javascript
{
  command: "node server.js", // Single-string command executed via system shell (e.g. "pnpm dev")
  // -- OR use structured form: --
  // cmd: "node",            // Executable (takes precedence over command)
  // args: ["server.js"],    // Arguments
  path: "./server",          // Working directory (relative or absolute)
  env: { PORT: "3000" },    // Extra env vars (string values)
  portCheck: {               // Wait for port
    url: "http://localhost:3000",
    timeout: 60000
  }
}
```

For shared-name multi-script setups, prefer defining `portCheck` on each command. Duplicate launch reconciliation uses `portCheck.url` as the primary command identity (fallback: `path + command/cmd+args + env`).

### Retry Options

```javascript
retry: {
  maxCrashes: 10,      // optional, default 10
  windowMs: 60000,     // optional, default 60000
  restartDelayMs: 1000 // optional, default 1000
}
```

The retry policy is global per launcher instance (not per-command).
It uses a fixed-window failure budget (`maxCrashes` within `windowMs`), not a sliding-window counter.

## Features

- ✓ **Cross-platform** - Windows, Linux, macOS
- ✓ **Browser auto-detection** - Finds Helium, Chrome family (stable/canary/beta/dev), Edge family (stable/beta/dev), Brave family (stable/beta/nightly), Vivaldi, Opera, Chromium, Arc, and Ungoogled Chromium
- ✓ **Single instance** - Uses mutex to prevent duplicates
- ✓ **Shared commands across duplicate launches** - second launch with same `name` asks the running instance to ensure missing `commands`
- ✓ **Sequential startup** - Commands start one after another
- ✓ **Port checking** - Waits for services to be ready
- ✓ **Process tree monitoring** - Detects when browser actually exits
- ✓ **Graceful shutdown** - SIGINT/SIGTERM handling
- ✓ **Process cleanup** - Kills entire process tree

## App Shortcut Registration

If your launcher script calls `launchApp(...)`, use the commands below:

- `--create-app` creates native shortcut files on your OS Desktop screen and next to your script file.
- `--register-app` registers the app in the per-user OS application catalog for system search (and refreshes any existing script-adjacent shortcut, without touching your Desktop).
- `--unregister-app` removes the per-user OS registration entry.

Create a shortcut on your Desktop and next to your launcher script:

```bash
node path/to/your-launcher.js --create-app
```

Register app for per-user OS search:

```bash
node path/to/your-launcher.js --register-app
```

Per-user registration targets (via `--register-app`):

- **Windows / WSL**: `%APPDATA%\Microsoft\Windows\Start Menu\Programs\<Name>.lnk`
- **macOS**: `~/Applications/<Name>.app`
- **Linux**: `~/.local/share/applications/<Name>.desktop`

Desktop targets (via `--create-app`):

- **Windows / WSL**: `Desktop\<Name>.lnk`
- **macOS**: `~/Desktop/<Name>.app`
- **Linux**: `~/Desktop/<Name>.desktop` (executable)

Re-running `--register-app` updates/overwrites the existing per-user entry. You can combine both flags (`--create-app --register-app`) if you wish to place a shortcut on your Desktop and register in your system search simultaneously.

Runapp also keeps managed helper files in a reserved per-user folder.

To remove only the per-user OS registration entry:

```bash
node path/to/your-launcher.js --unregister-app
```

## Auto-Detection

When `browser.executable` is omitted, the launcher automatically scans for installed Chromium-based browsers using platform-native mechanisms:

- **Windows / WSL**: filesystem scan of `%LOCALAPPDATA%` and `Program Files`, Windows Registry (`SOFTWARE\Clients\StartMenuInternet`), then `where.exe` fallback
- **macOS**: known `.app` paths in `/Applications` and `~/Applications`, then Spotlight (`mdfind`) fallback
- **Linux**: `.desktop` file scan in `/usr/share/applications` and `~/.local/share/applications`, then `which` fallback

Browsers are sorted by priority with stable channels first: Helium → Chrome → Edge → Brave → Vivaldi → Opera → Chromium → Opera GX → Arc, then channel builds (Chrome Canary/Beta/Dev, Edge Beta/Dev, Brave Beta/Nightly), then Ungoogled Chromium.

`browser.preferBrowser` (and `browser.windows[n].preferBrowser`) perform a case-insensitive substring match on supported browser names. If the preferred browser is unsupported or not installed, launch fails with a clear error.

```javascript
// Use Helium; fail fast if unavailable or unsupported.
await launchApp({
  name: "Kanban",
  browser: {
    preferBrowser: "helium",
    windows: ["http://localhost:8765"],
  },
  commands: [
    /* ... */
  ],
});
```

`detectBrowsers()` is also exported for use by tooling (e.g. a CLI setup wizard):

```javascript
import { detectBrowsers } from "runapp/lib/browser-detector.js";

const browsers = await detectBrowsers();
// → [
//     { name: "Helium", path: "C:\\Users\\...\\Helium\\Application\\chrome.exe" },
//     { name: "Chrome", path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" },
//     { name: "Edge",   path: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" },
//   ]
```

## Examples

### Shared Name / Multi-Script Setup

If two scripts use the same `name`, only one launcher process remains alive. The second script:

1. Sends its `commands` and requested `browser.windows` to the running instance
2. The running instance checks each command (`portCheck.url` identity first; fallback to command signature)
3. Missing services are started by the running instance
4. Requested windows are opened by the running instance, then the second launcher exits

This lets multiple entry scripts share common services while keeping one shutdown owner.

### Auto-Detected Browser

```javascript
await launchApp({
  name: "Kanban",
  browser: {
    preferBrowser: "helium", // hard error if unavailable/unsupported
    windows: ["http://localhost:8765"],
  },

  commands: [
    {
      command: "node dist/index.js",
      path: "apps/api",
      portCheck: { url: "http://localhost:1337" },
    },
    {
      command: "pnpm --filter @app/web preview",
      portCheck: { url: "http://localhost:8765" },
    },
  ],
});
```

### Direct Executable (pinned path)

```javascript
await launchApp({
  name: "Kanban",
  browser: {
    executable: "C:\\Users\\...\\chrome.exe",
    windows: ["http://localhost:8765"],
  },

  commands: [
    {
      command: "node dist/index.js",
      path: "apps/api",
      portCheck: { url: "http://localhost:1337" },
    },
    {
      command: "pnpm --filter @app/web preview",
      portCheck: { url: "http://localhost:8765" },
    },
  ],
});
```

## License

MIT
