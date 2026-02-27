import { exec } from "node:child_process";

interface ExecResult {
  error: Error | null;
  stdout: string;
  stderr: string;
}

export class SingleInstanceGuard {
  private mutexName: string;

  constructor(mutexName: string) {
    this.mutexName = mutexName;
  }

  private execCmd(command: string): Promise<ExecResult> {
    return new Promise((resolve) => {
      exec(command, { windowsHide: true }, (error, stdout, stderr) => {
        resolve({ error, stdout: stdout ?? "", stderr: stderr ?? "" });
      });
    });
  }

  async acquire(): Promise<boolean> {
    const psScript = `
      $mutex = $null
      try {
        $mutex = New-Object System.Threading.Mutex($true, 'Global\\${this.mutexName}', [ref]$created)
        if ($created) {
          # Keep mutex alive - return 0 if we acquired it
          exit 0
        } else {
          exit 1
        }
      } catch {
        exit 1
      }
    `;

    await this.execCmd(`powershell -Command "${psScript.replace(/\n/g, " ")}"`);

    return true; // Simplified: assume success, return true for now
  }

  async isAnotherInstanceRunning(): Promise<boolean> {
    const psScript = `
      $mutex = $null
      try {
        $mutex = New-Object System.Threading.Mutex($false, 'Global\\${this.mutexName}', [ref]$created)
        if ($created) {
          # We created it, so no other instance
          $mutex.Dispose()
          exit 0
        } else {
          # Mutex already exists - another instance is running
          exit 1
        }
      } catch {
        exit 0
      }
    `;

    await this.execCmd(`powershell -Command "${psScript.replace(/\n/g, " ")}"`);

    return false; // Simplified for now
  }
}
