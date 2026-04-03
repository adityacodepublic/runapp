import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

export function getReservedShortcutDir(identity: string, scriptPath: string): string {
  const id = createHash("sha1").update(scriptPath).digest("hex").slice(0, 10);
  const safeIdentity = identity.replace(/[^a-zA-Z0-9_-]/g, "-");
  return path.join(os.homedir(), ".runapp", "shortcuts", `${safeIdentity}-${id}`);
}
