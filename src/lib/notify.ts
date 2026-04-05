import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  sanitize,
  isWSL,
  getWindowsTempDir,
  toWindowsPath,
} from "./wsl.js";

export const MISSING_SCRIPT_MESSAGE =
  "Launcher script not found. This shortcut points to an old script location. Re-run --create-app or --register-app from the new script path.";

/**
 * Build the PowerShell script for a Windows Runtime toast.
 * Use .Item() to avoid a PowerShell live-collection enumeration bug.
 */
function buildWindowsToastScript(title: string, message: string): string {
  // Use the Windows PowerShell AppId so the toast shows "Windows PowerShell".
  // Avoid generic/default AppIds or app-specific AUMIDs.
  const appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";
  return [
    `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null`,
    `$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent(1)`,
    `$nodes = $xml.GetElementsByTagName('text')`,
    `$t = $nodes.Item(0); $b = $nodes.Item(1)`,
    `$t.AppendChild($xml.CreateTextNode('${title}')) | Out-Null`,
    `$b.AppendChild($xml.CreateTextNode('${message}')) | Out-Null`,
    `$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)`,
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${appId}').Show($toast)`,
  ].join("\n");
}

export function writeWindowsNotificationScript(
  title: string,
  message: string,
  targetDir: string,
): { unixPath: string; windowsPath: string } {
  const ps1Path = path.join(targetDir, "runapp-missing-script-notify.ps1");
  const script = "\uFEFF" + buildWindowsToastScript(sanitize(title), sanitize(message));
  fs.writeFileSync(ps1Path, script, "utf8");
  return {
    unixPath: ps1Path,
    windowsPath: toWindowsPath(ps1Path),
  };
}

/**
 * Show a best-effort native OS notification. Failures are ignored so this
 * never affects the main process.
 *
 * Platform notes:
 *  - Windows/WSL: synchronous PowerShell toast (spawnSync) — required so the
 *    parent process can exit safely.
 *  - macOS: use `osascript`.
 *  - Linux: use `notify-send`.
 *
 * The Windows PowerShell script is written to a temp .ps1 and run with
 * `-File` to avoid shell escaping issues (WSL/bash can strip `$` in inline
 * commands).
 */
export function showNotification(title: string, message: string): void {
  const t = sanitize(title);
  const m = sanitize(message);

  try {
    if (process.platform === "win32" || isWSL()) {
      // Write script to a temp .ps1 file on the Windows filesystem so
      // powershell.exe can read it from both native Windows and WSL.
      const tmpDir = getWindowsTempDir();
      const ps1Path = path.join(tmpDir, "runapp-notify.ps1");
      // Prepend UTF-8 BOM so PowerShell reads the file as UTF-8 (avoids
      // ANSI/codepage corruption of non-ASCII characters).
      const script = "\uFEFF" + buildWindowsToastScript(t, m);
      fs.writeFileSync(ps1Path, script, "utf8");

      const ps1WinPath = toWindowsPath(ps1Path);

      // Synchronous: must finish before caller exits or Windows may kill it.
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
      proc.on("error", () => {
        // Ignore ENOENT (osascript might not be installed).
      });
      proc.unref();
    } else {
      // Linux and other Unix-like systems
      const proc = spawn("notify-send", ["-a", t, t, m], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      proc.on("error", () => {
        // Ignore ENOENT (notify-send might not be installed).
      });
      proc.unref();
    }
  } catch {
    // Ignore errors — notification is best-effort.
  }
}
