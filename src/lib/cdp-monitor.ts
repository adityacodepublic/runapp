import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";

/**
 * Maximum number of times connect() will retry if the WebSocket drops
 * during the initial handshake (Target.setDiscoverTargets).
 */
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1500;

// CDP types

interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached: boolean;
}

interface PendingCommand {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

interface CDPResponse {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message: string };
}

interface TargetCreatedParams {
  targetInfo: TargetInfo;
}

interface TargetDestroyedParams {
  targetId: string;
}

interface GetTargetsResult {
  targetInfos: TargetInfo[];
}

interface GetWindowForTargetResult {
  windowId: number;
}

export interface CDPConnectOptions {
  timeout?: number;
  profileDir?: string;
}

// CDPMonitor

export class CDPMonitor {
  private ws: WebSocket | null = null;
  /** Map of currently open page targets, keyed by targetId. */
  readonly pageTargets: Map<string, TargetInfo> = new Map();
  private closeCallback: (() => void) | null = null;
  private connected = false;
  private pendingCommands: Map<number, PendingCommand> = new Map();
  private nextId = 1;
  /**
   * Suppress the user-facing close callback while connecting or retrying.
   * Pending commands must still reject when their connection closes.
   */
  private _retrying = false;
  private disconnectRequested = false;
  private readonly pageCreatedListeners = new Set<(target: TargetInfo) => void>();
  private readonly pageDestroyedListeners = new Set<(targetId: string) => void>();

