import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface RuntimeStateCommand {
  identityKey: string;
  displayLabel: string;
  state: "ensured" | "running" | "stopped" | "failed";
}

export interface RuntimeStateWindow {
  id: string;
  state: "requested" | "open" | "closed" | "failed";
  mode: "app" | "browser";
  targets: string[];
  url: string;
  executable: string;
  profileDir: string;
  sessionKey: string;
  requestedByPid: number;
  openedAt?: number;
  closedAt?: number;
  error?: string;
}

export interface RuntimeStateSession {
  key: string;
  state: "opening" | "open" | "closed" | "failed";
  executable: string;
  profileDir: string;
  activeWindows: number;
  error?: string;
}

interface RuntimeStateDoc {
  version: 1;
  mutexName: string;
  name: string;
  ownerPid: number;
  startedAt: number;
  updatedAt: number;
  status: "starting" | "running" | "shutting-down" | "stopped" | "error";
  commands: RuntimeStateCommand[];
  windows: RuntimeStateWindow[];
  sessions: RuntimeStateSession[];
  error?: string;
}

function getSafeName(mutexName: string): string {
  return mutexName.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function getStatePath(mutexName: string): string {
  return path.join(os.tmpdir(), `runapp-${getSafeName(mutexName)}.state.json`);
}

export class RuntimeStateStore {
  readonly filePath: string;
  private doc: RuntimeStateDoc;

  constructor(name: string, mutexName: string) {
    this.filePath = getStatePath(mutexName);
    const now = Date.now();
    this.doc = {
      version: 1,
      mutexName,
      name,
      ownerPid: process.pid,
      startedAt: now,
      updatedAt: now,
      status: "starting",
      commands: [],
      windows: [],
      sessions: [],
    };
  }

  setStatus(status: RuntimeStateDoc["status"], error?: string): void {
    this.doc.status = status;
    this.doc.error = error;
    this.flush();
  }

  setCommands(commands: RuntimeStateCommand[]): void {
    this.doc.commands = commands;
    this.flush();
  }

  setWindows(windows: RuntimeStateWindow[]): void {
    this.doc.windows = windows;
    this.flush();
  }

  setSessions(sessions: RuntimeStateSession[]): void {
    this.doc.sessions = sessions;
    this.flush();
  }

  flush(): void {
    this.doc.updatedAt = Date.now();
    const tmpPath = `${this.filePath}.tmp`;
    const content = JSON.stringify(this.doc, null, 2);
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }

  cleanup(): void {
    try {
      fs.unlinkSync(this.filePath);
    } catch {
      // Ignore missing or already removed state files.
    }
  }
}
