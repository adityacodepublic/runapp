import { exec, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CDPMonitor } from "./lib/cdp-monitor.js";
import { findBrowser } from "./lib/browser-detector.js";
import { ProcessManager } from "./lib/process-manager.js";
import { SingleInstanceGuard } from "./lib/single-instance.js";
import { TrayManager } from "./lib/tray-manager.js";

/**
 * Remove stale Chrome/Chromium lock files from the profile directory.
 * These can prevent the browser from starting if a previous run crashed.
 */
function cleanStaleLocks(profileDir) {
  // Chrome uses "SingletonLock" (Linux/macOS) and "lockfile" (Windows)
  // DevToolsActivePort is stale if the browser isn't running
  for (const lockName of ["SingletonLock", "lockfile", "DevToolsActivePort"]) {
    const lockPath = path.join(profileDir, lockName);
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // File doesn't exist or can't be removed — either is fine
    }
  }
}

/**
 * Ensure the profile directory exists, creating it if needed.
 */
function ensureProfileDir(profileDir) {
  if (!fs.existsSync(profileDir)) {
    fs.mkdirSync(profileDir, { recursive: true });
  }
}

/**
 * Return true when running inside WSL and the browser executable is a native
 * Windows binary (path under /mnt/ or ending in .exe).
 *
 * In this scenario the WSL/Windows interop layer silently drops the pipe file
 * descriptors (FDs 3 & 4) that Chromium uses for --remote-debugging-pipe,
 * causing an immediate CDP disconnect after the very first command.
 * Injecting --no-sandbox forces Chromium onto the WebSocket-only CDP path,
 * which does not rely on those FDs.
 * Source: ChromeDevTools/chrome-devtools-mcp#131 (Feb 2026)
 */
function isWindowsBinaryOnWSL(exe) {
  if (process.platform !== "linux") return false;
  if (!exe) return false;
  return exe.startsWith("/mnt/") || exe.toLowerCase().endsWith(".exe");
}

/**
 * Build the list of browser arguments, injecting CDP and profile dir flags
 * only if the caller hasn't already provided them.
 *
 * @param {string[]} userArgs  - Args passed in by the caller.
 * @param {string}   profileDir - Path to the browser profile directory.
 * @param {string}   exe        - Resolved browser executable path.
 */
function buildBrowserArgs(userArgs, profileDir, exe) {
  const args = [...userArgs];
  const hasDebugPort = args.some((a) =>
    a.startsWith("--remote-debugging-port"),
  );
  const hasUserDataDir = args.some((a) => a.startsWith("--user-data-dir"));
  const hasEnableLogging = args.some((a) => a.startsWith("--enable-logging"));
  const hasNoSandbox = args.some((a) => a === "--no-sandbox");

  if (!hasDebugPort) {
    // Port 0 = OS picks a free port; we parse the actual port from stderr
    args.push("--remote-debugging-port=0");
  }
  if (!hasUserDataDir) {
    args.push(`--user-data-dir=${profileDir}`);
  }
  if (!hasEnableLogging) {
    // Ensure the browser writes the CDP URL to stderr
    args.push("--enable-logging=stderr");
  }

  // Suppress first-run dialogs and default-browser prompts in the
  // dedicated profile — they can block the app-mode window.
  if (!args.includes("--no-first-run")) {
    args.push("--no-first-run");
  }
  if (!args.includes("--no-default-browser-check")) {
    args.push("--no-default-browser-check");
  }

  // WSL + Windows binary: force WebSocket-only CDP path so WSL interop does
  // not drop the pipe FDs Chromium would otherwise rely on.
  if (!hasNoSandbox && isWindowsBinaryOnWSL(exe)) {
    args.push("--no-sandbox");
    args.push("--disable-dev-shm-usage");
  }

  return args;
}

/**
 * Run a shell command and return { stdout, stderr, error }.
 */
