import { exec, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

const isWindows = process.platform === "win32";

export class ProcessManager {
  constructor(logsDir) {
    this.logsDir = logsDir;
    this.processes = [];
    if (logsDir) {
      this.ensureDir();
    }
  }

  ensureDir() {
    if (this.logsDir && !fs.existsSync(this.logsDir)) {
      fs.mkdirSync(this.logsDir, { recursive: true });
    }
  }

  getLogPath(name) {
    if (!this.logsDir) return null;
    const sanitized = name.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();
    return `${this.logsDir}/${sanitized}.log`;
  }

  clearLog(name) {
    const logPath = this.getLogPath(name);
    if (logPath) {
      fs.writeFileSync(logPath, "", "utf8");
    }
  }

  async execCmd(command) {
    return new Promise((resolve) => {
      exec(command, { windowsHide: true }, (error, stdout, stderr) => {
        resolve({ error, stdout: stdout ?? "", stderr: stderr ?? "" });
      });
    });
  }

  async getListeningPids(port) {
    if (isWindows) {
      const { stdout } = await this.execCmd(
        `netstat -ano -p tcp | findstr :${port}`,
      );
      const pids = new Set();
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

  async killPids(pids) {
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

  async freePort(port) {
    const pids = await this.getListeningPids(port);
    if (pids.length > 0) {
      await this.killPids(pids);
    }
    await new Promise((r) => setTimeout(r, 500));
    const leftover = await this.getListeningPids(port);
    if (leftover.length > 0) {
      throw new Error(
        `Port ${port} is still in use by PID(s): ${leftover.join(", ")}`,
      );
    }
  }

  parseUrlPort(url) {
    const parsed = new URL(url);
    return { host: parsed.hostname, port: Number(parsed.port || 80) };
  }

  checkPortOpen(url) {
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

  async waitForPort(url, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await this.checkPortOpen(url)) return true;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  }

  start(config) {
    let { name, cmd, args, path: cwd, env, portCheck } = config;
    const logPath = this.getLogPath(name);

    // Support single-string command: "node dist/index.js" → cmd + args
    // cmd/args take precedence if both are provided
    if (!cmd && config.command) {
      const parts = config.command.trim().split(/\s+/);
      cmd = parts[0];
      args = parts.slice(1);
    }

    // Clear previous log if logging is enabled
    this.clearLog(name);

    const child = spawn(cmd, args, {
      cwd,
      windowsHide: true,
      detached: !isWindows, // detached on Unix for process group kill
      env: env ? { ...process.env, ...env } : process.env,
    });

    // Only pipe to log file if logsDir is provided
    if (logPath) {
      const logStream = fs.createWriteStream(logPath, { flags: "a" });
      child.stdout?.pipe(logStream);
      child.stderr?.pipe(logStream);
    }

    // Store PID and port for proper cleanup
    this.processes.push({
      name,
      process: child,
      pid: child.pid,
      port: portCheck ? new URL(portCheck.url).port : null,
      logPath,
    });

    return child;
  }

  async stopAll() {
    // Phase 1: Graceful kill
    for (const { pid } of this.processes) {
      if (!pid) continue;
      try {
        if (isWindows) {
          await this.execCmd(`taskkill /PID ${pid} /T /F`);
        } else {
          // Kill the process group (negative PID) with SIGTERM for graceful shutdown
          process.kill(-pid, "SIGTERM");
        }
      } catch {
        // Process might already be dead
      }
    }

    // Phase 2 (Unix only): Wait briefly, then SIGKILL any survivors
    if (!isWindows) {
      await new Promise((r) => setTimeout(r, 3000));
      for (const { pid } of this.processes) {
        if (!pid) continue;
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Process already dead — expected
        }
      }
    }

    // Phase 3: Fallback — explicitly free any ports that might still be in use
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