  /**
   * Wait for the browser to emit the CDP WebSocket URL on stderr, then
   * connect and enable target discovery. If the WebSocket drops immediately
   * we retry up to MAX_RETRIES by re-reading DevToolsActivePort.
   */
  async connect(
    browserProcess: ChildProcess,
    { timeout = 15000, profileDir }: CDPConnectOptions = {},
  ): Promise<void> {
    this.disconnectRequested = false;
    let wsUrl = await this._parseWsUrl(browserProcess, timeout, profileDir);

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (this.disconnectRequested) throw new Error("Browser disconnected");
      try {
        await this._connectWebSocket(wsUrl);
        await this._enableTargetDiscovery();
        return;
      } catch (err) {
        this._teardownWs();
        if (this.disconnectRequested) throw err;

        const message = err instanceof Error ? err.message : String(err);
        const isDisconnect =
          message === "Browser disconnected" || message === "Not connected";

        if (!isDisconnect || attempt === MAX_RETRIES || !profileDir) {
          throw err;
        }

        console.log(
          `CDP connection dropped (attempt ${attempt + 1}/${MAX_RETRIES + 1}), ` +
            "retrying via DevToolsActivePort...",
        );

        await this._sleep(RETRY_DELAY_MS);

        const retryUrl = this._readDevToolsActivePort(profileDir);
        if (!retryUrl) {
          throw new Error(
            "Browser disconnected and DevToolsActivePort is not available for retry.",
          );
        }

        wsUrl = retryUrl;
      }
    }
  }

  /**
   * Register a callback for when the browser is confirmed closed.
   */
  onClose(callback: () => void): void {
    this.closeCallback = callback;
  }

  onPageTargetCreated(callback: (target: TargetInfo) => void): () => void {
    this.pageCreatedListeners.add(callback);
    return () => {
      this.pageCreatedListeners.delete(callback);
    };
  }

  onPageTargetDestroyed(callback: (targetId: string) => void): () => void {
    this.pageDestroyedListeners.add(callback);
    return () => {
      this.pageDestroyedListeners.delete(callback);
    };
  }

  async getWindowIdForTarget(targetId: string): Promise<number> {
    const result = (await this._send("Browser.getWindowForTarget", {
      targetId,
    })) as GetWindowForTargetResult;
    return result.windowId;
  }

  /**
   * Cleanly disconnect from the CDP WebSocket.
   */
  async disconnect(): Promise<void> {
    this.disconnectRequested = true;
    this.closeCallback = null;
    this._teardownWs();
  }

  // ── Internal Methods ─────────────────────────────────────────────

  private _teardownWs(): void {
    this.connected = false;
    this._rejectPendingCommands();
    if (this.ws) {
      this.ws.removeAllListeners();
      // Closing can emit an asynchronous error after the normal handlers
      // have been detached. Pending requests have already been rejected.
      this.ws.on("error", () => {});
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private _rejectPendingCommands(): void {
    for (const { reject } of this.pendingCommands.values()) {
      reject(new Error("Browser disconnected"));
    }
    this.pendingCommands.clear();
  }

  private _parseWsUrl(
    browserProcess: ChildProcess,
    timeout: number,
    profileDir: string | undefined,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let stderr = "";
      let settled = false;

      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (filePoll) clearInterval(filePoll);
        browserProcess.stderr?.removeListener("data", onData);
        fn();
      };

      const timer = setTimeout(() => {
        settle(() =>
          reject(
            new Error(
              `Timed out waiting for CDP WebSocket URL (${timeout}ms). ` +
                "The browser may not support --remote-debugging-port.",
            ),
          ),
        );
      }, timeout);

      const onData = (chunk: Buffer): void => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          settle(() => resolve(match[1]));
        }
      };

      browserProcess.stderr?.on("data", onData);

      browserProcess.once("exit", (code) => {
        settle(() =>
          reject(
            new Error(
              `Browser exited (code ${code}) before CDP became available. ` +
                "Ensure --remote-debugging-port is supported and no existing instance is using the same profile directory.",
            ),
          ),
        );
      });

      // Fallback: poll the DevToolsActivePort file in the profile directory.
      const filePoll: ReturnType<typeof setInterval> | null = profileDir
        ? setInterval(() => {
            try {
              const filePath = path.join(profileDir, "DevToolsActivePort");
              const content = fs.readFileSync(filePath, "utf8").trim();
              const lines = content.split(/\r?\n/);
              if (lines.length >= 2 && lines[0] && lines[1]) {
                const port = lines[0].trim();
                const wsPath = lines[1].trim();
                const wsUrl = `ws://127.0.0.1:${port}${wsPath}`;
                settle(() => resolve(wsUrl));
              }
            } catch {
              // File doesn't exist yet — keep polling
            }
          }, 500)
        : null;
    });
  }

  private _readDevToolsActivePort(profileDir: string): string | null {
    try {
      const filePath = path.join(profileDir, "DevToolsActivePort");
      const content = fs.readFileSync(filePath, "utf8").trim();
      const lines = content.split(/\r?\n/);
      if (lines.length >= 2 && lines[0] && lines[1]) {
        const port = lines[0].trim();
        const wsPath = lines[1].trim();
        return `ws://127.0.0.1:${port}${wsPath}`;
      }
    } catch {
      // File doesn't exist or is unreadable
    }
    return null;
  }

  private _connectWebSocket(wsUrl: string): Promise<void> {
    this._retrying = true;

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false });

      ws.once("open", () => {
        if (this.disconnectRequested) {
          ws.close();
          reject(new Error("Browser disconnected"));
          return;
        }
        this.ws = ws;
        this.connected = true;
        this._setupMessageHandler(ws);
        this._setupCloseHandler(ws);
        resolve();
      });

      ws.once("error", (err: Error) => {
        // Reset the flag here so a permanent connection failure doesn't leave
        // _retrying stuck as true for the lifetime of this object.
        this._retrying = false;
        reject(new Error(`Failed to connect to CDP: ${err.message}`));
      });
    });
  }

  private _setupMessageHandler(ws: WebSocket): void {
    ws.on("message", (raw: WebSocket.RawData) => {
      let msg: CDPResponse;
      try {
        msg = JSON.parse(raw.toString()) as CDPResponse;
      } catch {
        return;
      }

      if (msg.id !== undefined && this.pendingCommands.has(msg.id)) {
        const { resolve, reject } = this.pendingCommands.get(msg.id)!;
        this.pendingCommands.delete(msg.id);
        if (msg.error) {
          reject(new Error(msg.error.message));
        } else {
          resolve(msg.result);
        }
        return;
      }

      if (msg.method) {
        this._handleEvent(msg.method, msg.params);
      }
    });
  }

  private _setupCloseHandler(ws: WebSocket): void {
    ws.on("close", () => {
      this.connected = false;

      this._rejectPendingCommands();

      if (!this._retrying) {
        this._notifyClose();
      }
    });

    ws.on("error", () => {
      // Errors usually precede close — close handler will fire
    });
  }

  private _handleEvent(method: string, params: unknown): void {
    switch (method) {
      case "Target.targetCreated": {
        const { targetInfo } = params as TargetCreatedParams;
        if (targetInfo.type === "page") {
          this.pageTargets.set(targetInfo.targetId, targetInfo);
          for (const listener of this.pageCreatedListeners) {
            listener(targetInfo);
          }
        }
        break;
      }

      case "Target.targetDestroyed": {
        const { targetId } = params as TargetDestroyedParams;
        this.pageTargets.delete(targetId);
        for (const listener of this.pageDestroyedListeners) {
          listener(targetId);
        }

        if (this.pageTargets.size === 0 && process.platform === "darwin") {
          this._send("Browser.close").catch(() => {});
        }
        break;
      }

      case "Target.targetInfoChanged": {
        const { targetInfo } = params as TargetCreatedParams;
        if (targetInfo.type === "page") {
          this.pageTargets.set(targetInfo.targetId, targetInfo);
        }
        break;
      }

      case "Target.targetCrashed": {
        const { targetId } = params as TargetDestroyedParams;
        this.pageTargets.delete(targetId);
        for (const listener of this.pageDestroyedListeners) {
          listener(targetId);
        }

        if (this.pageTargets.size === 0 && process.platform === "darwin") {
          this._send("Browser.close").catch(() => {});
        }
        break;
      }
    }
  }

  private async _enableTargetDiscovery(): Promise<void> {
    await this._send("Target.setDiscoverTargets", { discover: true });

    const { targetInfos } = (await this._send(
      "Target.getTargets",
    )) as GetTargetsResult;
    for (const info of targetInfos) {
      if (info.type === "page") {
        this.pageTargets.set(info.targetId, info);
      }
    }

    this._retrying = false;
  }

  private _send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.ws || !this.connected) {
        reject(new Error("Not connected"));
        return;
      }

      const id = this.nextId++;
      this.pendingCommands.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private _notifyClose(): void {
    if (this.closeCallback) {
      const cb = this.closeCallback;
      this.closeCallback = null;
      cb();
    }
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
}
