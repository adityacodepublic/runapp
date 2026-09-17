import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { CDPMonitor } from "../cdp-monitor.js";
import {
  sendInstanceRequest,
  startInstanceServer,
  type InstanceIPCRequest,
} from "../instance-ipc.js";
import { showNotification } from "../notify.js";
import { ProcessManager } from "../process-manager.js";
import type { RetryPolicy } from "../process-manager.js";
import { SingleInstanceGuard } from "../single-instance.js";
import { buildBrowserArgs, resolveBrowserExecutable } from "./browser.js";
import { RuntimeStateStore } from "./runtime-state.js";
import { cleanStaleLocks, ensureProfileDir } from "./profile.js";
import { buildWindowLaunchArgs } from "./window-args.js";
import {
  classifyEnsureActionableError,
  parseIPCCommand,
  parseIPCWindow,
} from "./validation.js";
import type { LaunchMode, RuntimeCommand, RuntimeWindow } from "./types.js";

interface CleanupStep {
  name: string;
  run: () => unknown | Promise<unknown>;
}

/** Finish every independent cleanup step, even when an earlier one fails. */
async function runCleanupSteps(steps: CleanupStep[]): Promise<Error[]> {
  const errors: Error[] = [];
  for (const step of steps) {
    try {
      await step.run();
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      const error = new Error(`${step.name}: ${detail}`);
      errors.push(error);
      console.error(`Cleanup failed (${error.message})`);
    }
  }
  return errors;
}

interface RuntimeHooks {
  onReady?: () => void;
  onClose?: () => Promise<void> | void;
  onError?: (error: Error) => void;
}

interface BrowserDefaults {
  executable?: string;
  preferBrowser?: string;
  args: string[];
  profileDir: string;
}

export interface LaunchRuntimeInput extends RuntimeHooks {
  name: string;
  mode: LaunchMode;
  browserDefaults: BrowserDefaults;
  windows: RuntimeWindow[];
  actualMutexName: string;
  commands: RuntimeCommand[];
  logsDir?: string;
  debug: boolean;
  retryPolicy: RetryPolicy;
}

interface ManagedWindow {
  id: string;
  sessionKey: string;
  state: "requested" | "open" | "closed" | "failed";
  requestedByPid: number;
  mode: "app" | "browser";
  targets: string[];
  url: string;
  executable: string;
  profileDir: string;
  openedAt?: number;
  closedAt?: number;
  error?: string;
  browserWindowId?: number;
}

