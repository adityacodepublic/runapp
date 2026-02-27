import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Sanitize a string for safe embedding inside single-quoted PowerShell strings
 * and shell arguments. Strips characters that could break out of the string.
 */
function sanitize(value: string): string {
  return value.replace(/['"\\`\n\r]/g, " ").slice(0, 200);
}

/** Cache the WSL detection result so /proc/version is only read once. */
let _isWSL: boolean | undefined;
function isWSL(): boolean {
  if (_isWSL === undefined) {
    if (process.platform !== "linux") {
      _isWSL = false;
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
 * Build the PowerShell script content for a Windows Runtime toast.
 * Uses .Item() instead of [] to avoid PowerShell live-collection
 * enumeration bug when AppendChild mutates the node list.
 */
function buildWindowsToastScript(title: string, message: string): string {
  return [
    `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null`,
    `$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent(1)`,
    `$nodes = $xml.GetElementsByTagName('text')`,
    `$t = $nodes.Item(0); $b = $nodes.Item(1)`,
    `$t.AppendChild($xml.CreateTextNode('${title}')) | Out-Null`,
    `$b.AppendChild($xml.CreateTextNode('${message}')) | Out-Null`,
    `$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)`,
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Windows.SystemToast.Default').Show($toast)`,
  ].join("\n");
}

/**
 * Resolve a temp directory path that is accessible to both the current
 * process and to powershell.exe. On native Windows, os.tmpdir() works.
 * On WSL, os.tmpdir() returns a Linux path (e.g. /tmp) that PowerShell
 * can't read, so we find the Windows %TEMP% directory via /mnt/c/...
 */
function getWindowsTempDir(): string {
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
function toWindowsPath(wslPath: string): string {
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

/**
 * Show a best-effort native OS notification. Errors are silently swallowed
 * so a notification failure never affects the main process.
 *
 * Platform support:
 *   Windows 10+   — PowerShell Windows Runtime toast (synchronous)
 *   WSL           — Same as Windows (calls powershell.exe on the Windows side)
 *   macOS         — osascript display notification
 *   Linux         — notify-send (requires libnotify, available on most desktops)
 *
 * On Windows / WSL the call is synchronous (spawnSync) because the parent
 * process may call process.exit() shortly after. A fire-and-forget spawn
 * would be killed by the Windows job object teardown before PowerShell has
 * time to hand off the toast to the notification system.
 *
 * The PowerShell script is written to a temp .ps1 file and executed with
 * -File to avoid shell escaping issues (especially on WSL where bash would
 * strip $ signs from inline -Command strings).
 *
 * On macOS / Linux the call is fire-and-forget (spawn + unref) since those
 * platforms don't have the job object problem.
 */
export function showNotification(title: string, message: string): void {
  const t = sanitize(title);
  const m = sanitize(message);

  try {
    if (process.platform === "win32" || isWSL()) {
      // Write script to a temp .ps1 file on the Windows filesystem so
      // powershell.exe can read it from both native Windows and WSL.
      const tmpDir = getWindowsTempDir();
      const ps1Path = path.join(tmpDir, "app-launcher-notify.ps1");
      fs.writeFileSync(ps1Path, buildWindowsToastScript(t, m), "utf8");

      const ps1WinPath = toWindowsPath(ps1Path);

      // Synchronous — must complete before the caller exits, otherwise
      // Windows tears down the job object and kills PowerShell mid-flight.
      spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1WinPath],
        { windowsHide: true, timeout: 10000 },
      );
    } else if (process.platform === "darwin") {
      const proc = spawn(
        "osascript",
        ["-e", `display notification "${m}" with title "${t}"`],
        { detached: true, stdio: "ignore", windowsHide: true },
      );
      proc.on("error", () => {});
      proc.unref();
    } else {
      // Linux and other Unix-like systems
      const proc = spawn("notify-send", ["-a", "App Launcher", t, m], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      proc.on("error", () => {});
      proc.unref();
    }
  } catch {
    // Silently ignore — notification is best-effort
  }
}
