import { exec, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

const isWindows = process.platform === "win32";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface PortCheck {
  /** Full URL whose port is polled — e.g. `"http://localhost:3000"`. */
  url: string;
  /** How long to wait in milliseconds before timing out (default: 60 000). */
  timeout?: number;
}

export interface RetryPolicy {
  /** Max crashes allowed inside `windowMs` before retries stop. */
  maxCrashes: number;
  /** Sliding stability window used for crash budget reset. */
  windowMs: number;
  /** Delay before attempting a restart after crash. */
  restartDelayMs: number;
}

const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxCrashes: 10,
  windowMs: 60_000,
  restartDelayMs: 1_000,
};

/** Structured form: explicit cmd + args array. */
interface ProcessConfigBase {
  identityKey: string;
  displayLabel: string;
  logKey: string;
  path?: string;
  env?: Record<string, string>;
  portCheck?: PortCheck;
}

interface ProcessConfigStructured extends ProcessConfigBase {
  cmd: string;
  args: string[];
  /** Single-string command is not used when cmd is provided. */
  command?: never;
}

/** Shorthand form: single string command (auto-split on whitespace). */
interface ProcessConfigCommand extends ProcessConfigBase {
  command: string;
  /** Explicit cmd/args are not used when command string is provided. */
  cmd?: never;
  args?: never;
}

export type ProcessConfig = ProcessConfigStructured | ProcessConfigCommand;

interface ManagedProcess {
  identityKey: string;
  logKey: string;
  displayLabel: string;
  process: ChildProcess;
  pid: number | undefined;
  port: string | null;
  logPath: string | null;
}

interface RetryState {
  config: ProcessConfig;
  /** Crash timestamps within the current window. */
  crashTimestamps: number[];
  /**
   * Start of the current retry budget window.
   * Resets to `now` whenever the process has been stable for >= windowMs.
   */
  windowStart: number;
  /** True while a restart is already scheduled — prevents duplicate restart chains. */
  retrying: boolean;
  /** The currently active child process — exit events from stale children are ignored. */
  activeChild: ChildProcess | null;
}

interface ExecResult {
  error: Error | null;
  stdout: string;
  stderr: string;
}

// ---------------------------------------------------------------------------
// ProcessManager
// ---------------------------------------------------------------------------

export class ProcessManager {
  private logsDir: string | undefined;
  private processes: ManagedProcess[] = [];
  private retryStates = new Map<string, RetryState>();
  private retryPolicy: RetryPolicy;
  // True during stopAll() so exit listeners skip retry logic.
  private stopping = false;

  constructor(logsDir?: string, retryPolicy?: RetryPolicy) {
    this.logsDir = logsDir;
    this.retryPolicy = retryPolicy ?? DEFAULT_RETRY_POLICY;
    if (logsDir) {
      this.ensureDir();
    }
  }

  private ensureDir(): void {
    if (this.logsDir && !fs.existsSync(this.logsDir)) {
      fs.mkdirSync(this.logsDir, { recursive: true });
    }
  }

  private getLogPath(logKey: string): string | null {
    if (!this.logsDir) return null;
    const sanitized = logKey.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();
    return `${this.logsDir}/${sanitized}.log`;
  }

  private clearLog(logKey: string): void {
    const logPath = this.getLogPath(logKey);
    if (logPath) {
      fs.writeFileSync(logPath, "", "utf8");
    }
  }

  async execCmd(command: string): Promise<ExecResult> {
    return new Promise((resolve) => {
      exec(command, { windowsHide: true }, (error, stdout, stderr) => {
        resolve({ error, stdout: stdout ?? "", stderr: stderr ?? "" });
      });
    });
  }