interface ManagedSession {
  key: string;
  executable: string;
  profileDir: string;
  browserProcess: ChildProcess;
  monitor: CDPMonitor;
  targetToWindowId: Map<string, number>;
  windowTargetCount: Map<number, number>;
  requestIdsByWindowId: Map<number, Set<string>>;
  state: "opening" | "open" | "closed" | "failed";
  error?: string;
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
          new Error(`[${commandName}] Failed to spawn process: ${error.message}`),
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

function getSessionKey(executable: string, profileDir: string): string {
  return `${executable}\u001f${profileDir}`;
}

export async function runLaunchRuntime(input: LaunchRuntimeInput): Promise<void> {
  const {
    name,
    mode,
    browserDefaults,
    windows,
    actualMutexName,
    commands,
    logsDir,
    debug,
    retryPolicy,
    onReady,
    onClose,
    onError,
  } = input;

  const processManager = new ProcessManager(logsDir, retryPolicy);

  if (mode === "detached") {
    runtimeStateDetached(name, actualMutexName, commands, processManager, onError);
    return;
  }

  if (mode === "service") {
    await runtimeServiceMode({
      name,
      actualMutexName,
      commands,
      processManager,
      onReady,
      onClose,
      onError,
    });
    return;
  }

  if (windows.length === 0) {
    throw new Error("browser.windows must contain at least one window.");
  }

  const singleInstance = new SingleInstanceGuard(actualMutexName);
  const runtimeState = new RuntimeStateStore(name, actualMutexName, mode);

  let instanceServer: { close: () => Promise<void> } | null = null;
  let isShuttingDown = false;
  let windowCounter = 0;
  const ensuredCommandKeys = new Set<string>();
  const inflightCommandEnsures = new Map<string, Promise<void>>();
  const commandState = new Map<string, { displayLabel: string; state: "running" | "failed" }>();
  const sessions = new Map<string, ManagedSession>();
  const managedWindows = new Map<string, ManagedWindow>();

  const flushState = (): void => {
    runtimeState.setCommands(
      [...commandState.entries()].map(([identityKey, item]) => ({
        identityKey,
        displayLabel: item.displayLabel,
        state: item.state,
      })),
    );

    runtimeState.setSessions(
      [...sessions.values()].map((session) => ({
        key: session.key,
        state: session.state,
        executable: session.executable,
        profileDir: session.profileDir,
        activeWindows: [...session.windowTargetCount.values()].filter(
          (count) => count > 0,
        ).length,
        error: session.error,
      })),
    );

    runtimeState.setWindows(
      [...managedWindows.values()].map((window) => ({
        id: window.id,
        state: window.state,
        mode: window.mode,
        targets: window.targets,
        url: window.url,
        executable: window.executable,
        profileDir: window.profileDir,
        sessionKey: window.sessionKey,
        requestedByPid: window.requestedByPid,
        openedAt: window.openedAt,
        closedAt: window.closedAt,
        error: window.error,
      })),
    );
  };

  const allManagedClosed = (): boolean => {
    for (const window of managedWindows.values()) {
      if (window.state === "requested" || window.state === "open") {
        return false;
      }
    }
    return true;
  };

  const maybeShutdownWhenClosed = (): void => {
    if (!isShuttingDown && allManagedClosed()) {
      void shutdown();
    }
  };

  const registerTarget = async (
    session: ManagedSession,
    targetId: string,
  ): Promise<void> => {
    if (session.state !== "open" && session.state !== "opening") return;
    if (session.targetToWindowId.has(targetId)) return;
    try {
      const windowId = await session.monitor.getWindowIdForTarget(targetId);
      session.targetToWindowId.set(targetId, windowId);
      const next = (session.windowTargetCount.get(windowId) ?? 0) + 1;
      session.windowTargetCount.set(windowId, next);
      flushState();
    } catch {
      // Ignore race when a target disappears before lookup.
    }
  };

  const closeTrackedWindow = (windowId: number): void => {
    const requestIds = sessionRequestIdsByWindowId(windowId);
    if (!requestIds) return;
    for (const requestId of requestIds) {
      const tracked = managedWindows.get(requestId);
      if (!tracked) continue;
      tracked.state = "closed";
      tracked.closedAt = Date.now();
      managedWindows.set(requestId, tracked);
    }
    removeSessionRequestMapping(windowId);
    flushState();
    maybeShutdownWhenClosed();
  };

  const sessionRequestIdsByWindowId = (windowId: number): Set<string> | null => {
    for (const session of sessions.values()) {
      const ids = session.requestIdsByWindowId.get(windowId);
      if (ids) return ids;
    }
    return null;
  };

  const removeSessionRequestMapping = (windowId: number): void => {
    for (const session of sessions.values()) {
      if (session.requestIdsByWindowId.has(windowId)) {
        session.requestIdsByWindowId.delete(windowId);
      }
    }
  };

  const onCommandRetryExhausted = (displayLabel: string): void => {
    const msg =
      `${displayLabel} crashed ${retryPolicy.maxCrashes} times in ` +
      `${retryPolicy.windowMs}ms - leaving dead.`;
    console.error(msg);
    showNotification(name, msg);
    for (const [key, entry] of commandState.entries()) {
      if (entry.displayLabel === displayLabel) {
        commandState.set(key, { displayLabel, state: "failed" });
      }
    }
    flushState();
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
            commandState.set(key, {
              displayLabel: command.displayLabel,
              state: "running",
            });
            flushState();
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

      const managedChild = processManager.startWithRetry(
        {
          ...command.config,
          identityKey: command.identityKey,
          displayLabel: command.displayLabel,
          logKey: command.logKey,
        },
        onCommandRetryExhausted,
      );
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
      commandState.set(key, { displayLabel: command.displayLabel, state: "running" });
      flushState();
    })();

