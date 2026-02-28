import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  sanitize,
  isWSL,
  getWindowsTempDir,
  toWindowsPath,
} from "./wsl.js";

/**
 * Build the PowerShell script content for a Windows Runtime toast.
 * Uses .Item() instead of [] to avoid PowerShell live-collection
 * enumeration bug when AppendChild mutates the node list.
 */
function buildWindowsToastScript(title: string, message: string): string {
  // Use the Windows PowerShell AppId — it is present on every Windows 10+
  // machine, shows "Windows PowerShell" as the notification header, and is
  // the actual process executing this script.
  // Avoid Windows.SystemToast.Default (shows a generic/empty header) and
  // app-specific AppIds like Terminal's AUMID (requires that app installed).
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
      // Prepend UTF-8 BOM (\uFEFF) so PowerShell reads the file as UTF-8
      // rather than the system ANSI codepage (Windows-1252), which would
      // corrupt non-ASCII characters like em dashes.
      const script = "\uFEFF" + buildWindowsToastScript(t, m);
      fs.writeFileSync(ps1Path, script, "utf8");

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
      proc.on("error", () => {
        // Silently ignore ENOENT — osascript may not be available.
        // Notification is best-effort and must never crash the app.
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
        // Silently ignore ENOENT — notify-send may not be installed.
        // Notification is best-effort and must never crash the app.
      });
      proc.unref();
    }
  } catch {
    // Silently ignore — notification is best-effort
  }
}
