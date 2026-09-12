import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LaunchMode } from "./types.js";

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

export interface RuntimeStateDoc {
  version: 1;
  runId: string;
  mode: LaunchMode;
  mutexName: string;
  name: string;
  ownerPid: number;
  startedAt: number;
  endedAt?: number;
  updatedAt: number;
  status:
    | "starting"
    | "running"
    | "shutting-down"
    | "detached"
    | "completed"
    | "failed"
    | "stopped";
  stopReason?: string;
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

function getRunId(): string {
  return `${Date.now()}-${process.pid}`;
}

export class RuntimeStateStore {
  readonly filePath: string;
  private doc: RuntimeStateDoc;

  constructor(name: string, mutexName: string, mode: LaunchMode) {
    this.filePath = getStatePath(mutexName);
    const now = Date.now();
    this.doc = {
      version: 1,
      runId: getRunId(),
      mode,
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

  setStatus(
    status: RuntimeStateDoc["status"],
    error?: string,
    stopReason?: string,
  ): void {
    this.doc.status = status;
    this.doc.error = error;
    this.doc.stopReason = stopReason;
    if (
      status === "completed" ||
      status === "failed" ||
      status === "stopped" ||
      status === "detached"
    ) {
      this.doc.endedAt = Date.now();
    }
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

export interface RuntimeStateSummary {
  filePath: string;
  runId: string;
  mode: LaunchMode;
  name: string;
  mutexName: string;
  ownerPid: number;
  status: string;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  commandCount: number;
  windowCount: number;
}

export function readRuntimeState(filePath: string): RuntimeStateSummary | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as RuntimeStateDoc;
    return {
      filePath,
      runId: parsed.runId,
      mode: parsed.mode,
      name: parsed.name,
      mutexName: parsed.mutexName,
      ownerPid: parsed.ownerPid,
      status: parsed.status,
      startedAt: parsed.startedAt,
      updatedAt: parsed.updatedAt,
      endedAt: parsed.endedAt,
      commandCount: parsed.commands.length,
      windowCount: parsed.windows.length,
    };
  } catch {
    return null;
  }
}

export function readRuntimeStateDoc(filePath: string): RuntimeStateDoc | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as RuntimeStateDoc;
  } catch {
    return null;
  }
}

export function listRuntimeStateFiles(): string[] {
  const tmp = os.tmpdir();
  try {
    return fs
      .readdirSync(tmp)
      .filter((name) => /^runapp-.*\.state\.json$/i.test(name))
      .map((name) => path.join(tmp, name));
  } catch {
    return [];
  }
}