    inflightCommandEnsures.set(key, run);
    try {
      await run;
    } finally {
      inflightCommandEnsures.delete(key);
    }
  }

  const waitForWindowId = async (
    session: ManagedSession,
    beforeTargetIds: Set<string>,
    timeoutMs = 10000,
  ): Promise<number | null> => {
    const start = Date.now();

    while (Date.now() - start < timeoutMs) {
      for (const targetId of session.monitor.pageTargets.keys()) {
        if (!beforeTargetIds.has(targetId)) {
          const windowId = session.targetToWindowId.get(targetId);
          if (windowId !== undefined) return windowId;
        }
      }
      await new Promise<void>((r) => setTimeout(r, 120));
    }

    if (beforeTargetIds.size === 0) {
      for (const targetId of session.monitor.pageTargets.keys()) {
        const windowId = session.targetToWindowId.get(targetId);
        if (windowId !== undefined) return windowId;
      }
    }

    return null;
  };

  const createManagedSession = async (
    executable: string,
    profileDir: string,
    window: RuntimeWindow,
  ): Promise<ManagedSession> => {
    ensureProfileDir(profileDir);
    cleanStaleLocks(profileDir);

    const browserArgs = buildBrowserArgs(
      buildWindowLaunchArgs(window),
      profileDir,
      executable,
    );

    const browserProcess = spawn(executable, browserArgs, {
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    const monitor = new CDPMonitor();
    const sessionKey = getSessionKey(executable, profileDir);
    const session: ManagedSession = {
      key: sessionKey,
      executable,
      profileDir,
      browserProcess,
      monitor,
      targetToWindowId: new Map<string, number>(),
      windowTargetCount: new Map<number, number>(),
      requestIdsByWindowId: new Map<number, Set<string>>(),
      state: "opening",
    };

    monitor.onPageTargetCreated((target) => {
      void registerTarget(session, target.targetId);
    });

    monitor.onPageTargetDestroyed((targetId) => {
      const windowId = session.targetToWindowId.get(targetId);
      if (windowId === undefined) return;

      session.targetToWindowId.delete(targetId);
      const nextCount = (session.windowTargetCount.get(windowId) ?? 1) - 1;
      if (nextCount <= 0) {
        session.windowTargetCount.delete(windowId);
        closeTrackedWindow(windowId);
      } else {
        session.windowTargetCount.set(windowId, nextCount);
      }
      flushState();
    });

    browserProcess.on("error", (err: Error) => {
      session.state = "failed";
      session.error = err.message;
      flushState();
      showNotification(name, `Failed to start browser: ${err.message}`);
    });

    await monitor.connect(browserProcess, { timeout: 15000, profileDir });
    session.state = "open";

    if (debug) {
      console.log(
        `CDP connected for session ${session.key}. Tracking ${monitor.pageTargets.size} page target(s).`,
      );
    }

    for (const targetId of monitor.pageTargets.keys()) {
      await registerTarget(session, targetId);
    }

    monitor.onClose(() => {
      session.state = "closed";
      flushState();
      const requestIds = [...managedWindows.keys()].filter(
        (id) => managedWindows.get(id)?.sessionKey === session.key,
      );
      for (const requestId of requestIds) {
        const tracked = managedWindows.get(requestId);
        if (!tracked || tracked.state === "closed" || tracked.state === "failed") {
          continue;
        }
        tracked.state = "closed";
        tracked.closedAt = Date.now();
        managedWindows.set(requestId, tracked);
      }
      flushState();
      maybeShutdownWhenClosed();
    });

    return session;
  };

  const spawnWindowIntoSession = async (
    session: ManagedSession,
    window: RuntimeWindow,
  ): Promise<void> => {
    const args = buildWindowLaunchArgs(window);
    const focusArgs = [...args, `--user-data-dir=${session.profileDir}`];
    const proc = spawn(session.executable, focusArgs, {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    });
    proc.on("error", (err) => {
      console.error(`Failed to open app window: ${err.message}`);
    });
    proc.unref();
  };

  const openManagedWindow = async (
    window: RuntimeWindow,
    requestedByPid: number,
  ): Promise<void> => {
    const resolvedExecutable = resolveBrowserExecutable({
      executable: window.executable,
      preferBrowser: window.preferBrowser,
      logSelection: false,
    });
    const profileDir = window.profileDir ?? browserDefaults.profileDir;
    const sessionKey = getSessionKey(resolvedExecutable, profileDir);
    const requestId = `window-${++windowCounter}`;

    managedWindows.set(requestId, {
      id: requestId,
      sessionKey,
      state: "requested",
      requestedByPid,
      mode: window.mode,
      targets: [...window.targets],
      url: window.targets[0],
      executable: resolvedExecutable,
      profileDir,
    });
    flushState();

    let session = sessions.get(sessionKey);
    let beforeTargets = new Set<string>();

    if (!session) {
      session = await createManagedSession(resolvedExecutable, profileDir, window);
      sessions.set(sessionKey, session);
    } else {
      beforeTargets = new Set(session.monitor.pageTargets.keys());
      await spawnWindowIntoSession(session, window);
    }

    const windowId = await waitForWindowId(session, beforeTargets);
    if (windowId === null) {
      const tracked = managedWindows.get(requestId);
      if (tracked) {
        tracked.state = "failed";
        tracked.error = "Timed out waiting for browser window target.";
        managedWindows.set(requestId, tracked);
        flushState();
      }
      return;
    }

    const requestSet = session.requestIdsByWindowId.get(windowId) ?? new Set<string>();
    requestSet.add(requestId);
    session.requestIdsByWindowId.set(windowId, requestSet);

    const tracked = managedWindows.get(requestId);
    if (tracked) {
      tracked.state = "open";
      tracked.browserWindowId = windowId;
      tracked.openedAt = Date.now();
      managedWindows.set(requestId, tracked);
      flushState();
    }
  };

  async function openWindows(windowsToOpen: RuntimeWindow[], requestedByPid: number): Promise<void> {
    for (const window of windowsToOpen) {
      await openManagedWindow(window, requestedByPid);
    }
    maybeShutdownWhenClosed();
  }

  async function handleIPCRequest(request: InstanceIPCRequest): Promise<{
    ok: boolean;
    error?: string;
    status?: string;
  }> {
    if (request.type === "stop-owner") {
      void shutdown();
      return { ok: true };
    }

    if (request.type === "get-status") {
      return { ok: true, status: "running" };
    }

    if (request.type !== "ensure-and-open") {
      return { ok: false, error: `Unknown request type: ${request.type}` };
    }

    const commandsRaw = request.commands;
    if (!Array.isArray(commandsRaw)) {
      return { ok: false, error: "Invalid payload: commands must be an array" };
    }
    const windowsRaw = request.windows;
    if (!Array.isArray(windowsRaw)) {
      return { ok: false, error: "Invalid payload: windows must be an array" };
    }

    const parsedCommands: RuntimeCommand[] = [];
    for (let i = 0; i < commandsRaw.length; i++) {
      const raw = commandsRaw[i];
      try {
        parsedCommands.push(parseIPCCommand(raw, i));
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          error: `Invalid command in ensure payload: ${errorMessage}`,
        };
      }
    }

    const parsedWindows: RuntimeWindow[] = [];
    for (let i = 0; i < windowsRaw.length; i++) {
      const raw = windowsRaw[i];
      try {
        parsedWindows.push(parseIPCWindow(raw, i));
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          error: `Invalid window in open payload: ${errorMessage}`,
        };
      }
    }

    for (const command of parsedCommands) {
      await ensureCommand(command, "ensure");
    }

    await openWindows(parsedWindows, process.pid);

    return { ok: true };
  }

  async function shutdown(): Promise<void> {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log(`Shutting down ${name}...`);
    const errors = await runCleanupSteps([
      { name: "record shutdown", run: () => runtimeState.setStatus("shutting-down") },
      ...[...sessions.values()].flatMap((session) => [
        { name: "disconnect browser", run: () => session.monitor.disconnect() },
        { name: "stop browser", run: async () => {
          const pid = session.browserProcess.pid;
          if (!pid) return;
          if (process.platform === "win32") {
            // taskkill may report an error if the browser already exited.
            await processManager.execCmd(`taskkill /PID ${pid} /T /F`);
          } else {
            try { process.kill(-pid, "SIGTERM"); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            }
          }
        } },
      ]),
      { name: "stop commands", run: () => processManager.stopAll() },
      { name: "close instance server", run: async () => {
        const server = instanceServer;
        instanceServer = null;
        await server?.close();
      } },
      { name: "release instance lock", run: () => singleInstance.release() },
      { name: "onClose callback", run: () => onClose?.() },
    ]);
    const stateErrors = await runCleanupSteps([
      { name: "record shutdown result", run: () => runtimeState.setStatus(
        errors.length ? "failed" : "stopped",
        errors.length ? errors.map((error) => error.message).join("; ") : undefined,
      ) },
    ]);
    await new Promise<void>((r) => setTimeout(r, 300));
    process.exit(errors.length || stateErrors.length ? 1 : 0);
  }

  process.on("unhandledRejection", (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    console.error("UnhandledRejection:", reason);
    showNotification(name, `Unhandled promise rejection: ${err.message}`);
    runtimeState.setStatus("failed", err.message);
    if (onError) onError(err);
    void shutdown();
  });

  process.on("uncaughtException", (err) => {
    console.error("UncaughtException:", err);
    showNotification(name, `Uncaught exception: ${err.message}`);
    runtimeState.setStatus("failed", err.message);
    if (onError) onError(err);
    void shutdown();
  });

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  runtimeState.setStatus("starting");

  const anotherRunning = await singleInstance.isAnotherInstanceRunning();
  if (anotherRunning) {
    console.log(`${name} is already running. Requesting windows and exiting...`);

    try {
      const response = await sendInstanceRequest(
        actualMutexName,
        {
          type: "ensure-and-open",
          commands: commands.map((command) => command.config),
          windows: windows.map((window) => ({
            mode: window.mode,
            ...(window.targets.length === 1
              ? { url: window.targets[0] }
              : { urls: window.targets }),
            executable: window.executable,
            preferBrowser: window.preferBrowser,
            args: window.args,
            profileDir: window.profileDir,
          })),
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
          `Could not ensure/open in running instance: ${response.error ?? "unknown error"}`,
        );
      }
    } catch (error) {
      console.warn(
        "Could not reach running instance for ensure/open request.",
        error,
      );
    }

    runtimeState.setStatus("stopped");
    return;
  }

  const acquired = await singleInstance.acquire();
  if (!acquired) {
    console.log(`${name} is already running (lock held). Exiting...`);
    runtimeState.setStatus("stopped");
    return;
  }

  try {
    instanceServer = await startInstanceServer(actualMutexName, handleIPCRequest);

    for (const command of commands) {
      await ensureCommand(command, "strict");
    }

    await openWindows(windows, process.pid);

    runtimeState.setStatus("running");

    if (onReady) {
      onReady();
    }

    console.log(`${name} is running. Press Ctrl+C to stop.`);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`Error starting ${name}:`, error);
    showNotification(name, errorMessage);
    runtimeState.setStatus("failed", errorMessage);
    if (onError) {
      onError(error instanceof Error ? error : new Error(String(error)));
    }
    await shutdown();
  }
}

