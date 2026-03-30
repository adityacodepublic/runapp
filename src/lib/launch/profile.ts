import fs from "node:fs";
import path from "node:path";

export function validateCreateAppName(name: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new Error(
      `Invalid app name "${name}": only letters, numbers, "_" and "-" are allowed when using --create-app.`,
    );
  }
}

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
