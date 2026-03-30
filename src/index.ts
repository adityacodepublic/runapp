import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CDPMonitor } from "./lib/cdp-monitor.js";
import { detectBrowsers } from "./lib/browser-detector.js";
import {
  sendInstanceRequest,
  startInstanceServer,
  type InstanceIPCRequest,
} from "./lib/instance-ipc.js";
import { showNotification } from "./lib/notify.js";
import { ProcessManager } from "./lib/process-manager.js";
import type { PortCheck as _PortCheck } from "./lib/process-manager.js";
import type { RetryPolicy } from "./lib/process-manager.js";
import { SingleInstanceGuard } from "./lib/single-instance.js";

// Public types — re-exported so callers get them from the main entry point

export type { BrowserInfo } from "./lib/browser-detector.js";
export { detectBrowsers, findBrowser } from "./lib/browser-detector.js";

/**
 * Port-readiness check. The launcher waits for the URL to be reachable
 * before starting the next command or opening the browser.
 * Re-exported from process-manager so there is a single source of truth.
 */
export type { PortCheck } from "./lib/process-manager.js";

type PortCheck = _PortCheck;

export interface RetryOptions {
  /** Max crashes allowed inside `windowMs` before retries stop (default: `10`). */
  maxCrashes?: number;
  /** Window used for crash budget reset in ms (default: `60000`). */
  windowMs?: number;
  /** Delay before restart attempt after crash in ms (default: `1000`). */
  restartDelayMs?: number;
}

const DEFAULT_RETRY_OPTIONS: RetryPolicy = {
  maxCrashes: 10,
  windowMs: 60_000,
  restartDelayMs: 1_000,
};

/**
 * A background service to start before the browser is opened.
 *
 * Use **either** the shorthand `command` string **or** the structured
 * `cmd` + `args` form — mixing both is a type error.
 */
export type CommandConfig =
  | {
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
   * Defaults to `~/.runapp/browser-profiles/<sanitised-name>`.
   */
  profileDir?: string;
  /** Path to a `.ico` file used as the shortcut icon. */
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

// Internal helpers

function validateCreateAppName(name: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new Error(
      `Invalid app name "${name}": only letters, numbers, "_" and "-" are allowed when using --create-app.`,
    );
  }
}

/**
 * Remove stale Chrome/Chromium lock files from the profile directory.
 */