function runtimeStateDetached(
  name: string,
  actualMutexName: string,
  commands: RuntimeCommand[],
  processManager: ProcessManager,
  onError?: (error: Error) => void,
): void {
  const runtimeState = new RuntimeStateStore(name, actualMutexName, "detached");
  runtimeState.setStatus("starting");
  runtimeState.setCommands(
    commands.map((command) => ({
      identityKey: command.identityKey,
      displayLabel: command.displayLabel,
      state: "ensured",
    })),
  );

  for (const command of commands) {
    try {
      processManager.start({
        ...command.config,
        identityKey: command.identityKey,
        displayLabel: command.displayLabel,
        logKey: command.logKey,
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      runtimeState.setStatus("failed", err.message);
      if (onError) onError(err);
      return;
    }
  }

  runtimeState.setStatus("detached", undefined, "detached-launch");
}

async function runtimeServiceMode(input: {
  name: string;
  actualMutexName: string;
  commands: RuntimeCommand[];
  processManager: ProcessManager;
  onReady?: () => void;
  onClose?: () => Promise<void> | void;
  onError?: (error: Error) => void;
}): Promise<void> {
  const {
    name,
    actualMutexName,
    commands,
    processManager,
    onReady,
    onClose,
    onError,
  } = input;

  const runtimeState = new RuntimeStateStore(name, actualMutexName, "service");
  const singleInstance = new SingleInstanceGuard(actualMutexName);
  let instanceServer: { close: () => Promise<void> } | null = null;
  let shuttingDown = false;
  const ensuredCommandKeys = new Set<string>();
  const commandState = new Map<string, "running" | "failed">();

  const flushCommandState = (): void => {
    runtimeState.setCommands(
      commands.map((command) => ({
        identityKey: command.identityKey,
        displayLabel: command.displayLabel,
        state: commandState.get(command.identityKey) ?? "stopped",
      })),
    );
  };

  const ensureCommand = async (command: RuntimeCommand): Promise<void> => {
    if (ensuredCommandKeys.has(command.identityKey)) {
      commandState.set(command.identityKey, "running");
      flushCommandState();
      return;
    }

    if (command.config.portCheck) {
      const reachable = await processManager.checkPortOpen(command.config.portCheck.url);
      if (reachable) {
        ensuredCommandKeys.add(command.identityKey);
        commandState.set(command.identityKey, "running");
        flushCommandState();
        return;
      }
    }

    const managedChild = processManager.startWithRetry(
      {
        ...command.config,
        identityKey: command.identityKey,
        displayLabel: command.displayLabel,
        logKey: command.logKey,
      },
      (displayLabel) => {
        for (const command of commands) {
          if (command.displayLabel === displayLabel) {
            commandState.set(command.identityKey, "failed");
          }
        }
        flushCommandState();
        showNotification(name, `${displayLabel} retry budget exhausted.`);
      },
    );
    await waitForSpawnOutcome(managedChild, command.displayLabel);

    if (command.config.portCheck) {
      const timeout = command.config.portCheck.timeout ?? 60000;
      const ready = await processManager.waitForPort(command.config.portCheck.url, timeout);
      if (!ready) {
        throw new Error(
          `[${command.displayLabel}] Service did not become ready at ${command.config.portCheck.url} within ${timeout}ms.`,
        );
      }
    }

    ensuredCommandKeys.add(command.identityKey);
    commandState.set(command.identityKey, "running");
    flushCommandState();
  };

  const shutdown = async (reason = "explicit-stop"): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const errors = await runCleanupSteps([
      { name: "record shutdown", run: () => runtimeState.setStatus("shutting-down", undefined, reason) },
      { name: "record stopped commands", run: () => runtimeState.setCommands(
        commands.map((command) => ({
          identityKey: command.identityKey,
          displayLabel: command.displayLabel,
          state: "stopped",
        })),
      ) },
      { name: "stop commands", run: () => processManager.stopAll() },
      { name: "close instance server", run: async () => {
        const server = instanceServer;
        instanceServer = null;
        await server?.close();
      } },
      { name: "release instance lock", run: () => singleInstance.release() },
      { name: "onClose callback", run: () => onClose?.() },
    ]);
    const stateErrors = await runCleanupSteps([
      { name: "record shutdown result", run: () => runtimeState.setStatus(
        errors.length ? "failed" : "stopped",
        errors.length ? errors.map((error) => error.message).join("; ") : undefined,
        reason,
      ) },
    ]);
    if (errors.length || stateErrors.length) process.exitCode = 1;
  };

  process.on("SIGINT", () => {
    void shutdown("signal-sigint");
  });
  process.on("SIGTERM", () => {
    void shutdown("signal-sigterm");
  });

  process.on("unhandledRejection", (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    runtimeState.setStatus("failed", err.message);
    if (onError) onError(err);
    void shutdown("unhandled-rejection");
  });

  process.on("uncaughtException", (err) => {
    runtimeState.setStatus("failed", err.message);
    if (onError) onError(err);
    void shutdown("uncaught-exception");
  });

  const anotherRunning = await singleInstance.isAnotherInstanceRunning();
  if (anotherRunning) {
  const response = await sendInstanceRequest(actualMutexName, {
      type: "ensure-only",
      commands: commands.map((command) => command.config),
    }, 120000);
    if (!response.ok) {
      const err = new Error(response.error ?? "ensure-only failed");
      if (onError) onError(err);
    }
    runtimeState.setStatus("stopped", undefined, "delegated-to-owner");
    return;
  }

  const acquired = await singleInstance.acquire();
  if (!acquired) {
    runtimeState.setStatus("stopped", undefined, "lock-held");
    return;
  }

  const handleIPCRequest = async (request: InstanceIPCRequest) => {
    if (request.type === "stop-owner") {
      void shutdown("ipc-stop");
      return { ok: true };
    }
    if (request.type !== "ensure-only") {
      return { ok: false, error: `Unknown request type: ${request.type}` };
    }
    const commandsRaw = request.commands;
    if (!Array.isArray(commandsRaw)) {
      return { ok: false, error: "Invalid payload: commands must be an array" };
    }
    const parsedCommands: RuntimeCommand[] = [];
    for (let i = 0; i < commandsRaw.length; i++) {
      try {
        parsedCommands.push(parseIPCCommand(commandsRaw[i], i));
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return { ok: false, error: errorMessage };
      }
    }
    for (const command of parsedCommands) {
      await ensureCommand(command);
    }
    return { ok: true };
  };

  runtimeState.setStatus("starting");
  flushCommandState();
  instanceServer = await startInstanceServer(actualMutexName, handleIPCRequest);
  for (const command of commands) {
    await ensureCommand(command);
  }
  runtimeState.setStatus("running");
  if (onReady) onReady();
}
