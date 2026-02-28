import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

/**
 * Sanitize a string for safe embedding inside single-quoted PowerShell strings
 * and shell arguments. Strips characters that could break out of the string.
 */
export function sanitize(value: string): string {
  return value.replace(/['"\\`\n\r]/g, " ").slice(0, 200);
}

/** Cache the WSL detection result so /proc/version is only read once. */
let _isWSL: boolean | undefined;

/**
 * Returns true when running inside Windows Subsystem for Linux.
 * Result is cached after the first call.
 */
export function isWSL(): boolean {
  if (_isWSL === undefined) {
    if (process.platform !== "linux") {
      _isWSL = false;
    } else if (os.release().toLowerCase().includes("microsoft")) {
      // Kernel release string contains "microsoft" on WSL 1 and WSL 2.
      // Faster than reading /proc/version since it's already in memory.
      _isWSL = true;
    } else {
      try {
        const version = fs.readFileSync("/proc/version", "utf8");
        _isWSL = /microsoft|wsl/i.test(version);
      } catch {
        _isWSL = false;
      }
    }
  }
  return _isWSL;
}

/**
 * Resolve a temp directory path that is accessible to both the current
 * process and to powershell.exe. On native Windows, os.tmpdir() works.
 * On WSL, os.tmpdir() returns a Linux path (e.g. /tmp) that PowerShell
 * can't read, so we find the Windows %TEMP% directory via /mnt/c/...
 */
export function getWindowsTempDir(): string {
  if (process.platform === "win32") {
    return os.tmpdir();
  }
  // WSL: resolve Windows %TEMP% path
  // cmd.exe /c echo %TEMP% returns the Windows-native path; convert it.
  try {
    const winPath = spawnSync("cmd.exe", ["/c", "echo", "%TEMP%"], {
      windowsHide: true,
      timeout: 5000,
    })
      .stdout.toString()
      .trim();
    if (winPath) {
      const wslPath = spawnSync("wslpath", [winPath], { timeout: 5000 })
        .stdout.toString()
        .trim();
      if (wslPath && fs.existsSync(wslPath)) return wslPath;
    }
  } catch {
    // Fall through
  }
  // Fallback: common default
  const fallback = `/mnt/c/Users/${os.userInfo().username}/AppData/Local/Temp`;
  if (fs.existsSync(fallback)) return fallback;
  return os.tmpdir();
}

/**
 * Convert a WSL path (e.g. /mnt/c/...) to a Windows path (C:\...) for
 * passing to powershell.exe -File.
 */
export function toWindowsPath(wslPath: string): string {
  if (process.platform === "win32") return wslPath;
  try {
    const winPath = spawnSync("wslpath", ["-w", wslPath], { timeout: 5000 })
      .stdout.toString()
      .trim();
    if (winPath) return winPath;
  } catch {
    // Fall through
  }
  return wslPath;
}
