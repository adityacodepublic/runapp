import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CDPMonitor } from "./lib/cdp-monitor.js";
import { findBrowser } from "./lib/browser-detector.js";
import { showNotification } from "./lib/notify.js";
import { ProcessManager } from "./lib/process-manager.js";
import type { PortCheck as _PortCheck } from "./lib/process-manager.js";
import { SingleInstanceGuard } from "./lib/single-instance.js";

// ---------------------------------------------------------------------------
// Public types — re-exported so callers get them from the main entry point
// ---------------------------------------------------------------------------

export type { BrowserInfo } from "./lib/browser-detector.js";
export { detectBrowsers, findBrowser } from "./lib/browser-detector.js";

/**
 * Port-readiness check. The launcher waits for the URL to be reachable
 * before starting the next command or opening the browser.
 * Re-exported from process-manager so there is a single source of truth.
 */
export type { PortCheck } from "./lib/process-manager.js";

// Alias for use within this file — avoids re-importing under a different name.
type PortCheck = _PortCheck;

/**
 * A background service to start before the browser is opened.
 *
 * Use **either** the shorthand `command` string **or** the structured
 * `cmd` + `args` form — mixing both is a type error.
 */
export type CommandConfig =
  | {
      /** Human-readable label used in log messages. */
      name: string;
      /**
       * Single-string command that will be split on whitespace.
       * Example: `"node dist/index.js"`.
       */
      command: string;
      cmd?: never;
      args?: never;
      /** Working directory for this process (relative or absolute). */
      path?: string;
      /** Extra environment variables merged with the current process env. */
      env?: Record<string, string>;
      portCheck?: PortCheck;
    }
  | {
      /** Human-readable label used in log messages. */
      name: string;
      /** Executable to run (takes precedence over `command`). */
      cmd: string;
      /** Argument list for `cmd`. */
      args: string[];
      command?: never;
      /** Working directory for this process (relative or absolute). */
      path?: string;
      /** Extra environment variables merged with the current process env. */
      env?: Record<string, string>;
      portCheck?: PortCheck;
    };

/**
 * Options for `launchApp`.
 */
