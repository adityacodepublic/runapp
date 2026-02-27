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
      await this.killPids(pids);
    }
    await new Promise<void>((r) => setTimeout(r, 500));
    const leftover = await this.getListeningPids(port);
    if (leftover.length > 0) {
      throw new Error(
        `Port ${port} is still in use by PID(s): ${leftover.join(", ")}`,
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

  async stopAll(): Promise<void> {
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
