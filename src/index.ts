import os from "node:os";
import path from "node:path";
import { reportAndExit } from "./lib/launch/errors.js";
import { handleShortcutLifecycle } from "./lib/launch/lifecycle.js";
import { runLaunchRuntime } from "./lib/launch/runtime.js";
import { getReservedShortcutDir } from "./lib/shortcut-path.js";
import {
  normalizeBrowserConfig,
  normalizeCommandList,
  validateRetryOptions,
} from "./lib/launch/validation.js";
import type {
  BrowserConfig,
  CommandConfig,
  LaunchMode,
  RetryOptions,
  RuntimeCommand,
  RuntimeWindow,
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
export type {
  BrowserConfig,
  BrowserWindowConfig,
  BrowserWindowInput,
  CommandConfig,
  LaunchMode,
  RetryOptions,
} from "./lib/launch/types.js";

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
   * Launch mode. If omitted, inferred as:
   * - `window` when browser.windows is non-empty
   * - `service` when commands are provided and no windows
   * Detached mode is never inferred and must be explicit.
   */
  mode?: LaunchMode;
  /**
   * Browser defaults and per-launch window declarations.
   * Window-level config can override these defaults.
   */
  browser?: BrowserConfig;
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
    mode: modeInput,
    browser: browserInput,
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
  let mode: LaunchMode;
  let modeSource: "explicit" | "inferred";
  let browser: {
    executable?: string;
    preferBrowser?: string;
    args: string[];
    profileDir?: string;
    windows: RuntimeWindow[];
  };
  try {
    commands = normalizeCommandList(commandsInput, "commands");
    retryPolicy = validateRetryOptions(retryInput);
    browser = normalizeBrowserConfig(browserInput, "browser");
    if (modeInput !== undefined) {
      if (modeInput !== "window" && modeInput !== "service" && modeInput !== "detached") {
        throw new Error("mode must be one of: window, service, detached.");
      }
      mode = modeInput;
      modeSource = "explicit";
    } else if (browserInput !== undefined && browser.windows.length > 0) {
      mode = "window";
      modeSource = "inferred";
    } else if (commands.length > 0) {
      mode = "service";
      modeSource = "inferred";
    } else {
      throw new Error(
        "Cannot infer mode: provide mode explicitly, or configure browser.windows for window mode, or commands for service mode.",
      );
    }

    if (mode !== "detached" && browserInput && browser.windows.length === 0) {
      throw new Error(
        "browser.windows must contain at least one window when browser is provided. Remove browser for service mode or add windows for window mode.",
      );
    }

    if (mode === "window" && browser.windows.length === 0) {
      throw new Error("mode='window' requires browser.windows with at least one entry.");
    }

    if (mode === "service" && commands.length === 0) {
      throw new Error("mode='service' requires commands with at least one entry.");
    }

    if (mode === "detached") {
      if (browserInput !== undefined) {
        throw new Error("mode='detached' does not support browser config.");
      }
      if (commands.length === 0) {
        throw new Error("mode='detached' requires commands with at least one entry.");
      }
    }
  } catch (error) {
    reportAndExit(error);
    return;
  }

  // Lifecycle commands run as standalone actions and exit.
  const handledLifecycle = await handleShortcutLifecycle({
    name,
    mutexName,
    icon,
    executable: browser.executable,
    preferBrowser: browser.preferBrowser,
    argv: process.argv,
  });
  if (handledLifecycle) {
    return;
  }

  console.log(`Mode: ${mode} (${modeSource})`);

  // Generate mutex name if not provided
  const actualMutexName =
    mutexName || `${name.replace(/[^a-zA-Z0-9]/g, "")}Launcher`;

  // Compute persistent profile directory
  const scriptPath = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
  const profileDir = browser.profileDir
    ? browser.profileDir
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
    mode,
    browserDefaults: {
      executable: browser.executable,
      preferBrowser: browser.preferBrowser,
      args: browser.args,
      profileDir,
    },
    windows: browser.windows,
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