  async getListeningPids(port: number): Promise<string[]> {
    if (isWindows) {
      const { stdout } = await this.execCmd(
        `netstat -ano -p tcp | findstr :${port}`,
      );
      const pids = new Set<string>();
      const lines = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      for (const line of lines) {
        if (!line.toUpperCase().includes("LISTENING")) continue;
        const parts = line.split(/\s+/);
        const pid = parts[parts.length - 1];
        if (/^\d+$/.test(pid)) {
          pids.add(pid);
        }
      }
      return [...pids];
    }

    // macOS / Linux: use lsof
    const { stdout } = await this.execCmd(
      `lsof -ti:${port} -sTCP:LISTEN 2>/dev/null`,
    );
    const pids = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^\d+$/.test(line));
    return pids;
  }

  async killPids(pids: string[]): Promise<void> {
    for (const pid of pids) {
      try {
        if (isWindows) {
          await this.execCmd(`taskkill /PID ${pid} /T /F`);
        } else {
          process.kill(Number(pid), "SIGKILL");
        }
      } catch {
        // Process may already be dead
      }
    }
  }

  async freePort(port: number): Promise<void> {
    const pids = await this.getListeningPids(port);
    if (pids.length > 0) {
      throw new Error(
        `Port ${port} is already in use by PID(s): ${pids.join(", ")}. ` +
          `Stop the other process before starting this app.`,
      );
    }
  }

  private parseUrlPort(url: string): { host: string; port: number } {
    const parsed = new URL(url);
    return { host: parsed.hostname, port: Number(parsed.port || 80) };
  }

  checkPortOpen(url: string): Promise<boolean> {
    const { host, port } = this.parseUrlPort(url);
    return new Promise((resolve) => {
      const socket = new net.Socket();
      const timeout = setTimeout(() => {
        socket.destroy();
        resolve(false);
      }, 2000);
      socket.once("error", () => {
        clearTimeout(timeout);
        resolve(false);
      });
      socket.connect(port, host, () => {
        clearTimeout(timeout);
        socket.end();
        resolve(true);
      });
    });
  }

  async waitForPort(url: string, timeoutMs: number): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await this.checkPortOpen(url)) return true;
      await new Promise<void>((r) => setTimeout(r, 1000));
    }
    return false;
  }

  start(config: ProcessConfig): ChildProcess {
    const { displayLabel, logKey, path: cwd, env, portCheck } = config;
    const logPath = this.getLogPath(logKey);

    // Resolve cmd + args from either form
    let cmd: string;
    let args: string[];

    if (config.cmd !== undefined) {
      cmd = config.cmd;
      args = config.args;
    } else {
      const parts = config.command.trim().split(/\s+/);
      cmd = parts[0];
      args = parts.slice(1);
    }

    this.clearLog(logKey);

    const child = spawn(cmd, args, {
      cwd,
      windowsHide: true,
      detached: !isWindows,
      env: env ? { ...process.env, ...env } : process.env,
    });

    child.once("error", (err) => {
      console.error(`[${displayLabel}] spawn error:`, err);
    });

    if (logPath) {
      const logStream = fs.createWriteStream(logPath, { flags: "a" });
      child.stdout?.pipe(logStream);
      child.stderr?.pipe(logStream);
    }

    this.processes.push({
      identityKey: config.identityKey,
      logKey: config.logKey,
      displayLabel,
      process: child,
      pid: child.pid,
      port: portCheck ? new URL(portCheck.url).port : null,
      logPath,
    });

    return child;
  }

  /**
   * Poll until the port at `url` is no longer bound (i.e. the previous process
   * has fully released it), or until `timeoutMs` elapses.
   */
  private async waitForPortFree(url: string, timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!(await this.checkPortOpen(url))) return;
      await new Promise<void>((r) => setTimeout(r, 200));
    }
  }

  /**
   * Start a process and restart it on crashes according to a retry budget.
   * Budget: maxCrashes restarts per windowMs. Window resets after stability.
   * When exhausted, `onExhausted(displayLabel)` is called. Port checks delay restarts.
   */
  startWithRetry(
    config: ProcessConfig,
    onExhausted: (displayLabel: string) => void,
  ): ChildProcess {
    const now = Date.now();
    this.retryStates.set(config.logKey, {
      config,
      crashTimestamps: [],
      windowStart: now,
      retrying: false,
      activeChild: null,
    });

    const attach = (child: ChildProcess): void => {
      // Mark this child as the active one before attaching the exit listener
      const state = this.retryStates.get(config.logKey);
      if (state) state.activeChild = child;

      const handleFailure = (
        code: number | null,
        signal: NodeJS.Signals | null,
        error?: Error,
      ): void => {
        if (this.stopping) return;

        const state = this.retryStates.get(config.logKey);
        if (!state) return;

        // Stale-child guard: if a newer child has already been spawned,
        // this event is from an old process (late OS delivery) — ignore it.
        if (state.activeChild !== child) return;

        // Re-entrancy guard — one restart chain at a time
        if (state.retrying) return;

        const { maxCrashes, windowMs, restartDelayMs } = this.retryPolicy;
        const crashTime = Date.now();
        const elapsed = crashTime - state.windowStart;

        // Stability-reset: if stable for >= windowMs, reset the budget.
        if (elapsed >= windowMs) {
          state.crashTimestamps = [];
          state.windowStart = crashTime;
        }

        state.crashTimestamps.push(crashTime);
        const attempts = state.crashTimestamps.length;

        if (error) {
          console.error(
            `[${config.displayLabel}] process spawn error (${error.message}). ` +
              `Crash ${attempts}/${maxCrashes} in current window.`,
          );
        } else {
          console.error(
            `[${config.displayLabel}] process exited (code=${code ?? "null"}, signal=${signal ?? "null"}). ` +
              `Crash ${attempts}/${maxCrashes} in current window.`,
          );
        }

        if (attempts >= maxCrashes) {
          onExhausted(config.displayLabel);
          return;
        }

        state.retrying = true;
        console.log(
          `[${config.displayLabel}] Restarting in ${restartDelayMs}ms...`,
        );

        setTimeout(() => {
          // Execute async restart logic and log any unexpected errors.
          (async () => {
            if (this.stopping) {
              state.retrying = false;
              return;
            }

            // Bug 2 fix: wait for port to be released before spawning replacement.
            if (config.portCheck) {
              await this.waitForPortFree(config.portCheck.url, 10_000);
            }

            if (this.stopping) {
              state.retrying = false;
              return;
            }

            // Remove the stale entry from the managed list before re-spawning
            this.processes = this.processes.filter((p) => p.process !== child);

            const newChild = this.start(config);
            // activeChild is also updated inside attach(), but set it here first
            // so there is zero gap between spawn and the stale-child guard activating.
            state.activeChild = newChild;
            attach(newChild);

            // Hold the re-entrancy guard for a short settle period after spawn so
            // that a near-instant crash of the new child doesn't race back through
            // the exit handler before this restart chain is fully complete.
            setTimeout(() => {
              state.retrying = false;
            }, restartDelayMs);

            // If there is a portCheck, wait for the port to become ready in the
            // background — purely informational, does not affect the retrying flag.
            if (config.portCheck) {
              const { url, timeout = 60_000 } = config.portCheck;
              this.waitForPort(url, timeout)
                .then((ready) => {
                  if (!ready && !this.stopping) {
                    console.error(
                      `[${config.displayLabel}] Port not ready after restart (${url}). ` +
                        `Will retry if the process crashes again.`,
                    );
                  }
                })
                .catch((err: unknown) => {
                  console.error(
                    `[${config.displayLabel}] waitForPort error after restart:`,
                    err,
                  );
                });
            }
          })().catch((err: unknown) => {
            console.error(
              `[${config.displayLabel}] Unexpected error during restart:`,
              err,
            );
            state.retrying = false;
          });
        }, restartDelayMs);
      };

      child.once("exit", (code, signal) => {
        handleFailure(code, signal);
      });

      child.once("error", (err) => {
        handleFailure(null, null, err);
      });
    };

    const child = this.start(config);
    attach(child);
    return child;
  }

  async stopAll(): Promise<void> {
    this.stopping = true;

    // Phase 1: Graceful kill
    for (const { pid } of this.processes) {
      if (!pid) continue;
      try {
        if (isWindows) {
          await this.execCmd(`taskkill /PID ${pid} /T /F`);
        } else {
          process.kill(-pid, "SIGTERM");
        }
      } catch {
        // Process might already be dead
      }
    }

    // Phase 2 (Unix only): Wait briefly, then SIGKILL any survivors
    if (!isWindows) {
      await new Promise<void>((r) => setTimeout(r, 3000));
      for (const { pid } of this.processes) {
        if (!pid) continue;
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Process already dead — expected
        }
      }
    }

    // Phase 3: Fallback — free any ports still in use
    for (const { port } of this.processes) {
      if (port) {
        try {
          await this.freePort(Number.parseInt(port, 10));
        } catch {
          // Port might already be free
        }
      }
    }

    this.processes = [];
  }
}