function cleanStaleLocks(profileDir: string): void {
  for (const lockName of ["SingletonLock", "lockfile", "DevToolsActivePort"]) {
    const lockPath = path.join(profileDir, lockName);
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore failures — file missing or cannot be removed.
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

function isZenName(value: string): boolean {
  return /(^|\W)zen(\W|$)/i.test(value);
}

function isZenExecutablePath(exePath: string): boolean {
  const normalized = exePath.replace(/\\/g, "/").toLowerCase();
  return (
    normalized.includes("/zen browser/") ||
    /(^|\/)zen(-browser)?(\.exe)?$/.test(normalized)
  );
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

interface RuntimeCommand {
  config: CommandConfig;
  identityKey: string;
  displayLabel: string;
  logKey: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeCommandString(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function normalizeEnvForIdentity(env?: Record<string, string>): string {
  if (!env) return "";
  const pairs = Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`);
  return pairs.join("\u001f");
}

function formatCommandExecution(command: CommandConfig): string {
  if (command.cmd !== undefined) {
    return [command.cmd, ...command.args].join(" ");
  }
  return normalizeCommandString(command.command);
}

function formatCommandLabel(command: CommandConfig, index: number): string {
  const pathPart = command.path ?? "(cwd)";
  return `command[${index}] ${pathPart} ${formatCommandExecution(command)}`;
}

function getCommandIdentity(command: CommandConfig): string {
  if (command.portCheck) {
    const url = new URL(command.portCheck.url);
    return `port:${url.toString()}`;
  }

  const cwd = path.resolve(command.path ?? process.cwd());
  const envKey = normalizeEnvForIdentity(command.env);
  if (command.cmd !== undefined) {
    return `cmd:${cwd}|${command.cmd}|${command.args.join("\u001f")}|env:${envKey}`;
  }

  return `command:${cwd}|${normalizeCommandString(command.command)}|env:${envKey}`;
}

function validateCommandConfig(value: unknown, location: string): CommandConfig {
  if (!isRecord(value)) {
    throw new Error(`${location}: expected an object.`);
  }

  const allowedKeys = new Set(["command", "cmd", "args", "path", "env", "portCheck"]);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `${location}: unexpected field '${key}'. Allowed fields: command, cmd, args, path, env, portCheck.`,
      );
    }
  }

  const hasCommand = Object.hasOwn(value, "command");
  const hasCmd = Object.hasOwn(value, "cmd");
  const hasArgs = Object.hasOwn(value, "args");

  if (hasCommand && (hasCmd || hasArgs)) {
    throw new Error(
      `${location}: provide either 'command' or 'cmd'+'args', not both.`,
    );
  }

  if (!hasCommand && !hasCmd && !hasArgs) {
    throw new Error(
      `${location}: missing command. Provide either 'command' or 'cmd'+'args'.`,
    );
  }

  if (hasArgs !== hasCmd) {
    throw new Error(`${location}: 'cmd' and 'args' must be provided together.`);
  }

  let commandPath: string | undefined;
  if (value.path !== undefined) {
    if (typeof value.path !== "string") {
      throw new Error(`${location}.path must be a string.`);
    }
    commandPath = value.path;
  }

  let env: Record<string, string> | undefined;
  if (value.env !== undefined) {
    if (!isRecord(value.env)) {
      throw new Error(`${location}.env must be an object of string values.`);
    }
    env = {};
    for (const [key, envValue] of Object.entries(value.env)) {
      if (typeof envValue !== "string") {
        throw new Error(`${location}.env.${key} must be a string.`);
      }
      env[key] = envValue;
    }
  }

  let portCheck: PortCheck | undefined;
  if (value.portCheck !== undefined) {
    if (!isRecord(value.portCheck)) {
      throw new Error(`${location}.portCheck must be an object.`);
    }
    const allowedPortCheckKeys = new Set(["url", "timeout"]);
    for (const key of Object.keys(value.portCheck)) {
      if (!allowedPortCheckKeys.has(key)) {
        throw new Error(
          `${location}.portCheck: unexpected field '${key}'. Allowed fields: url, timeout.`,
        );
      }
    }

    const urlRaw = value.portCheck.url;
    if (typeof urlRaw !== "string") {
      throw new Error(`${location}.portCheck.url must be a string.`);
    }
    try {
      new URL(urlRaw);
    } catch {
      throw new Error(`${location}.portCheck.url must be a valid URL.`);
    }

    const timeoutRaw = value.portCheck.timeout;
    if (
      timeoutRaw !== undefined &&
      (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0)
    ) {
      throw new Error(`${location}.portCheck.timeout must be a positive number.`);
    }

    portCheck = {
      url: urlRaw,
      timeout: timeoutRaw as number | undefined,
    };
  }

  if (hasCommand) {
    if (typeof value.command !== "string") {
      throw new Error(`${location}.command must be a string.`);
    }
    if (normalizeCommandString(value.command) === "") {
      throw new Error(`${location}.command must not be empty.`);
    }
    return {
      command: value.command,
      path: commandPath,
      env,
      portCheck,
    };
  }

  if (typeof value.cmd !== "string") {
    throw new Error(`${location}.cmd must be a string.`);
  }
  if (value.cmd.trim() === "") {
    throw new Error(`${location}.cmd must not be empty.`);
  }
  if (!Array.isArray(value.args)) {
    throw new Error(`${location}.args must be an array of strings.`);
  }
  if (!value.args.every((arg) => typeof arg === "string")) {
    throw new Error(`${location}.args must contain only strings.`);
  }

  return {
    cmd: value.cmd,
    args: value.args,
    path: commandPath,
    env,
    portCheck,
  };
}

function toRuntimeCommand(command: CommandConfig, index: number): RuntimeCommand {
  const identityKey = getCommandIdentity(command);
  return {
    config: command,
    identityKey,
    displayLabel: formatCommandLabel(command, index),
    logKey: `command[${index}] ${identityKey}`,
  };
}

function normalizeCommandList(commandsValue: unknown, location: string): RuntimeCommand[] {
  if (!Array.isArray(commandsValue)) {
    throw new Error(`${location} must be an array.`);
  }

  return commandsValue.map((raw, index) => {
    const command = validateCommandConfig(raw, `${location}[${index}]`);
    return toRuntimeCommand(command, index);
  });
}

function parseIPCCommand(value: unknown, index: number): RuntimeCommand {
  const command = validateCommandConfig(
    value,
    `ensure-commands payload commands[${index}]`,
  );
  return toRuntimeCommand(command, index);
}

function validateRetryOptions(retryValue: unknown): RetryPolicy {
  if (retryValue === undefined) {
    return { ...DEFAULT_RETRY_OPTIONS };
  }

  if (!isRecord(retryValue)) {
    throw new Error("retry must be an object.");
  }

  const allowedKeys = new Set(["maxCrashes", "windowMs", "restartDelayMs"]);
  for (const key of Object.keys(retryValue)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `retry: unexpected field '${key}'. Allowed fields: maxCrashes, windowMs, restartDelayMs.`,
      );
    }
  }

  const resolved: RetryPolicy = { ...DEFAULT_RETRY_OPTIONS };

  const maxCrashesRaw = retryValue.maxCrashes;
  if (maxCrashesRaw !== undefined) {
    if (
      typeof maxCrashesRaw !== "number" ||
      !Number.isFinite(maxCrashesRaw) ||
      maxCrashesRaw <= 0
    ) {
      throw new Error("retry.maxCrashes must be a positive number.");
    }
    resolved.maxCrashes = maxCrashesRaw;
  }

  const windowMsRaw = retryValue.windowMs;
  if (windowMsRaw !== undefined) {
    if (
      typeof windowMsRaw !== "number" ||
      !Number.isFinite(windowMsRaw) ||
      windowMsRaw <= 0
    ) {
      throw new Error("retry.windowMs must be a positive number.");
    }
    resolved.windowMs = windowMsRaw;
  }

  const restartDelayMsRaw = retryValue.restartDelayMs;
  if (restartDelayMsRaw !== undefined) {
    if (
      typeof restartDelayMsRaw !== "number" ||
      !Number.isFinite(restartDelayMsRaw) ||
      restartDelayMsRaw <= 0
    ) {
      throw new Error("retry.restartDelayMs must be a positive number.");
    }
    resolved.restartDelayMs = restartDelayMsRaw;
  }

  return resolved;
}

function classifyEnsureActionableError(errorMessage: string): string | null {
  const msg = errorMessage.toLowerCase();

  if (
    msg.includes("invalid command in ensure-commands payload") ||
    msg.includes("invalid payload") ||
    msg.includes("invalid url")
  ) {
    return (
      "Shared launcher command config is invalid. " +
      "Check command/cmd/args/env/portCheck in your launch script."
    );
  }

  if (msg.includes("did not become ready") || msg.includes("failed to start")) {
    return (
      "A shared service did not become ready in time. " +
      "Verify your service actually starts and matches portCheck.url."
    );
  }

  if (
    msg.includes("failed to spawn") ||
    msg.includes("enoent") ||
    msg.includes("spawn ")
  ) {
    return (
      "A shared service command could not be started. " +
      "Check command executable and working directory path."
    );
  }

  return null;
}

function waitForSpawnOutcome(
  child: ChildProcess,
  commandName: string,
  timeoutMs = 4000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("spawn", onSpawn);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      fn();
    };

    const onSpawn = (): void => {
      settle(() => resolve());
    };

    const onError = (error: Error): void => {
      settle(() =>
        reject(
          new Error(
            `[${commandName}] Failed to spawn process: ${error.message}`,
          ),
        ),
      );
    };

    const onExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      settle(() =>
        reject(
          new Error(
            `[${commandName}] Process exited before becoming ready ` +
              `(code=${code ?? "null"}, signal=${signal ?? "null"}).`,
          ),
        ),
      );
    };

    const timer = setTimeout(() => {
      settle(() => resolve());
    }, timeoutMs);

    child.once("spawn", onSpawn);
    child.once("error", onError);
    child.once("exit", onExit);
  });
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
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(errorMessage);
    process.exitCode = 1;
    return;
  }

  // `--create-app`: create a platform shortcut artifact and exit without
  // launching. Registration is handled by `--register-app`.
  if (process.argv.includes("--create-app")) {
    try {
      validateCreateAppName(name);
      const { createShortcut } = await import("./lib/shortcut.js");
      const scriptPath = path.resolve(process.argv[1]);
      const shortcutPath = await createShortcut({ name, scriptPath, icon });
      console.log(`Shortcut created: ${shortcutPath}`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(errorMessage);
      process.exitCode = 1;
    }
    return;
  }

  // `--register-app`: recreate platform shortcut artifacts, register them
  // per-user, and exit without launching.
  if (process.argv.includes("--register-app")) {
    try {
      validateCreateAppName(name);
      const { createShortcut, registerShortcut } = await import(
        "./lib/shortcut.js"
      );
      const scriptPath = path.resolve(process.argv[1]);
      const shortcutPath = await createShortcut({ name, scriptPath, icon });
      console.log(`Shortcut recreated: ${shortcutPath}`);

      const registeredPath = await registerShortcut({
        name,
        shortcutPath,
      });
      console.log(`App registered (per-user): ${registeredPath}`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(errorMessage);
      process.exitCode = 1;
    }
    return;
  }

  // `--unregister-app`: remove per-user OS app registration and exit.
  // Local shortcut artifacts next to the script are preserved.
  if (process.argv.includes("--unregister-app")) {
    try {
      validateCreateAppName(name);
      const { unregisterShortcut } = await import("./lib/shortcut.js");
      const result = await unregisterShortcut({ name });
      if (result.removed) {
        console.log(`App unregistered (per-user): ${result.path}`);
      } else {
        console.log(`No registered app entry found: ${result.path}`);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(errorMessage);
      process.exitCode = 1;
    }
    return;
  }

  // Resolve browser executable — auto-detect if not provided
  let resolvedExecutable = executable;
  if (preferBrowser && isZenName(preferBrowser)) {
    throw new Error(
      "Zen Browser is not supported by runapp. " +
        "Zen is Firefox-based, while runapp lifecycle monitoring requires Chromium CDP.",
    );
  }
  if (!resolvedExecutable) {
    const detectedBrowsers = detectBrowsers();
    const zenDetected = detectedBrowsers.find((b) => isZenName(b.name));
    if (zenDetected) {
      throw new Error(
        "Zen Browser was detected but is not supported by runapp. " +
          "Zen is Firefox-based, while runapp lifecycle monitoring requires Chromium CDP.",
      );
    }

    if (!detectedBrowsers.length) {
      throw new Error(
        "No Chromium-based browser found. " +
          "Install a supported browser (Chrome, Edge, Brave, Chromium, Arc, Helium, etc.) or set the `executable` option manually. " +
          "You can also set `preferBrowser` to match the name of an installed browser.",
      );
    }

    if (preferBrowser) {
      const pref = preferBrowser.toLowerCase();
      const preferred = detectedBrowsers.find((b) =>
        b.name.toLowerCase().includes(pref)
      );
      if (preferred) {
        resolvedExecutable = preferred.path;
      }
    }

    if (!resolvedExecutable) {
      resolvedExecutable = detectedBrowsers[0].path;
    }

    console.log(`Using browser: ${resolvedExecutable}`);
  }

  if (isZenExecutablePath(resolvedExecutable)) {
    throw new Error(
      "Zen Browser executable is not supported by runapp. " +
        "Use a Chromium-based browser (Chrome, Edge, Brave, Chromium, Arc, Helium, etc.).",
    );
  }

  // Generate mutex name if not provided
  const actualMutexName =
    mutexName || `${name.replace(/[^a-zA-Z0-9]/g, "")}Launcher`;

  // Compute persistent profile directory
  const sanitizedName = name.replace(/[^a-zA-Z0-9-_]/g, "-").toLowerCase();
  const profileDir =
    customProfileDir ||
    path.join(os.homedir(), ".runapp", "browser-profiles", sanitizedName);

  // Initialize managers
  const processManager = new ProcessManager(logsDir, retryPolicy);
  const cdpMonitor = new CDPMonitor();
  const singleInstance = new SingleInstanceGuard(actualMutexName);

  let browserProcess: ChildProcess | null = null;
  let instanceServer: { close: () => Promise<void> } | null = null;
  let isShuttingDown = false;
  const ensuredCommandKeys = new Set<string>();
  const inflightCommandEnsures = new Map<string, Promise<void>>();

  const onCommandRetryExhausted = (displayLabel: string): void => {
    const msg =
      `${displayLabel} crashed ${retryPolicy.maxCrashes} times in ` +
      `${retryPolicy.windowMs}ms - leaving dead.`;
    console.error(msg);
    showNotification(name, msg);
  };

  async function ensureCommand(
    command: RuntimeCommand,
    mode: "strict" | "ensure",
  ): Promise<void> {
    const key = command.identityKey;
    const existing = inflightCommandEnsures.get(key);
    if (existing) {
      await existing;
      return;
    }

    const run = (async () => {
      if (mode === "ensure") {
        if (command.config.portCheck) {
          const reachable = await processManager.checkPortOpen(
            command.config.portCheck.url,
          );
          if (reachable) {
            ensuredCommandKeys.add(key);
            return;
          }
        } else if (ensuredCommandKeys.has(key)) {
          return;
        }
      }

      console.log(`Starting ${command.displayLabel}...`);

      if (mode === "strict" && command.config.portCheck) {
        const port = new URL(command.config.portCheck.url).port;
        await processManager.freePort(Number.parseInt(port, 10));
      }

      const managedChild = processManager.startWithRetry({
        ...command.config,
        identityKey: command.identityKey,
        displayLabel: command.displayLabel,
        logKey: command.logKey,
      }, onCommandRetryExhausted);
      await waitForSpawnOutcome(managedChild, command.displayLabel);

      if (command.config.portCheck) {
        const timeout = command.config.portCheck.timeout ?? 60000;
        const ready = await processManager.waitForPort(
          command.config.portCheck.url,
          timeout,
        );
        if (!ready) {
          throw new Error(
            `[${command.displayLabel}] Service did not become ready at ` +
              `${command.config.portCheck.url} within ${timeout}ms.`,
          );
        }
      }

      await new Promise<void>((r) => setTimeout(r, 500));
      ensuredCommandKeys.add(key);
    })();

    inflightCommandEnsures.set(key, run);
    try {
      await run;
    } finally {
      inflightCommandEnsures.delete(key);
    }
  }

  async function handleIPCRequest(request: InstanceIPCRequest): Promise<{
    ok: boolean;
    error?: string;
  }> {
    if (request.type !== "ensure-commands") {
      return { ok: false, error: `Unknown request type: ${request.type}` };
    }

    const commandsRaw = request.commands;
    if (!Array.isArray(commandsRaw)) {
      return { ok: false, error: "Invalid payload: commands must be an array" };
    }

    const parsedCommands: RuntimeCommand[] = [];
    for (let i = 0; i < commandsRaw.length; i++) {
      const raw = commandsRaw[i];
      try {
        const parsed = parseIPCCommand(raw, i);
        parsedCommands.push(parsed);
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          error: `Invalid command in ensure-commands payload: ${errorMessage}`,
        };
      }
    }

    for (const command of parsedCommands) {
      await ensureCommand(command, "ensure");
    }

    return { ok: true };
  }

  // Check single instance
  const anotherRunning = await singleInstance.isAnotherInstanceRunning();
  if (anotherRunning) {
    console.log(
      `${name} is already running. Opening app window and exiting...`,
    );

    if (commands.length > 0) {
      try {
        const response = await sendInstanceRequest(
          actualMutexName,
            {
              type: "ensure-commands",
              commands: commands.map((command) => command.config),
            },
            120000,
          );
        if (!response.ok) {
          const actionableMsg = classifyEnsureActionableError(
            response.error ?? "unknown error",
          );
          if (actionableMsg) {
            showNotification(name, actionableMsg);
          }
          console.warn(
            `Could not ensure shared commands in running instance: ${response.error ?? "unknown error"}`,
          );
        }
      } catch (error) {
        console.warn(
          "Could not reach running instance to ensure commands. " +
            "Opening app window without shared ensure.",
          error,
        );
      }
    }

    // Spawn Chromium with the same --user-data-dir so the running instance
    // opens a new app window. The spawned process is expected to exit 0.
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
        // Ignore — process may already be dead.
      }
    }

    await processManager.stopAll();
    if (instanceServer) {
      try {
        await instanceServer.close();
      } catch {
        // Ignore IPC teardown failure during shutdown.
      }
      instanceServer = null;
    }
    singleInstance.release();

    // Short delay to allow any in-flight notification process to start
    // before this process exits and tears down its Windows job object.
    await new Promise<void>((r) => setTimeout(r, 500));

    process.exit(0);
  }

  process.on("unhandledRejection", (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    console.error("UnhandledRejection:", reason);
    showNotification(name, `Unhandled promise rejection: ${err.message}`);
    if (onError) onError(err);
    void shutdown();
  });

  process.on("uncaughtException", (err) => {
    console.error("UncaughtException:", err);
    showNotification(name, `Uncaught exception: ${err.message}`);
    if (onError) onError(err);
    void shutdown();
  });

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
    instanceServer = await startInstanceServer(
      actualMutexName,
      handleIPCRequest,
    );

    for (const command of commands) {
      await ensureCommand(command, "strict");
    }

    ensureProfileDir(profileDir);
    cleanStaleLocks(profileDir);

    console.log(`Opening ${name}...`);
    browserProcess = await openApp();

    // console.log("Connecting to browser via CDP...");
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
