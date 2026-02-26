import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isWindows = process.platform === "win32";

export class TrayManager {
  constructor({ name, icon, onClick }) {
    this.name = name;
    this.icon = icon;
    this.onClick = onClick;
    this.psProcess = null;
    this.enabled = isWindows;
  }

  show() {
    // Silently skip on non-Windows platforms
    if (!this.enabled) {
      return;
    }

    const psPath = path.join(__dirname, "..", "tray-icon.ps1");
    const args = ["-File", psPath, "-Name", this.name];

    if (this.icon) {
      args.push("-IconPath", path.resolve(this.icon));
    }

    // Spawn PowerShell with the tray icon script
    this.psProcess = spawn("powershell", args, {
      windowsHide: true,
    });

    // Listen for click events from PowerShell
    this.psProcess.stdout?.on("data", (data) => {
      const output = data.toString().trim();
      if (output === "CLICKED") {
        this.onClick();
      }
    });

    // Log errors (but filter out normal exit messages)
    this.psProcess.stderr?.on("data", (data) => {
      const err = data.toString().trim();
      // Only log actual errors, not normal output
      if (err && !err.includes("CLICKED")) {
        console.error("Tray icon error:", err);
      }
    });

    // Handle process exit (normal when clicked)
    this.psProcess.on("exit", (code) => {
      // Exit code 0 is normal (clicked), ignore it
      if (code !== 0 && code !== null) {
        console.error(`Tray icon process exited with code ${code}`);
      }
    });
  }

  hide() {
    // Just kill the PowerShell process - tray icon will disappear
    if (this.psProcess && !this.psProcess.killed) {
      try {
        this.psProcess.kill();
      } catch (_e) {
        // Ignore errors during cleanup
      }
    }
  }
}
