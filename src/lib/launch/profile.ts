import fs from "node:fs";
import path from "node:path";

export function cleanStaleLocks(profileDir: string): void {
  for (const lockName of ["SingletonLock", "lockfile", "DevToolsActivePort"]) {
    const lockPath = path.join(profileDir, lockName);
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore failures — file missing or cannot be removed.
    }
  }
}

export function ensureProfileDir(profileDir: string): void {
  if (!fs.existsSync(profileDir)) {
    fs.mkdirSync(profileDir, { recursive: true });
  }
}