export interface LaunchAppOptions {
  /** Application name — used in log messages and the shortcut filename. */
  name: string;
  /**
   * Named mutex used to enforce single-instance behaviour.
   * Auto-derived from `name` if not provided.
   */
  mutexName?: string;
  /**
   * Absolute path to the Chromium-based browser binary.
   * Auto-detected when omitted.
   */
  executable?: string;
  /**
   * Case-insensitive substring matched against detected browser names
   * (e.g. `"helium"`, `"chrome"`, `"edge"`).
   * Silently falls back to the highest-priority available browser if the
   * preferred one is not found.
   */
  preferBrowser?: string;
  /** Extra CLI arguments forwarded to the browser. */
  args?: string[];
  /**
   * Custom browser profile directory.
   * Defaults to `~/.app-launcher/browser-profiles/<sanitised-name>`.
   */
  profileDir?: string;
  /** Path to a `.ico` file used as the shortcut icon. */
  icon?: string;
  /** Background services to start before the browser is opened. */
  commands?: CommandConfig[];
  /** Directory where per-process log files are written. Omit to disable logging. */
  logsDir?: string;
  /** Log additional CDP and process-tree info (default: `false`). */
  debug?: boolean;
  /** Called once all commands are ready and the browser has connected. */
  onReady?: () => void;
  /** Called when the browser window is closed (before shutdown). */
  onClose?: () => Promise<void> | void;
  /** Called when a fatal error occurs during startup. */
  onError?: (error: Error) => void;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Remove stale Chrome/Chromium lock files from the profile directory.
 */
function cleanStaleLocks(profileDir: string): void {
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
function ensureProfileDir(profileDir: string): void {
  if (!fs.existsSync(profileDir)) {
    fs.mkdirSync(profileDir, { recursive: true });
  }
}

/**
 * Return true when running inside WSL and the browser executable is a native
 * Windows binary (path under /mnt/ or ending in .exe).
 */
function isWindowsBinaryOnWSL(exe: string): boolean {
  if (process.platform !== "linux") return false;
  if (!exe) return false;
  return exe.startsWith("/mnt/") || exe.toLowerCase().endsWith(".exe");
}

/**
 * Build the list of browser arguments, injecting CDP and profile dir flags
 * only if the caller hasn't already provided them.
 */
function buildBrowserArgs(
  userArgs: string[],
  profileDir: string,
  exe: string,
): string[] {
  const args = [...userArgs];
  const hasDebugPort = args.some((a) =>
    a.startsWith("--remote-debugging-port"),
  );
  const hasUserDataDir = args.some((a) => a.startsWith("--user-data-dir"));
  const hasEnableLogging = args.some((a) => a.startsWith("--enable-logging"));
  const hasNoSandbox = args.some((a) => a === "--no-sandbox");

  if (!hasDebugPort) {
    args.push("--remote-debugging-port=0");
  }
  if (!hasUserDataDir) {
    args.push(`--user-data-dir=${profileDir}`);
  }
  if (!hasEnableLogging) {
    args.push("--enable-logging=stderr");
  }

  if (!args.includes("--no-first-run")) {
    args.push("--no-first-run");
  }
  if (!args.includes("--no-default-browser-check")) {
    args.push("--no-default-browser-check");
  }

  if (!hasNoSandbox && isWindowsBinaryOnWSL(exe)) {
    args.push("--no-sandbox");
    args.push("--disable-dev-shm-usage");
  }

  return args;
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

export async function launchApp(options: LaunchAppOptions): Promise<void> {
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

  // --create-app: create a platform-native shortcut and exit immediately,
  // without launching any services or the browser.
  if (process.argv.includes("--create-app")) {
    const { createShortcut } = await import("./lib/shortcut.js");
    const scriptPath = path.resolve(process.argv[1]);
    const result = await createShortcut({ name, scriptPath, icon });
    console.log(`Shortcut created: ${result}`);
    return;
  }

  // Resolve browser executable — auto-detect if not provided
  let resolvedExecutable = executable;
  if (!resolvedExecutable) {
    const found = findBrowser(preferBrowser);
    if (!found) {
      throw new Error(
        "No Chromium-based browser found. " +
          "Install Chrome, Helium, or Brave, (any chromium based browser) or set the `executable` option manually. " +
          "You can also set `preferBrowser` to match the name of an installed browser.",
      );
    }
    resolvedExecutable = found;
    console.log(`Using browser: ${resolvedExecutable}`);
  }

  // Generate mutex name if not provided
  const actualMutexName =
    mutexName || `${name.replace(/[^a-zA-Z0-9]/g, "")}Launcher`;

  // Compute persistent profile directory
  const sanitizedName = name.replace(/[^a-zA-Z0-9-_]/g, "-").toLowerCase();
  const profileDir =
    customProfileDir ||
    path.join(os.homedir(), ".app-launcher", "browser-profiles", sanitizedName);

  // Initialize managers
  const processManager = new ProcessManager(logsDir);
  const cdpMonitor = new CDPMonitor();
  const singleInstance = new SingleInstanceGuard(actualMutexName);

  let browserProcess: ChildProcess | null = null;
  let isShuttingDown = false;

  // Check single instance
  const anotherRunning = await singleInstance.isAnotherInstanceRunning();
  if (anotherRunning) {
    console.log(
      `${name} is already running. Opening app window and exiting...`,
    );

    // Spawn Chromium with the same --user-data-dir so its singleton logic
    // signals the already-running browser instance to open a new app window.
    // The spawned process will exit immediately (code 0) after handing off
    // to the existing instance — that's expected, not an error.
    try {
      const focusArgs = [...args, `--user-data-dir=${profileDir}`];
      const proc = spawn(resolvedExecutable!, focusArgs, {
        windowsHide: true,
        detached: true,
        stdio: "ignore",
      });
      proc.on("error", (err) => {
        console.error(`Failed to open app window: ${err.message}`);
      });
      proc.unref();
    } catch (err) {
      console.error(`Failed to spawn browser: ${err}`);
    }

    return;
  }

  // Acquire the single-instance lock so other invocations detect us.
  const acquired = await singleInstance.acquire();
  if (!acquired) {
    console.log(`${name} is already running (lock held). Exiting...`);
    return;
  }

  // Graceful shutdown handler
  async function shutdown(): Promise<void> {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log(`Shutting down ${name}...`);

    await cdpMonitor.disconnect();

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

    await processManager.stopAll();
    singleInstance.release();

    // Small delay so any in-flight notification process (e.g. ntfytoast.exe)
    // has time to fully launch before this process exits and tears down its
    // Windows job object.
    await new Promise<void>((r) => setTimeout(r, 500));

    process.exit(0);
  }

  // Setup signal handlers
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Open the application (browser).
  // If the browser exits immediately (e.g. exit code 3 = singleton conflict),
  // wipe the profile directory and retry once.
  async function openApp(): Promise<ChildProcess> {
    const maxAttempts = 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const browserArgs = buildBrowserArgs(
        args,
        profileDir,
        resolvedExecutable!,
      );

      const proc = spawn(resolvedExecutable!, browserArgs, {
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });

      proc.on("error", (err: Error) => {
        console.error(`Failed to start browser: ${err.message}`);
        if (onError) onError(err);
        void shutdown();
      });

      // Use a discriminated result to distinguish "browser exited" from
      // "still running after 3 s". Using null for both cases would conflate
      // a signal-killed browser (exit code null) with a running browser.
      type RaceResult =
        | { exited: true; code: number | null }
        | { exited: false };
      const raceResult = await Promise.race<RaceResult>([
        new Promise<RaceResult>((resolve) => {
          proc.once("exit", (code) => resolve({ exited: true, code }));
        }),
        new Promise<RaceResult>((resolve) =>
          setTimeout(() => resolve({ exited: false }), 3000),
        ),
      ]);

      if (!raceResult.exited) {
        browserProcess = proc;
        return proc;
      }

      console.log(
        `Browser exited immediately (code ${raceResult.code}, attempt ${attempt}/${maxAttempts}).`,
      );

      if (attempt < maxAttempts) {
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

      if (command.portCheck) {
        const port = new URL(command.portCheck.url).port;
        await processManager.freePort(Number.parseInt(port, 10));
      }

      processManager.startWithRetry(command, (deadName) => {
        const msg = `${deadName} crashed 10 times in 60s - leaving dead.`;
        console.error(msg);
        showNotification(name, msg);
      });

      if (command.portCheck) {
        const ready = await processManager.waitForPort(
          command.portCheck.url,
          command.portCheck.timeout ?? 60000,
        );
        if (!ready) {
          throw new Error(`${command.name} failed to start`);
        }
      }

      await new Promise<void>((r) => setTimeout(r, 500));
    }

    ensureProfileDir(profileDir);
    cleanStaleLocks(profileDir);

    console.log(`Opening ${name}...`);
    browserProcess = await openApp();

    console.log("Connecting to browser via CDP...");
    await cdpMonitor.connect(browserProcess, { timeout: 15000, profileDir });

    if (debug) {
      console.log(
        `CDP connected. Tracking ${cdpMonitor.pageTargets.size} page target(s).`,
      );
    }

    cdpMonitor.onClose(async () => {
      console.log(`Browser closed for ${name}`);
      if (onClose) {
        await onClose();
      }
      await shutdown();
    });

    if (onReady) {
      onReady();
    }

    console.log(`${name} is running. Press Ctrl+C to stop.`);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`Error starting ${name}:`, error);
    showNotification(name, errorMessage);
    if (onError) {
      onError(error instanceof Error ? error : new Error(String(error)));
    }
    await shutdown();
  }
}
