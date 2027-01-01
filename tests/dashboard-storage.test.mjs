import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Dashboard server did not become healthy at ${baseUrl}`);
}

function getShortcutDir(runappDir, identity, scriptPath) {
  const id = createHash("sha1").update(path.resolve(scriptPath)).digest("hex").slice(0, 10);
  const safeIdentity = identity.replace(/[^a-zA-Z0-9_-]/g, "-");
  return path.join(runappDir, "shortcuts", `${safeIdentity}-${id}`);
}

test("dashboard self-heals dangling junctions and cleans up all artifacts on rename and delete", async () => {
  const repoDir = path.resolve(import.meta.dirname, "..");
  const scratch = fs.mkdtempSync(path.join(import.meta.dirname, "dashboard-storage-fixture-"));
  let serverProc;

  try {
    const fakeHome = path.join(scratch, "home");
    const desktopDir = path.join(fakeHome, "Desktop");
    const fakeAppData = path.join(scratch, "appdata");
    const startMenuDir = path.join(fakeAppData, "Microsoft", "Windows", "Start Menu", "Programs");
    const runappDir = path.join(fakeHome, ".runapp");
    const appsDir = path.join(runappDir, "apps");
    const nmDir = path.join(runappDir, "node_modules");
    const scopeDir = path.join(nmDir, "@gitcodepublic");

    fs.mkdirSync(desktopDir, { recursive: true });
    fs.mkdirSync(startMenuDir, { recursive: true });
    fs.mkdirSync(appsDir, { recursive: true });
    fs.mkdirSync(scopeDir, { recursive: true });

    // Create two broken junctions pointing to a deleted folder
    const deletedTarget = path.join(scratch, "deleted-repo-target");
    fs.mkdirSync(deletedTarget);
    const link1 = path.join(nmDir, "runapp");
    const link2 = path.join(scopeDir, "runapp");
    fs.symlinkSync(deletedTarget, link1, "junction");
    fs.symlinkSync(deletedTarget, link2, "junction");
    fs.rmSync(deletedTarget, { recursive: true, force: true });

    assert.equal(fs.existsSync(link1), false, "precondition: link1 is dangling");
    assert.equal(fs.existsSync(link2), false, "precondition: link2 is dangling");

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    serverProc = spawn(process.execPath, [path.join(repoDir, "dashboard", "server.mjs")], {
      env: {
        ...process.env,
        PORT: String(port),
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        APPDATA: fakeAppData,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    await waitForHealth(baseUrl);

    // 1. Both dangling junctions must now resolve to repoDir
    assert.equal(fs.existsSync(link1), true, "runapp junction self-healed");
    assert.equal(fs.existsSync(link2), true, "@gitcodepublic/runapp junction self-healed");
    assert.equal(
      fs.realpathSync(link1).toLowerCase(),
      fs.realpathSync(repoDir).toLowerCase(),
    );
    assert.equal(
      fs.realpathSync(link2).toLowerCase(),
      fs.realpathSync(repoDir).toLowerCase(),
    );

    // 2. Save an app, create its visible/desktop/start-menu/shortcuts artifacts, then rename it
    const oldName = "Old-App";
    const oldScript = path.join(appsDir, "old-app.js");
    const oldContent = `import { launchApp } from "@gitcodepublic/runapp";\nawait launchApp(${JSON.stringify({
      name: oldName,
      mode: "service",
      commands: [{ command: "echo hi" }],
    })});\n`;

    let res = await fetch(`${baseUrl}/api/actions/save-native-app`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: oldName, content: oldContent }),
    });
    assert.equal(res.status, 200);

    const oldVisibleLnk = path.join(appsDir, `${oldName}.lnk`);
    const oldDesktopLnk = path.join(desktopDir, `${oldName}.lnk`);
    const oldStartMenuLnk = path.join(startMenuDir, `${oldName}.lnk`);
    const oldShortcutDir = getShortcutDir(runappDir, oldName, oldScript);
    fs.writeFileSync(oldVisibleLnk, "lnk");
    fs.writeFileSync(oldDesktopLnk, "lnk");
    fs.writeFileSync(oldStartMenuLnk, "lnk");
    fs.mkdirSync(path.join(oldShortcutDir, "browser-profile"), { recursive: true });

    const newName = "Renamed-App";
    const newScript = path.join(appsDir, "renamed-app.js");
    const newContent = `import { launchApp } from "@gitcodepublic/runapp";\nawait launchApp(${JSON.stringify({
      name: newName,
      mode: "service",
      commands: [{ command: "echo hi" }],
    })});\n`;

    res = await fetch(`${baseUrl}/api/actions/save-native-app`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName, content: newContent, oldId: "old-app" }),
    });
    assert.equal(res.status, 200);

    assert.equal(fs.existsSync(oldScript), false, "old script removed on rename");
    assert.equal(fs.existsSync(oldVisibleLnk), false, "old ~/.runapp/apps/<name>.lnk removed on rename");
    assert.equal(fs.existsSync(oldDesktopLnk), false, "old Desktop .lnk removed on rename");
    if (process.platform === "win32") {
      assert.equal(fs.existsSync(oldStartMenuLnk), false, "old Start Menu .lnk removed on rename");
    }
    assert.equal(fs.existsSync(oldShortcutDir), false, "old ~/.runapp/shortcuts/<id>-<hash> removed on rename");
    assert.equal(fs.existsSync(newScript), true, "new script written");

    // 3. Create artifacts for the renamed app, then DELETE it
    const newVisibleLnk = path.join(appsDir, `${newName}.lnk`);
    const newDesktopLnk = path.join(desktopDir, `${newName}.lnk`);
    const newStartMenuLnk = path.join(startMenuDir, `${newName}.lnk`);
    const newShortcutDir = getShortcutDir(runappDir, newName, newScript);
    fs.writeFileSync(newVisibleLnk, "lnk");
    fs.writeFileSync(newDesktopLnk, "lnk");
    fs.writeFileSync(newStartMenuLnk, "lnk");
    fs.mkdirSync(path.join(newShortcutDir, "browser-profile"), { recursive: true });

    res = await fetch(`${baseUrl}/api/native-apps/renamed-app?unregister=true`, {
      method: "DELETE",
    });
    assert.equal(res.status, 200);

    assert.equal(fs.existsSync(newScript), false, "script removed on delete");
    assert.equal(fs.existsSync(newVisibleLnk), false, "~/.runapp/apps/<name>.lnk removed on delete");
    assert.equal(fs.existsSync(newDesktopLnk), false, "Desktop .lnk removed on delete");
    if (process.platform === "win32") {
      assert.equal(fs.existsSync(newStartMenuLnk), false, "Start Menu .lnk removed on delete");
    }
    assert.equal(fs.existsSync(newShortcutDir), false, "~/.runapp/shortcuts/<id>-<hash> removed on delete");
  } finally {
    if (serverProc && serverProc.exitCode === null) {
      serverProc.kill();
      await new Promise((r) => setTimeout(r, 150));
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
