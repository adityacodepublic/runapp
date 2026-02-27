import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isWindows = process.platform === "win32";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface TrayManagerOptions {
  name: string;
  icon?: string;
  onClick: () => void;
}

// ---------------------------------------------------------------------------
// TrayManager
// ---------------------------------------------------------------------------

export class TrayManager {
  private name: string;
  private icon: string | undefined;
  private onClick: () => void;
  private psProcess: ChildProcess | null = null;
  private enabled: boolean;

  constructor({ name, icon, onClick }: TrayManagerOptions) {
    this.name = name;
    this.icon = icon;
    this.onClick = onClick;
    this.enabled = isWindows;
  }

  show(): void {
    // Silently skip on non-Windows platforms
    if (!this.enabled) {
      return;
    }

    const psPath = path.join(__dirname, "..", "tray-icon.ps1");
    const args = ["-File", psPath, "-Name", this.name];

    if (this.icon) {
      args.push("-IconPath", path.resolve(this.icon));
    }

    this.psProcess = spawn("powershell", args, {
      windowsHide: true,
    });

    this.psProcess.stdout?.on("data", (data: Buffer) => {
      const output = data.toString().trim();
      if (output === "CLICKED") {
        this.onClick();
      }
    });

    this.psProcess.stderr?.on("data", (data: Buffer) => {
      const err = data.toString().trim();
      if (err && !err.includes("CLICKED")) {
        console.error("Tray icon error:", err);
      }
    });

    this.psProcess.on("exit", (code: number | null) => {
      if (code !== 0 && code !== null) {
        console.error(`Tray icon process exited with code ${code}`);
      }
    });
  }

  hide(): void {
    if (this.psProcess && !this.psProcess.killed) {
      try {
        this.psProcess.kill();
      } catch {
        // Ignore errors during cleanup
      }
    }
  }
}
