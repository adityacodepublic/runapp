import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface LockData {
  pid: number;
  startedAt: number;
}

/**
 * Cross-platform single-instance guard using a lock file with PID validation.
 *
 * Strategy:
 *  1. A lock file is written to `os.tmpdir()` containing `{ pid, startedAt }`.
 *  2. To check if another instance is running, the lock file is read and the
 *     stored PID is tested for liveness via `process.kill(pid, 0)`.
 *  3. Stale lock files (left behind after a crash / SIGKILL) are detected
 *     because the recorded PID is no longer alive.
 *  4. The lock file is cleaned up on graceful exit via `process.on('exit')`.
 *
 * Works on Windows, macOS, and Linux with zero dependencies.
 */
export class SingleInstanceGuard {
  private readonly lockPath: string;
  private acquired = false;
  private exitHandler: (() => void) | null = null;

  constructor(mutexName: string) {
    // Sanitise the name so it is safe as a filename on every OS.
    const safeName = mutexName.replace(/[^a-zA-Z0-9_-]/g, "_");
    this.lockPath = path.join(os.tmpdir(), `${safeName}.lock`);
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Check whether another living process already holds the lock.
   *
   * Returns `true` if another instance is running, `false` otherwise.
   * A stale lock file (PID no longer alive) is treated as "not running".
   */
  async isAnotherInstanceRunning(): Promise<boolean> {
    const lock = this.readLock();
    if (!lock) return false;

    // Don't consider ourselves as "another" instance.
    if (lock.pid === process.pid) return false;

    return this.isPidAlive(lock.pid);
  }

  /**
   * Acquire the single-instance lock.
   *
   * 1. Attempt an exclusive create (`wx` flag) so we never silently overwrite
   *    a lock held by a living process.
   * 2. If the file already exists, verify the PID inside. If the PID is dead
   *    (stale lock after crash) we replace it. If alive, acquisition fails.
   * 3. Register a `process.on('exit')` handler to auto-clean the lock file.
   *
   * Returns `true` on success, `false` if another instance holds the lock.
   */
  async acquire(): Promise<boolean> {
    const data: LockData = { pid: process.pid, startedAt: Date.now() };
    const content = JSON.stringify(data);

    // Fast path — exclusive create succeeds when no lock file exists.
    try {
      fs.writeFileSync(this.lockPath, content, { flag: "wx" });
      this.registerCleanup();
      this.acquired = true;
      return true;
    } catch {
      // EEXIST — a lock file already exists; fall through.
    }

    // A lock file exists. Read it and decide.
    const existing = this.readLock();

    if (existing) {
      // Same PID — we already hold the lock (re-entrant call).
      if (existing.pid === process.pid) {
        this.acquired = true;
        return true;
      }

      // Another process is still alive — cannot acquire.
      if (this.isPidAlive(existing.pid)) {
        return false;
      }
    }

    // The existing lock is stale (or unreadable). Overwrite it.
    try {
      fs.writeFileSync(this.lockPath, content, { mode: 0o644 });
      this.registerCleanup();
      this.acquired = true;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Release the lock by removing the lock file.
   *
   * Only deletes the file when *our* PID still owns it, preventing us from
   * accidentally removing a lock that another instance just acquired.
   */
  release(): void {
    if (!this.acquired) return;

    try {
      const lock = this.readLock();
      if (lock && lock.pid === process.pid) {
        fs.unlinkSync(this.lockPath);
      }
    } catch {
      // Lock file may already be gone — that's fine.
    }

    this.deregisterCleanup();
    this.acquired = false;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * Read and parse the lock file. Returns `null` if the file is missing,
   * empty, or contains malformed JSON.
   */
  private readLock(): LockData | null {
    try {
      const raw = fs.readFileSync(this.lockPath, "utf-8");
      const data = JSON.parse(raw) as LockData;

      if (typeof data.pid !== "number" || typeof data.startedAt !== "number") {
        return null;
      }

      return data;
    } catch {
      return null;
    }
  }

  /**
   * Check whether a process with the given PID is currently alive.
   *
   * `process.kill(pid, 0)` sends signal 0 (no-op) which just tests for
   * existence. This works on Windows, macOS, and Linux.
   *
   * On Windows, `process.kill(pid, 0)` throws with code `ESRCH` if the
   * process does not exist, matching the POSIX behaviour that Node.js
   * normalises across platforms.
   */
  private isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Register a `process.on('exit')` handler that removes the lock file.
   * This is the safety net for cases where `release()` is never called
   * explicitly (e.g. an unhandled exception triggers process exit).
   */
  private registerCleanup(): void {
    if (this.exitHandler) return;

    this.exitHandler = () => {
      try {
        const lock = this.readLock();
        if (lock && lock.pid === process.pid) {
          fs.unlinkSync(this.lockPath);
        }
      } catch {
        // Best-effort cleanup.
      }
    };

    process.on("exit", this.exitHandler);
  }

  /**
   * Remove the previously registered exit handler.
   */
  private deregisterCleanup(): void {
    if (this.exitHandler) {
      process.removeListener("exit", this.exitHandler);
      this.exitHandler = null;
    }
  }
}
