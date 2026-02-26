import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";

/**
 * Maximum number of times connect() will retry if the WebSocket drops
 * during the initial handshake (Target.setDiscoverTargets).
 *
 * This handles Chromium's single-instance delegation: the spawned process
 * opens a debug port, emits the WS URL, then exits because an existing
 * instance took over.  On retry we re-read DevToolsActivePort which the
 * surviving instance will have written with *its* debug port.
 */
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1500;

export class CDPMonitor {
  constructor() {
    this.ws = null;
    this.pageTargets = new Map();
    this.closeCallback = null;
    this.connected = false;
    this.pendingCommands = new Map();
    this.nextId = 1;
    /** When true the close handler must not reject pending commands or
     *  fire the user-facing close callback — a retry is in progress. */
    this._retrying = false;
  }

  /**
   * Wait for the browser to emit the CDP WebSocket URL on stderr,
   * then connect and enable target discovery.
   *
   * If the WebSocket drops immediately (e.g. because the spawned browser
   * process delegated to an already-running instance and exited), we
   * retry up to MAX_RETRIES times by re-reading DevToolsActivePort.
   *
   * @param {import("node:child_process").ChildProcess} browserProcess
   * @param {{ timeout?: number, profileDir?: string }} options
   * @returns {Promise<void>}
   */
  async connect(browserProcess, { timeout = 15000, profileDir } = {}) {
    // First attempt: parse WS URL from stderr / DevToolsActivePort
    let wsUrl = await this._parseWsUrl(browserProcess, timeout, profileDir);

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        await this._connectWebSocket(wsUrl);
        await this._enableTargetDiscovery();
        // Success — target discovery completed without the WS dropping.
        return;
      } catch (err) {
        // Clean up the dead socket before retrying
        this._teardownWs();

        const isDisconnect =
          err.message === "Browser disconnected" ||
          err.message === "Not connected";

        if (!isDisconnect || attempt === MAX_RETRIES || !profileDir) {
          throw err;
        }

        console.log(
          `CDP connection dropped (attempt ${attempt + 1}/${MAX_RETRIES + 1}), ` +
            "retrying via DevToolsActivePort...",
        );

        // Wait for the surviving browser instance to (re)write the port file.
        await this._sleep(RETRY_DELAY_MS);

        const retryUrl = this._readDevToolsActivePort(profileDir);
        if (!retryUrl) {
          throw new Error(
            "Browser disconnected and DevToolsActivePort is not available for retry.",
          );
        }

        // Use the new URL for the next attempt
        wsUrl = retryUrl;
      }
    }
  }

  /**
   * Register a callback for when the browser is confirmed closed.
   * @param {() => void} callback
   */
  onClose(callback) {
    this.closeCallback = callback;
  }

  /**
   * Cleanly disconnect from the CDP WebSocket.
   */
  async disconnect() {
    this.closeCallback = null;
    this._teardownWs();
  }

  // ── Internal Methods ─────────────────────────────────────────────

  /**
   * Close the current WS and reset connection state.
   * Safe to call multiple times.
   */
  _teardownWs() {
    if (this.ws) {
      // Remove all listeners so we don't get stale close/error callbacks
      this.ws.removeAllListeners();
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.connected = false;
    this.pendingCommands.clear();
  }

  /**
   * Parse the `DevTools listening on ws://...` URL from the browser's stderr.
   *
   * Falls back to reading the DevToolsActivePort file from the profile
   * directory if stderr doesn't contain the URL within 5 seconds.
   */
  _parseWsUrl(browserProcess, timeout, profileDir) {
    return new Promise((resolve, reject) => {
      let stderr = "";
      let settled = false;

      const settle = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(filePoll);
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

      const onData = (chunk) => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          settle(() => resolve(match[1]));
        }
      };

      browserProcess.stderr?.on("data", onData);

      // If the process exits before we get the URL, fail immediately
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
      // Chromium writes this file once the debugging server is ready.
      // Format: line 1 = port, line 2 = /devtools/browser/<guid>
      const filePoll = profileDir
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

  /**
   * Read the DevToolsActivePort file synchronously and return a ws:// URL,
   * or null if the file is missing / malformed.
   */
  _readDevToolsActivePort(profileDir) {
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

  /**
   * Connect to the browser-level CDP WebSocket endpoint.
   *
   * During the connect() retry loop, an early close is expected — we set
   * _retrying so the close handler doesn't fire the user callback or
   * reject pending commands (connect() handles that itself).
   */
  _connectWebSocket(wsUrl) {
    // Mark as retrying so the close handler stays quiet
    this._retrying = true;

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false });

      ws.once("open", () => {
        this.ws = ws;
        this.connected = true;
        this._setupMessageHandler();
        this._setupCloseHandler();
        // Handshake not yet done — _retrying stays true until connect()
        // finishes successfully (it clears the flag after
        // _enableTargetDiscovery resolves).
        resolve();
      });

      ws.once("error", (err) => {
        reject(new Error(`Failed to connect to CDP: ${err.message}`));
      });
    });
  }

  /**
   * Handle incoming CDP messages (command responses + events).
   */
  _setupMessageHandler() {
    this.ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      // Command response
      if ("id" in msg && this.pendingCommands.has(msg.id)) {
        const { resolve, reject } = this.pendingCommands.get(msg.id);
        this.pendingCommands.delete(msg.id);
        if (msg.error) {
          reject(new Error(msg.error.message));
        } else {
          resolve(msg.result);
        }
        return;
      }

      // Events
      if (msg.method) {
        this._handleEvent(msg.method, msg.params);
      }
    });
  }

  /**
   * Handle the WebSocket close event — this is the primary signal
   * that the browser process is gone.
   *
   * During a connect() retry cycle (_retrying === true) we still reject
   * pending commands (so the await in connect's try/catch unwinds), but
   * we do NOT fire the user-facing close callback.
   */
  _setupCloseHandler() {
    this.ws.on("close", () => {
      this.connected = false;

      // Always reject pending commands so connect()'s await chain unwinds.
      for (const [, { reject }] of this.pendingCommands) {
        reject(new Error("Browser disconnected"));
      }
      this.pendingCommands.clear();

      // Only notify the user if we're past the initial handshake.
      if (!this._retrying) {
        this._notifyClose();
      }
    });

    this.ws.on("error", () => {
      // Errors usually precede close, ignore — close handler will fire
    });
  }

  /**
   * Handle CDP events from the browser.
   */
  _handleEvent(method, params) {
    switch (method) {
      case "Target.targetCreated": {
        const { targetInfo } = params;
        if (targetInfo.type === "page") {
          this.pageTargets.set(targetInfo.targetId, targetInfo);
        }
        break;
      }

      case "Target.targetDestroyed": {
        const { targetId } = params;
        this.pageTargets.delete(targetId);

        // macOS: Chrome stays alive after last window closes.
        // Explicitly close the browser when all page targets are gone.
        if (this.pageTargets.size === 0 && process.platform === "darwin") {
          this._send("Browser.close").catch(() => {});
        }
        break;
      }

      case "Target.targetInfoChanged": {
        const { targetInfo } = params;
        if (targetInfo.type === "page") {
          this.pageTargets.set(targetInfo.targetId, targetInfo);
        }
        break;
      }

      case "Target.targetCrashed": {
        const { targetId } = params;
        this.pageTargets.delete(targetId);

        if (this.pageTargets.size === 0 && process.platform === "darwin") {
          this._send("Browser.close").catch(() => {});
        }
        break;
      }
    }
  }

  /**
   * Enable CDP target discovery so we can track page opens/closes.
   */
  async _enableTargetDiscovery() {
    await this._send("Target.setDiscoverTargets", { discover: true });

    // Populate initial page targets
    const { targetInfos } = await this._send("Target.getTargets");
    for (const info of targetInfos) {
      if (info.type === "page") {
        this.pageTargets.set(info.targetId, info);
      }
    }

    // Handshake complete — from here on, a WS close means the browser
    // really went away and the user callback should fire.
    this._retrying = false;
  }

  /**
   * Send a CDP command and wait for the response.
   */
  _send(method, params = {}) {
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

  /**
   * Notify the close callback (idempotent).
   */
  _notifyClose() {
    if (this.closeCallback) {
      const cb = this.closeCallback;
      this.closeCallback = null;
      cb();
    }
  }

  _sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
}
