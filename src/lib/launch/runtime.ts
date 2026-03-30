import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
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
import { buildBrowserArgs } from "./browser.js";
import { cleanStaleLocks, ensureProfileDir } from "./profile.js";
import {
  classifyEnsureActionableError,
  parseIPCCommand,
} from "./validation.js";
import type { RuntimeCommand } from "./types.js";

interface RuntimeHooks {
  onReady?: () => void;
  onClose?: () => Promise<void> | void;
  onError?: (error: Error) => void;
}

export interface LaunchRuntimeInput extends RuntimeHooks {
  name: string;
  args: string[];
  profileDir: string;
  resolvedExecutable: string;
  actualMutexName: string;
  commands: RuntimeCommand[];
  logsDir?: string;
  debug: boolean;
  retryPolicy: RetryPolicy;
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

export async function runLaunchRuntime(input: LaunchRuntimeInput): Promise<void> {
  const {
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
  } = input;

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

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  async function openApp(): Promise<ChildProcess> {
    const maxAttempts = 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const browserArgs = buildBrowserArgs(
        args,
        profileDir,
        resolvedExecutable,
      );

      const proc = spawn(resolvedExecutable, browserArgs, {
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });

      proc.on("error", (err: Error) => {
        console.error(`Failed to start browser: ${err.message}`);
        if (onError) onError(err);
        void shutdown();
      });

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

    try {
      const focusArgs = [...args, `--user-data-dir=${profileDir}`];
      const proc = spawn(resolvedExecutable, focusArgs, {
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

  const acquired = await singleInstance.acquire();
  if (!acquired) {
    console.log(`${name} is already running (lock held). Exiting...`);
    return;
  }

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