function execAsync(command) {
  return new Promise((resolve) => {
    exec(command, { windowsHide: true }, (error, stdout, stderr) => {
      resolve({ error, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}


export async function launchApp(options) {
  const {
    name,
    mutexName,
    executable,
    preferBrowser,
    args = [],
    profileDir: customProfileDir,
    icon,
    commands = [],
    logsDir,
    debug = false,
    onReady,
    onClose,
    onError,
  } = options;

  // Resolve browser executable — auto-detect if not provided
  let resolvedExecutable = executable;
  if (!resolvedExecutable) {
    resolvedExecutable = findBrowser(preferBrowser);
    if (!resolvedExecutable) {
      throw new Error(
        "No Chromium-based browser found. " +
          "Install Chrome, Edge, or Brave, or set the `executable` option manually. " +
          "You can also set `preferBrowser` to match the name of an installed browser.",
      );
    }
    console.log(`Using browser: ${resolvedExecutable}`);
  }

  // Generate mutex name if not provided
  const actualMutexName =
    mutexName || `${name.replace(/[^a-zA-Z0-9]/g, "")}Launcher`;

  // Compute persistent profile directory
  const sanitizedName = name.replace(/[^a-zA-Z0-9-_]/g, "-").toLowerCase();
  const profileDir =
    customProfileDir ||
    path.join(os.homedir(), ".kaneo", "browser-profiles", sanitizedName);

  // Initialize managers
  const processManager = new ProcessManager(logsDir);
  const cdpMonitor = new CDPMonitor();
  const singleInstance = new SingleInstanceGuard(actualMutexName);

  let trayManager = null;
  let browserProcess = null;
  let isShuttingDown = false;

  // Check single instance
  const anotherRunning = await singleInstance.isAnotherInstanceRunning();
  if (anotherRunning) {
    console.log(`${name} is already running. Opening app and exiting...`);
    await openApp({ withCDP: false });
    return;
  }

  // Graceful shutdown handler
  async function shutdown() {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log(`Shutting down ${name}...`);

    // Disconnect CDP first (prevents close callback from re-triggering)
    await cdpMonitor.disconnect();

    // Kill browser process (bug #9 fix)
    if (browserProcess?.pid) {
      try {
        if (process.platform === "win32") {
          await processManager.execCmd(
            `taskkill /PID ${browserProcess.pid} /T /F`,
          );
        } else {
          process.kill(-browserProcess.pid, "SIGTERM");
        }
      } catch {
        // Process may already be dead
      }
    }

    // Kill command processes (API, web server, etc.)
    if (trayManager) trayManager.hide();
    await processManager.stopAll();

    process.exit(0);
  }

  // Setup signal handlers
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Open the application (browser)
  // If the browser exits immediately (e.g. exit code 3 = singleton conflict
  // from a profile contaminated by a different Chromium fork), wipe the
  // profile directory and retry once.
  async function openApp({ withCDP = true } = {}) {
    const maxAttempts = 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Build args with CDP flags injected
      const browserArgs = withCDP
        ? buildBrowserArgs(args, profileDir, resolvedExecutable)
        : [...args];

      // Spawn browser process
      // stdio: pipe stderr so we can parse the CDP WebSocket URL
      const proc = spawn(resolvedExecutable, browserArgs, {
        windowsHide: true,
        detached: process.platform !== "win32", // detached on Unix for process group kill
        stdio: withCDP ? ["pipe", "pipe", "pipe"] : "ignore",
      });

      // Bug #10 fix: handle spawn errors
      proc.on("error", (err) => {
        console.error(`Failed to start browser: ${err.message}`);
        if (onError) onError(err);
        shutdown();
      });

      // Wait briefly to see if the process dies immediately
      const earlyExit = await Promise.race([
        new Promise((resolve) => {
          proc.once("exit", (code) => resolve(code));
        }),
        new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);

      if (earlyExit === null) {
        // Process is still alive after 3 s — success
        browserProcess = proc;
        return proc;
      }

      // Process exited immediately
      console.log(
        `Browser exited immediately (code ${earlyExit}, attempt ${attempt}/${maxAttempts}).`,
      );

      if (attempt < maxAttempts) {
        // Wipe the profile to clear stale singleton state (e.g. from a
        // different Chromium fork that previously used this directory).
        console.log("Resetting browser profile and retrying...");
        try {
          fs.rmSync(profileDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
        ensureProfileDir(profileDir);
        cleanStaleLocks(profileDir);
      }
    }

    throw new Error(
      "Browser exited immediately after launch. " +
        "The profile directory may be corrupted or locked by another process.",
    );
  }

  // Start all commands sequentially
  try {
    for (const command of commands) {
      console.log(`Starting ${command.name}...`);

      // Free port if needed
      if (command.portCheck) {
        const port = new URL(command.portCheck.url).port;
        await processManager.freePort(Number.parseInt(port, 10));
      }

      // Start process
      processManager.start({
        name: command.name,
        command: command.command,
        cmd: command.cmd,
        args: command.args,
        path: command.path,
        env: command.env,
        portCheck: command.portCheck,
      });

      // Wait for port if specified
      if (command.portCheck) {
        const ready = await processManager.waitForPort(
          command.portCheck.url,
          command.portCheck.timeout || 60000,
        );
        if (!ready) {
          throw new Error(`${command.name} failed to start`);
        }
      }

      // Small delay between commands
      await new Promise((r) => setTimeout(r, 500));
    }

    // Prepare profile directory and clean stale locks
    ensureProfileDir(profileDir);
    cleanStaleLocks(profileDir);

    // Open browser after all commands are ready
    console.log(`Opening ${name}...`);
    browserProcess = await openApp({ withCDP: true });

    // Connect CDP monitor — waits for the browser to emit the WS URL on stderr
    console.log("Connecting to browser via CDP...");
    await cdpMonitor.connect(browserProcess, { timeout: 15000, profileDir });

    if (debug) {
      console.log(
        `CDP connected. Tracking ${cdpMonitor.pageTargets.size} page target(s).`,
      );
    }

    // Event-driven browser close detection (replaces polling)
    cdpMonitor.onClose(async () => {
      console.log(`Browser closed for ${name}`);
      if (onClose) {
        await onClose();
      }
      await shutdown();
    });

    // Setup tray icon (Windows only, silently skipped on other platforms)
    if (icon) {
      trayManager = new TrayManager({
        name,
        icon,
        onClick: shutdown,
      });
      trayManager.show();
    }

    // Call ready callback
    if (onReady) {
      onReady();
    }

    console.log(`${name} is running. Press Ctrl+C to stop.`);
  } catch (error) {
    console.error(`Error starting ${name}:`, error);
    if (onError) {
      onError(error);
    }
    await shutdown();
    throw error;
  }
}
