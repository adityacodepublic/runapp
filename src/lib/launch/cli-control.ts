import path from "node:path";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sendInstanceRequest } from "../instance-ipc.js";
import {
  listRuntimeStateFiles,
  readRuntimeState,
  readRuntimeStateDoc,
  type RuntimeStateSummary,
} from "./runtime-state.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function listLiveStates(): RuntimeStateSummary[] {
  return listRuntimeStateFiles()
    .map((filePath) => readRuntimeState(filePath))
    .filter((entry): entry is RuntimeStateSummary => !!entry)
    .filter((entry) => isPidAlive(entry.ownerPid));
}

function resolveTarget(target: string, entries: RuntimeStateSummary[]): RuntimeStateSummary {
  const byMutex = entries.filter((entry) => entry.mutexName === target);
  if (byMutex.length === 1) return byMutex[0];
  if (byMutex.length > 1) {
    throw new Error(`Ambiguous target '${target}' by mutexName.`);
  }

  const byName = entries.filter((entry) => entry.name === target);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new Error(
      `Ambiguous app name '${target}'. Use mutexName. Matches: ${byName
        .map((entry) => entry.mutexName)
        .join(", ")}`,
    );
  }

  throw new Error(`No running app found for '${target}'.`);
}

export async function maybeHandleControlCLI(argv: string[]): Promise<boolean> {
  const command = argv[2];
  if (command !== "dashboard" && command !== "list" && command !== "status" && command !== "stop") {
    return false;
  }

  if (command === "dashboard") {
    const isHeadless = argv.includes("--headless");
    const filename = isHeadless ? "server.mjs" : "launcher.mjs";
    const currentDir = path.dirname(fileURLToPath(import.meta.url));

    const candidates = [
      path.resolve(currentDir, "../dashboard", filename),
      path.resolve(currentDir, "../../dashboard", filename),
      path.resolve(currentDir, "../../../dashboard", filename),
      path.resolve(process.cwd(), "dashboard", filename),
    ];

    const targetScript = candidates.find((p) => fs.existsSync(p));
    if (!targetScript) {
      throw new Error(`Could not locate dashboard script '${filename}'.`);
    }

    const extraArgs = argv.slice(3).filter((arg) => arg !== "--headless");
    const child = spawn(process.execPath, [targetScript, ...extraArgs], {
      stdio: "inherit",
      env: process.env,
    });

    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code === 0 || code === null) resolve();
        else reject(new Error(`Dashboard exited with code ${code}`));
      });
    });
    return true;
  }

  if (command === "list") {
    const json = argv.includes("--json");
    const states = listLiveStates();
    if (json) {
      console.log(JSON.stringify(states, null, 2));
      return true;
    }

    if (states.length === 0) {
      console.log("No running apps.");
      return true;
    }

    for (const entry of states) {
      const uptimeSec = Math.max(0, Math.floor((Date.now() - entry.startedAt) / 1000));
      console.log(
        `${entry.name} mode=${entry.mode} status=${entry.status} pid=${entry.ownerPid} uptime=${uptimeSec}s commands=${entry.commandCount}`,
      );
    }
    return true;
  }

  if (command === "status") {
    const target = argv[3];
    if (!target) {
      throw new Error("Usage: runapp status <name|mutex> [--json]");
    }
    const json = argv.includes("--json");
    const entry = resolveTarget(target, listLiveStates());
    const doc = readRuntimeStateDoc(entry.filePath);
    if (!doc) {
      throw new Error(`Could not read state file for '${target}'.`);
    }
    if (json) {
      console.log(JSON.stringify(doc, null, 2));
      return true;
    }

    console.log(`${doc.name} (${doc.mode})`);
    console.log(`status=${doc.status} pid=${doc.ownerPid} startedAt=${doc.startedAt}`);
    console.log(`commands=${doc.commands.length} windows=${doc.windows.length}`);
    return true;
  }

  const target = argv[3];
  if (!target) {
    throw new Error("Usage: runapp stop <name|mutex>");
  }
  const entry = resolveTarget(target, listLiveStates());
  const response = await sendInstanceRequest(entry.mutexName, { type: "stop-owner" }, 8000);
  if (!response.ok) {
    throw new Error(response.error ?? "Failed to stop app owner.");
  }
  console.log(`Stop requested for ${entry.name} (${entry.mutexName}).`);
  return true;
}
