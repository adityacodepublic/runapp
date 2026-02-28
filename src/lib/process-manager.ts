import { exec, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

const isWindows = process.platform === "win32";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface PortCheck {
  url: string;
  timeout?: number;
}

/** Structured form: explicit cmd + args array. */
interface ProcessConfigStructured {
  name: string;
  cmd: string;
  args: string[];
  /** Single-string command is not used when cmd is provided. */
  command?: never;
  path?: string;
  env?: Record<string, string>;
  portCheck?: PortCheck;
}

/** Shorthand form: single string command (auto-split on whitespace). */
interface ProcessConfigCommand {
  name: string;
  command: string;
  /** Explicit cmd/args are not used when command string is provided. */
  cmd?: never;
  args?: never;
  path?: string;
  env?: Record<string, string>;
  portCheck?: PortCheck;
}

export type ProcessConfig = ProcessConfigStructured | ProcessConfigCommand;

interface ManagedProcess {
  name: string;
  process: ChildProcess;
  pid: number | undefined;
  port: string | null;
  logPath: string | null;
}

interface RetryState {
  config: ProcessConfig;
  /** Epoch-ms timestamps of each crash within the current window. */
  crashTimestamps: number[];
}

const RETRY_MAX = 10;
const RETRY_WINDOW_MS = 60_000;
const RETRY_BACKOFF_MS = 1_000;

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
  /** Set to true during stopAll() so exit listeners skip retry logic. */
  private stopping = false;

  constructor(logsDir?: string) {
    this.logsDir = logsDir;
    if (logsDir) {
      this.ensureDir();
    }
  }

  private ensureDir(): void {
    if (this.logsDir && !fs.existsSync(this.logsDir)) {
      fs.mkdirSync(this.logsDir, { recursive: true });
    }
  }

  private getLogPath(name: string): string | null {
    if (!this.logsDir) return null;
    const sanitized = name.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();
    return `${this.logsDir}/${sanitized}.log`;
  }

  private clearLog(name: string): void {
    const logPath = this.getLogPath(name);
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
    const { name, path: cwd, env, portCheck } = config;
    const logPath = this.getLogPath(name);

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

    this.clearLog(name);

    const child = spawn(cmd, args, {
      cwd,
      windowsHide: true,
      detached: !isWindows,
      env: env ? { ...process.env, ...env } : process.env,
    });

    if (logPath) {
      const logStream = fs.createWriteStream(logPath, { flags: "a" });
      child.stdout?.pipe(logStream);
      child.stderr?.pipe(logStream);
    }

    this.processes.push({
      name,
      process: child,
      pid: child.pid,
      port: portCheck ? new URL(portCheck.url).port : null,
      logPath,
    });

    return child;
  }

  /**
   * Start a process and automatically restart it if it crashes.
   *
   * Retry policy:
   *   - Up to RETRY_MAX (10) restarts within a RETRY_WINDOW_MS (60 s) sliding window.
   *   - Each crash records a timestamp; entries older than the window are pruned before counting.
   *   - When the limit is exhausted, `onExhausted(name)` is called and the process is left dead.
   *   - No retry fires while stopAll() is in progress.
   *   - If the config has a portCheck, the launcher waits for the port to become available
   *     after each restart (same timeout as the initial startup).
   */
  startWithRetry(
    config: ProcessConfig,
    onExhausted: (name: string) => void,
  ): ChildProcess {
    // Initialise retry state for this process name (reset on every call so
    // that a fresh startWithRetry after stopAll starts with a clean window).
    this.retryStates.set(config.name, { config, crashTimestamps: [] });

    const attach = (child: ChildProcess): void => {
      child.once("exit", (code, signal) => {
        if (this.stopping) return;

        const state = this.retryStates.get(config.name);
        if (!state) return;

        const now = Date.now();
        // Prune timestamps outside the sliding window
        state.crashTimestamps = state.crashTimestamps.filter(
          (t) => now - t < RETRY_WINDOW_MS,
        );
        state.crashTimestamps.push(now);

        const attempts = state.crashTimestamps.length;
        console.error(
          `[${config.name}] process exited (code=${code ?? "null"}, signal=${signal ?? "null"}). ` +
            `Crash ${attempts}/${RETRY_MAX} in the last ${RETRY_WINDOW_MS / 1000}s.`,
        );

        if (attempts >= RETRY_MAX) {
          onExhausted(config.name);
          return;
        }

        console.log(`[${config.name}] Restarting in ${RETRY_BACKOFF_MS}ms...`);

        setTimeout(() => {
          if (this.stopping) return;

          // Remove the stale entry from the managed list before re-spawning
          this.processes = this.processes.filter((p) => p.process !== child);

          const newChild = this.start(config);
          attach(newChild);

          // If there is a portCheck, wait for the port in the background.
          // We intentionally do NOT block here — a failure to reach the port
          // is surfaced by the process exiting again, which re-enters this handler.
          if (config.portCheck) {
            const { url, timeout = 60_000 } = config.portCheck;
            this.waitForPort(url, timeout).then((ready) => {
              if (!ready && !this.stopping) {
                console.error(
                  `[${config.name}] Port not ready after restart (${url}). ` +
                    `Will retry if the process crashes again.`,
                );
              }
            });
          }
        }, RETRY_BACKOFF_MS);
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
