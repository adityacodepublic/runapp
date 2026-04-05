import os from "node:os";
import path from "node:path";
import { resolveBrowserExecutable } from "./lib/launch/browser.js";
import { reportAndExit } from "./lib/launch/errors.js";
import { handleShortcutLifecycle } from "./lib/launch/lifecycle.js";
import { runLaunchRuntime } from "./lib/launch/runtime.js";
import { getReservedShortcutDir } from "./lib/shortcut-path.js";
import {
  normalizeCommandList,
  validateRetryOptions,
} from "./lib/launch/validation.js";
import type {
  CommandConfig,
  RetryOptions,
  RuntimeCommand,
} from "./lib/launch/types.js";
import type { RetryPolicy } from "./lib/process-manager.js";

// Public types — re-exported so callers get them from the main entry point

export type { BrowserInfo } from "./lib/browser-detector.js";
export { detectBrowsers, findBrowser } from "./lib/browser-detector.js";

/**
 * Port-readiness check. The launcher waits for the URL to be reachable
 * before starting the next command or opening the browser.
 * Re-exported from process-manager so there is a single source of truth.
 */
export type { PortCheck } from "./lib/process-manager.js";
export type { CommandConfig, RetryOptions } from "./lib/launch/types.js";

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
   * Throws an error if the preferred browser is unsupported or not installed.
   */
  preferBrowser?: string;
  /** Extra CLI arguments forwarded to the browser. */
  args?: string[];
  /**
   * Custom browser profile directory.
   * Defaults to `<shortcut-internal-dir>/browser-profile`.
   */
  profileDir?: string;
  /** Path to an icon file (`.png`, `.jpg`, `.jpeg`, `.svg`, `.ico`, `.webp`). */
  icon?: string;
  /** Background services to start before the browser is opened. */
  commands?: CommandConfig[];
  /** Retry policy for crashed background services. */
  retry?: RetryOptions;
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

// Main export

export async function launchApp(options: LaunchAppOptions): Promise<void> {
  const {
    name,
    mutexName,
    executable,
    preferBrowser,
    args = [],
    profileDir: customProfileDir,
    icon,
    commands: commandsInput = [],
    retry: retryInput,
    logsDir,
    debug = false,
    onReady,
    onClose,
    onError,
  } = options;

  // Validate command configs early so all modes (including create/register/
  // unregister shortcut flows) report config errors consistently.
  let commands: RuntimeCommand[];
  let retryPolicy: RetryPolicy;
  try {
    commands = normalizeCommandList(commandsInput, "commands");
    retryPolicy = validateRetryOptions(retryInput);
  } catch (error) {
    reportAndExit(error);
    return;
  }

  // Lifecycle commands run as standalone actions and exit.
  const handledLifecycle = await handleShortcutLifecycle({
    name,
    mutexName,
    icon,
    executable,
    preferBrowser,
    argv: process.argv,
  });
  if (handledLifecycle) {
    return;
  }

  // Resolve browser executable — auto-detect if not provided
  let resolvedExecutable: string;
  try {
    resolvedExecutable = resolveBrowserExecutable({ executable, preferBrowser });
  } catch (error) {
    reportAndExit(error);
    return;
  }

  // Generate mutex name if not provided
  const actualMutexName =
    mutexName || `${name.replace(/[^a-zA-Z0-9]/g, "")}Launcher`;

  // Compute persistent profile directory
  const scriptPath = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
  const profileDir = customProfileDir
    ? customProfileDir
    : scriptPath
      ? path.join(
          getReservedShortcutDir(mutexName || name, scriptPath),
          "browser-profile",
        )
      : path.join(
          os.homedir(),
          ".runapp",
          "shortcuts",
          `${(mutexName || name).replace(/[^a-zA-Z0-9_-]/g, "-")}-fallback`,
          "browser-profile",
        );

  await runLaunchRuntime({
    name,
    args,
    profileDir,
    resolvedExecutable,
    actualMutexName,
    commands,
    logsDir,
    debug,
    retryPolicy,
    onReady,
    onClose,
    onError,
  });
}
