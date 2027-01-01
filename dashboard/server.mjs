import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { createHash } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "public");

const DEFAULT_PORT = 4188;
const PORT = Number(process.env.PORT) || DEFAULT_PORT;
const HOST = "127.0.0.1";
const STATE_FILE_TTL_MS = 5 * 24 * 60 * 60 * 1000; // 5 days retention for dead states

// ---------------------------------------------------------------------------
// Runapp Native Storage & Picker Helpers
// ---------------------------------------------------------------------------

const RUNAPP_DIR = path.join(os.homedir(), ".runapp");
const RUNAPP_APPS_DIR = path.join(RUNAPP_DIR, "apps");
if (!fs.existsSync(RUNAPP_APPS_DIR)) {
  fs.mkdirSync(RUNAPP_APPS_DIR, { recursive: true });
}

function ensureJunction(targetDir, linkPath) {
  try {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });

    let lstat = null;
    try {
      lstat = fs.lstatSync(linkPath);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }

    if (lstat) {
      if (fs.existsSync(linkPath)) {
        return;
      }
      if (lstat.isSymbolicLink()) {
        fs.unlinkSync(linkPath);
      } else {
        throw new Error(`Path exists and is not a symlink: ${linkPath}`);
      }
    }

    fs.symlinkSync(targetDir, linkPath, "junction");
  } catch (err) {
    console.warn(`[runapp-dashboard] Failed to ensure junction ${linkPath} -> ${targetDir}: ${err.message}`);
  }
}

// Ensure .runapp has package.json with "type": "module" and node_modules/runapp junctions
const repoDir = path.resolve(__dirname, "..");
const nmDir = path.join(RUNAPP_DIR, "node_modules");
ensureJunction(repoDir, path.join(nmDir, "runapp"));
ensureJunction(repoDir, path.join(nmDir, "@gitcodepublic", "runapp"));

try {
  const pkgPath = path.join(RUNAPP_DIR, "package.json");
  if (!fs.existsSync(pkgPath)) {
    fs.writeFileSync(pkgPath, JSON.stringify({ name: "runapp-native-storage", type: "module" }, null, 2));
  }
} catch (err) {
  console.warn(`[runapp-dashboard] Failed to ensure ${path.join(RUNAPP_DIR, "package.json")}: ${err.message}`);
}

function parseLaunchConfig(content) {
  let config = null;
  const match = content.match(/launchApp\s*\(\s*(\{[\s\S]*\})\s*\)/);
  if (match) {
    try {
      config = JSON.parse(match[1]);
    } catch {
      try {
        config = vm.runInNewContext(`(${match[1]})`, {});
      } catch {
        // ignore
      }
    }
  }
  return config;
}

function getReservedShortcutDir(identity, scriptPath) {
  const id = createHash("sha1").update(path.resolve(scriptPath)).digest("hex").slice(0, 10);
  const safeIdentity = String(identity).replace(/[^a-zA-Z0-9_-]/g, "-");
  return path.join(RUNAPP_DIR, "shortcuts", `${safeIdentity}-${id}`);
}

function sameFsPath(a, b) {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  return process.platform === "win32"
    ? resolvedA.toLowerCase() === resolvedB.toLowerCase()
    : resolvedA === resolvedB;
}

function removeShortcutCopies(dirPath, appName) {
  if (!dirPath || !appName || !fs.existsSync(dirPath)) return;
  for (const ext of [".lnk", ".app", ".desktop"]) {
    const sc = path.join(dirPath, `${appName}${ext}`);
    if (fs.existsSync(sc)) {
      fs.rmSync(sc, { recursive: true, force: true });
    }
  }
}

async function cleanupNativeAppArtifacts(
  filePath,
  parsed,
  { unregister = true, removeShortcuts = true, removeShortcutDir = true } = {},
) {
  const fallbackId = path.basename(filePath).replace(/\.js$/i, "");
  const appName = parsed?.name || fallbackId;
  const identity = parsed?.config?.mutexName || appName;

  if (unregister && fs.existsSync(filePath)) {
    try {
      await execFileAsync(process.execPath, [filePath, "--unregister-app"]);
    } catch {
      // best effort unregister
    }
  }

  if (removeShortcuts) {
    try {
      removeShortcutCopies(getOSDesktopDir(), appName);
    } catch {
      // best effort desktop shortcut cleanup
    }
    try {
      removeShortcutCopies(path.dirname(filePath), appName);
    } catch {
      // best effort visible shortcut cleanup (~/.runapp/apps/<name>.lnk)
    }
  }

  if (removeShortcutDir) {
    try {
      const shortcutsRoot = path.join(RUNAPP_DIR, "shortcuts") + path.sep;
      const shortcutDir = getReservedShortcutDir(identity, filePath);
      const isInsideShortcuts = process.platform === "win32"
        ? shortcutDir.toLowerCase().startsWith(shortcutsRoot.toLowerCase())
        : shortcutDir.startsWith(shortcutsRoot);
      if (isInsideShortcuts && fs.existsSync(shortcutDir)) {
        fs.rmSync(shortcutDir, { recursive: true, force: true });
      }
    } catch {
      // best effort reserved shortcut dir cleanup
    }
  }
}

function parseAppScript(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, "utf8");
    const stat = fs.statSync(filePath);
    const filename = path.basename(filePath);
    const id = filename.replace(/\.js$/i, "");
    const config = parseLaunchConfig(content);

    return {
      id,
      filename,
      filePath,
      name: config?.name || id,
      mode: config?.mode || "window",
      icon: config?.icon || null,
      config: config || {},
      commands: config?.commands || [],
      windows: config?.browser?.windows || [],
      retry: config?.retry || null,
      updatedAt: stat.mtimeMs,
      createdAt: stat.birthtimeMs,
      rawContent: content,
    };
  } catch {
    return null;
  }
}

function listNativeApps() {
  try {
    if (!fs.existsSync(RUNAPP_APPS_DIR)) return [];
    const files = fs.readdirSync(RUNAPP_APPS_DIR).filter((f) => f.endsWith(".js"));
    const apps = [];
    for (const file of files) {
      const full = path.join(RUNAPP_APPS_DIR, file);
      const app = parseAppScript(full);
      if (app) apps.push(app);
    }
    return apps.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

function getOSDesktopDir() {
  const home = os.homedir();
  if (process.platform === "win32") {
    const oneDrive = path.join(home, "OneDrive", "Desktop");
    if (fs.existsSync(oneDrive)) return oneDrive;
    const std = path.join(home, "Desktop");
    if (fs.existsSync(std)) return std;
    return std;
  }
  return path.join(home, "Desktop");
}


const DEFAULT_ICON_EXTS = new Set([".png", ".ico", ".svg", ".jpg", ".jpeg", ".webp"]);
const WIN_SKIP_DIRS = new Set(["$recycle.bin", "system volume information", "recovery", "config.msi"]);

function getFsRoots() {
  if (process.platform === "win32") {
    const roots = [];
    for (let code = 65; code <= 90; code++) {
      const root = `${String.fromCharCode(code)}:\\`;
      try {
        if (fs.existsSync(root)) roots.push(root);
      } catch {
        // skip inaccessible drive
      }
    }
    return roots.length > 0 ? roots : ["C:\\"];
  }
  return ["/"];
}

function listFsEntries({ targetPath, mode = "folder", showHidden = false, exts = DEFAULT_ICON_EXTS }) {
  const home = os.homedir();
  const roots = getFsRoots();
  let dir = targetPath && String(targetPath).trim() ? path.resolve(String(targetPath).trim()) : home;

  if (!fs.existsSync(dir)) {
    const fallback = path.dirname(dir);
    dir = fs.existsSync(fallback) ? fallback : home;
  }

  const stat = fs.statSync(dir);
  if (!stat.isDirectory()) {
    dir = path.dirname(dir);
  }

  const dirents = fs.readdirSync(dir, { withFileTypes: true });
  const dirs = [];
  const files = [];
  const checkPkg = dirents.length <= 250;

  for (const d of dirents) {
    const name = d.name;
    if (!showHidden) {
      if (name.startsWith(".")) continue;
      if (process.platform === "win32" && WIN_SKIP_DIRS.has(name.toLowerCase())) continue;
    }
    const fullPath = path.join(dir, name);
    let isDir = d.isDirectory();
    let isFile = d.isFile();
    if (d.isSymbolicLink()) {
      try {
        const s = fs.statSync(fullPath);
        isDir = s.isDirectory();
        isFile = s.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) {
      let hasPackageJson = false;
      if (checkPkg) {
        try {
          hasPackageJson = fs.existsSync(path.join(fullPath, "package.json"));
        } catch {
          // ignore permission errors on sub-check
        }
      }
      dirs.push({ name, path: fullPath, type: "dir", hasPackageJson });
    } else if (isFile && mode === "file") {
      if (!exts || exts.has(path.extname(name).toLowerCase())) {
        files.push({ name, path: fullPath, type: "file" });
      }
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const parsedParent = path.dirname(dir);
  const parent = parsedParent && parsedParent !== dir ? parsedParent : null;

  return {
    ok: true,
    path: dir,
    parent,
    home,
    roots,
    sep: path.sep,
    entries: [...dirs, ...files],
  };
}

function analyzeProjectFolder(folderPath) {
  const result = {
    folderPath,
    appName: path.basename(folderPath),
    commands: [],
    windows: ["http://localhost:3000"],
    icon: "",
  };

  const pkgJsonPath = path.join(folderPath, "package.json");
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      if (pkg.name) {
        result.appName = pkg.name
          .replace(/^@[^\/]+\//, "")
          .replace(/[-_]/g, " ")
          .replace(/\b\w/g, (c) => c.toUpperCase());
      }
      const scripts = pkg.scripts || {};
      if (scripts.dev) {
        result.commands.push({
          command: `${process.versions.bun ? "bun" : "npm"} run dev`,
          path: folderPath,
          portCheckUrl: "http://localhost:3000",
          portTimeout: 60000,
        });
      } else if (scripts.start) {
        result.commands.push({
          command: `${process.versions.bun ? "bun" : "npm"} run start`,
          path: folderPath,
          portCheckUrl: "http://localhost:3000",
          portTimeout: 60000,
        });
      }
    } catch {
      // ignore
    }
  }

  const iconCandidates = [
    "public/icon.png",
    "public/icon.svg",
    "public/favicon.ico",
    "public/favicon.svg",
    "public/vercel.svg",
    "src/assets/icon.png",
    "src/assets/logo.svg",
    "assets/icon.png",
    "icon.png",
    "favicon.ico",
  ];
  for (const rel of iconCandidates) {
    const full = path.join(folderPath, rel);
    if (fs.existsSync(full)) {
      result.icon = full;
      break;
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Runapp State & IPC Helpers
// ---------------------------------------------------------------------------

function getSafeName(mutexName) {
  return String(mutexName).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function getIpcEndpoint(mutexName) {
  const safeName = getSafeName(mutexName);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\runapp-${safeName}`;
  }
  return path.join(os.tmpdir(), `runapp-${safeName}.sock`);
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function listStateFiles() {
  const tmp = os.tmpdir();
  try {
    return fs
      .readdirSync(tmp)
      .filter((name) => /^runapp-.*\.state\.json$/i.test(name))
      .map((name) => path.join(tmp, name));
  } catch {
    return [];
  }
}

function readStateDoc(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function getAppSummary(doc, filePath) {
  const alive = isPidAlive(doc.ownerPid);
  const now = Date.now();
  const uptimeSec = doc.startedAt ? Math.max(0, Math.floor((now - doc.startedAt) / 1000)) : 0;
  
  // Effective status: if PID is dead and status wasn't marked stopped/failed, mark as dead/stale
  let effectiveStatus = doc.status || "unknown";
  if (!alive && effectiveStatus !== "stopped" && effectiveStatus !== "completed" && effectiveStatus !== "failed") {
    effectiveStatus = "orphaned";
  }

  return {
    filePath,
    runId: doc.runId,
    name: doc.name,
    mutexName: doc.mutexName,
    mode: doc.mode,
    ownerPid: doc.ownerPid,
    isAlive: alive,
    status: effectiveStatus,
    rawStatus: doc.status,
    stopReason: doc.stopReason,
    startedAt: doc.startedAt,
    updatedAt: doc.updatedAt,
    endedAt: doc.endedAt,
    uptimeSec,
    commandCount: Array.isArray(doc.commands) ? doc.commands.length : 0,
    windowCount: Array.isArray(doc.windows) ? doc.windows.length : 0,
    commands: doc.commands || [],
    windows: doc.windows || [],
    sessions: doc.sessions || [],
    error: doc.error,
  };
}

function sendIpcRequest(mutexName, request, timeoutMs = 5000) {
  const endpoint = getIpcEndpoint(mutexName);

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let settled = false;
    let buffer = "";

    const settle = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      try {
        socket.end();
      } catch {
        // ignore
      }
      fn();
    };

    const timer = setTimeout(() => {
      settle(() => reject(new Error(`IPC request timed out after ${timeoutMs}ms`)));
    }, timeoutMs);

    socket.setEncoding("utf8");

    socket.once("connect", () => {
      socket.write(JSON.stringify(request) + "\n");
    });

    socket.on("data", (chunk) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex < 0) return;

      const line = buffer.slice(0, newlineIndex).trim();
      settle(() => {
        if (!line) {
          reject(new Error("Empty response from application"));
          return;
        }
        try {
          const parsed = JSON.parse(line);
          resolve(parsed);
        } catch {
          reject(new Error("Invalid JSON response from application"));
        }
      });
    });

    socket.once("error", (err) => {
      settle(() => reject(err));
    });
  });
}

function openPathInOs(targetPath, openInEditor = false) {
  if (!targetPath || !fs.existsSync(targetPath)) {
    throw new Error(`Path does not exist: ${targetPath}`);
  }

  const stat = fs.statSync(targetPath);
  const dirPath = stat.isDirectory() ? targetPath : path.dirname(targetPath);

  if (openInEditor) {
    // Attempt to open in VS Code / Cursor
    const child = spawn("code", [dirPath], {
      shell: true,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return "Editor opened";
  }

  if (process.platform === "win32") {
    const child = spawn("explorer.exe", [dirPath], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } else if (process.platform === "darwin") {
    const child = spawn("open", [dirPath], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } else {
    const child = spawn("xdg-open", [dirPath], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }

  return "Folder opened in file manager";
}

// ---------------------------------------------------------------------------
// HTTP Request Routing
// ---------------------------------------------------------------------------

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-cache, no-store, must-revalidate",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(data, null, 2));
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        req.destroy();
        reject(new Error("Request payload too large"));
      }
    });
    req.on("end", () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(new Error("Malformed JSON in request body"));
      }
    });
    req.on("error", reject);
  });
}

function serveStaticFile(req, res, pathname) {
  let relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const normalized = path.normalize(relativePath).replace(/^(\.\.[\/\\])+/, "");
  const filePath = path.join(PUBLIC_DIR, normalized);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      // SPA Fallback: serve index.html for unknown routes if not an API call
      if (!pathname.startsWith("/api/")) {
        const indexPath = path.join(PUBLIC_DIR, "index.html");
        fs.readFile(indexPath, (indexErr, indexData) => {
          if (indexErr) {
            res.writeHead(404, { "Content-Type": "text/plain" });
            res.end("Not Found");
            return;
          }
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(indexData);
        });
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentTypes = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".ico": "image/x-icon",
    };

    const contentType = contentTypes[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": stats.size,
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

// ---------------------------------------------------------------------------
// Main HTTP Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = urlObj.pathname;

  try {
    // 1. Health check
    if (req.method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, {
        status: "ok",
        service: "runapp-dashboard",
        pid: process.pid,
        uptimeSec: Math.floor(process.uptime()),
        timestamp: Date.now(),
      });
      return;
    }

    // 2. List currently active applications (auto-purge dead states older than 5 days)
    if (req.method === "GET" && pathname === "/api/apps") {
      const files = listStateFiles();
      const apps = [];
      const now = Date.now();

      for (const filePath of files) {
        const doc = readStateDoc(filePath);
        if (!doc) continue;

        const summary = getAppSummary(doc, filePath);
        if (summary.isAlive) {
          apps.push(summary);
        } else {
          // Dead state: retain on disk for up to 5 days for diagnostics, then delete
          let lastActivity = doc.endedAt || doc.updatedAt || doc.startedAt;
          if (!lastActivity) {
            try {
              lastActivity = fs.statSync(filePath).mtimeMs;
            } catch {
              lastActivity = now;
            }
          }
          if (now - lastActivity > STATE_FILE_TTL_MS) {
            try {
              fs.unlinkSync(filePath);
            } catch {
              // ignore
            }
          }
        }
      }

      // Sort active apps by startedAt descending
      apps.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));

      sendJson(res, 200, {
        total: apps.length,
        active: apps.length,
        apps,
      });
      return;
    }

    // 2.5 Native Saved Apps list: GET /api/native-apps
    if (req.method === "GET" && pathname === "/api/native-apps") {
      const nativeApps = listNativeApps();
      sendJson(res, 200, {
        ok: true,
        total: nativeApps.length,
        apps: nativeApps,
      });
      return;
    }

    // 2.6 Single Native App detail: GET /api/native-apps/:id
    const nativeAppMatch = pathname.match(/^\/api\/native-apps\/([^\/]+)$/);
    if (req.method === "GET" && nativeAppMatch) {
      const id = decodeURIComponent(nativeAppMatch[1]);
      const filePath = path.join(RUNAPP_APPS_DIR, `${id.replace(/\.js$/i, "")}.js`);
      const app = parseAppScript(filePath);
      if (!app) {
        sendJson(res, 404, { error: `Configured app '${id}' not found in ~/.runapp/apps` });
        return;
      }
      sendJson(res, 200, { ok: true, app });
      return;
    }

    // 2.7 Delete Native App: DELETE /api/native-apps/:id
    if (req.method === "DELETE" && nativeAppMatch) {
      const id = decodeURIComponent(nativeAppMatch[1]);
      const filePath = path.join(RUNAPP_APPS_DIR, `${id.replace(/\.js$/i, "")}.js`);
      if (!fs.existsSync(filePath)) {
        sendJson(res, 404, { error: `Configured app '${id}' not found` });
        return;
      }
      try {
        const shouldUnregister = urlObj.searchParams.get("unregister") !== "false";
        const parsed = parseAppScript(filePath);
        await cleanupNativeAppArtifacts(filePath, parsed, {
          unregister: shouldUnregister,
          removeShortcuts: true,
          removeShortcutDir: true,
        });

        fs.unlinkSync(filePath);
        sendJson(res, 200, { ok: true, message: `Application '${id}' deleted successfully` });
      } catch (err) {
        sendJson(res, 500, { error: `Failed to delete file: ${err.message}` });
      }
      return;
    }

    // 2.8 Stream local icon file: GET /api/icon?path=...
    if (req.method === "GET" && pathname === "/api/icon") {
      const iconPath = urlObj.searchParams.get("path");
      if (!iconPath || !fs.existsSync(iconPath)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const ext = path.extname(iconPath).toLowerCase();
      const mimeTypes = {
        ".png": "image/png",
        ".svg": "image/svg+xml",
        ".ico": "image/x-icon",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
      };
      const contentType = mimeTypes[ext] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "public, max-age=3600" });
      fs.createReadStream(iconPath).pipe(res);
      return;
    }


    // 3. Single app detail: GET /api/apps/:mutex
    const appMatch = pathname.match(/^\/api\/apps\/([^\/]+)$/);
    if (req.method === "GET" && appMatch) {

      const mutexName = decodeURIComponent(appMatch[1]);
      const files = listStateFiles();
      let foundDoc = null;
      let foundPath = null;

      for (const filePath of files) {
        const doc = readStateDoc(filePath);
        if (doc && (doc.mutexName === mutexName || doc.name === mutexName)) {
          foundDoc = doc;
          foundPath = filePath;
          break;
        }
      }

      if (!foundDoc) {
        sendJson(res, 404, { error: `App '${mutexName}' not found` });
        return;
      }

      sendJson(res, 200, getAppSummary(foundDoc, foundPath));
      return;
    }

    // 4. Stop app: POST /api/apps/:mutex/stop
    const stopMatch = pathname.match(/^\/api\/apps\/([^\/]+)\/stop$/);
    if (req.method === "POST" && stopMatch) {
      const mutexName = decodeURIComponent(stopMatch[1]);
      const files = listStateFiles();
      let targetMutex = mutexName;
      let foundDoc = null;

      for (const filePath of files) {
        const doc = readStateDoc(filePath);
        if (doc && (doc.mutexName === mutexName || doc.name === mutexName)) {
          targetMutex = doc.mutexName;
          foundDoc = doc;
          break;
        }
      }

      if (!foundDoc) {
        sendJson(res, 404, { error: `App '${mutexName}' not found in runtime state` });
        return;
      }

      if (!isPidAlive(foundDoc.ownerPid)) {
        sendJson(res, 400, { error: `App owner process (PID ${foundDoc.ownerPid}) is already dead` });
        return;
      }

      try {
        const result = await sendIpcRequest(targetMutex, { type: "stop-owner" }, 6000);
        if (result.ok) {
          sendJson(res, 200, { ok: true, message: `Stop signal sent to '${foundDoc.name}'` });
        } else {
          sendJson(res, 500, { error: result.error || "App owner rejected stop request" });
        }
      } catch (err) {
        sendJson(res, 500, {
          error: `Failed to communicate with app IPC: ${err.message}`,
        });
      }
      return;
    }

    // 5. Clean stale state file: DELETE /api/apps/:mutex/clean
    const cleanMatch = pathname.match(/^\/api\/apps\/([^\/]+)\/clean$/);
    if (req.method === "DELETE" && cleanMatch) {
      const mutexName = decodeURIComponent(cleanMatch[1]);
      const files = listStateFiles();
      let cleaned = false;

      for (const filePath of files) {
        const doc = readStateDoc(filePath);
        if (doc && (doc.mutexName === mutexName || doc.name === mutexName)) {
          if (isPidAlive(doc.ownerPid)) {
            sendJson(res, 400, { error: `Cannot clean active app (PID ${doc.ownerPid} is still running)` });
            return;
          }
          try {
            fs.unlinkSync(filePath);
            cleaned = true;
          } catch (err) {
            sendJson(res, 500, { error: `Could not delete state file: ${err.message}` });
            return;
          }
          break;
        }
      }

      if (cleaned) {
        sendJson(res, 200, { ok: true, message: "Stale state file removed" });
      } else {
        sendJson(res, 404, { error: `No state file found for '${mutexName}'` });
      }
      return;
    }

    // 6. Action: Open folder / editor: POST /api/actions/open-folder
    if (req.method === "POST" && pathname === "/api/actions/open-folder") {
      const body = await parseJsonBody(req);
      const targetPath = body.path;
      const editor = Boolean(body.editor);

      if (!targetPath) {
        sendJson(res, 400, { error: "Missing 'path' parameter" });
        return;
      }

      try {
        const message = openPathInOs(targetPath, editor);
        sendJson(res, 200, { ok: true, message });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    // 7. Cross-platform filesystem browser: GET /api/fs/list?path=...&mode=folder|file&hidden=0|1
if (req.method === "GET" && pathname === "/api/fs/list") {
      const rawPath = urlObj.searchParams.get("path") || "";
      const mode = urlObj.searchParams.get("mode") === "file" ? "file" : "folder";
      const showHidden = urlObj.searchParams.get("hidden") === "1";
      const rawExts = urlObj.searchParams.get("exts");
      const exts = rawExts
        ? new Set(rawExts.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean).map((e) => e.startsWith(".") ? e : `.${e}`))
        : DEFAULT_ICON_EXTS;
      try {
        const listing = listFsEntries({ targetPath: rawPath, mode, showHidden, exts });
        sendJson(res, 200, listing);
      } catch (err) {
        const code = err && err.code === "EACCES" || err && err.code === "EPERM" ? 403 : 400;
        sendJson(res, code, { ok: false, error: err.message || "Failed to read directory" });
      }
      return;
    }

    // 9. Action: Analyze project folder path: POST /api/actions/analyze-project
    if (req.method === "POST" && pathname === "/api/actions/analyze-project") {
      const body = await parseJsonBody(req);
      if (!body.path || !fs.existsSync(body.path)) {
        sendJson(res, 400, { error: "Provided folder path does not exist on disk" });
        return;
      }
      const analysis = analyzeProjectFolder(path.resolve(body.path));
      sendJson(res, 200, { ok: true, ...analysis });
      return;
    }


    // 11. Action: Save to native runapp storage (~/.runapp/apps): POST /api/actions/save-native-app
    if (req.method === "POST" && pathname === "/api/actions/save-native-app") {
      const body = await parseJsonBody(req);
      const { name, content, createShortcut, registerApp } = body;

      if (!name || !content) {
        sendJson(res, 400, { error: "Both 'name' and 'content' are required" });
        return;
      }

      const safeName = String(name).toLowerCase().replace(/[^a-z0-9_-]/g, "-") || "app";
      const targetFile = path.join(RUNAPP_APPS_DIR, `${safeName}.js`);
      const nextConfig = parseLaunchConfig(content) || {};
      const nextAppName = nextConfig.name || String(name);
      const nextIdentity = nextConfig.mutexName || nextAppName;
      const nextShortcutDir = getReservedShortcutDir(nextIdentity, targetFile);

      // If updating an app and the file/name/identity changed, clean up old artifacts
      const normalizedOldId = body.oldId ? String(body.oldId).replace(/\.js$/i, "") : null;
      const previousFile = normalizedOldId
        ? path.join(RUNAPP_APPS_DIR, `${normalizedOldId}.js`)
        : targetFile;
      if (fs.existsSync(previousFile)) {
        const prevParsed = parseAppScript(previousFile);
        const prevAppName = prevParsed?.name || path.basename(previousFile, ".js");
        const prevIdentity = prevParsed?.config?.mutexName || prevAppName;
        const prevShortcutDir = getReservedShortcutDir(prevIdentity, previousFile);
        const fileChanged = !sameFsPath(previousFile, targetFile);
        const nameChanged = process.platform === "win32"
          ? prevAppName.toLowerCase() !== nextAppName.toLowerCase()
          : prevAppName !== nextAppName;
        const shortcutDirChanged = !sameFsPath(prevShortcutDir, nextShortcutDir);

        if (fileChanged || nameChanged || shortcutDirChanged) {
          await cleanupNativeAppArtifacts(previousFile, prevParsed, {
            unregister: fileChanged || nameChanged,
            removeShortcuts: fileChanged || nameChanged,
            removeShortcutDir: shortcutDirChanged,
          });
        }
        if (fileChanged) {
          try { fs.unlinkSync(previousFile); } catch { /* ignore */ }
        }
      }

      try {
        fs.writeFileSync(targetFile, content, "utf8");
      } catch (err) {
        sendJson(res, 500, { error: `Failed to write script: ${err.message}` });
        return;
      }

      let shortcutOutput = null;
      let registerOutput = null;

      if (createShortcut) {
        try {
          const { stdout } = await execFileAsync(process.execPath, [targetFile, "--create-app"]);
          shortcutOutput = stdout.trim();
        } catch (err) {
          shortcutOutput = `Error: ${err.message}`;
        }
      }

      if (registerApp) {
        try {
          const { stdout } = await execFileAsync(process.execPath, [targetFile, "--register-app"]);
          registerOutput = stdout.trim();
        } catch (err) {
          registerOutput = `Error: ${err.message}`;
        }
      } else if (body.unregisterApp) {
        try {
          const { stdout } = await execFileAsync(process.execPath, [targetFile, "--unregister-app"]);
          registerOutput = stdout.trim();
        } catch (err) {
          registerOutput = `Error: ${err.message}`;
        }
      }

      const parsedApp = parseAppScript(targetFile);

      sendJson(res, 200, {
        ok: true,
        scriptPath: targetFile,
        app: parsedApp,
        shortcutOutput,
        registerOutput,
        message: `Saved script to ${targetFile}`,
      });
      return;
    }

    // 12. Action: Create shortcut for existing script: POST /api/actions/create-shortcut
    if (req.method === "POST" && pathname === "/api/actions/create-shortcut") {
      const body = await parseJsonBody(req);
      if (!body.scriptPath || !fs.existsSync(body.scriptPath)) {
        sendJson(res, 400, { error: "Valid 'scriptPath' parameter is required" });
        return;
      }

      try {
        const { stdout } = await execFileAsync(process.execPath, [body.scriptPath, "--create-app"]);
        sendJson(res, 200, { ok: true, output: stdout.trim() || "Shortcut created successfully" });
      } catch (err) {
        sendJson(res, 500, { error: `Failed to create shortcut: ${err.message}` });
      }
      return;
    }

    // 13. Action: Register app in OS catalog: POST /api/actions/register-app
    if (req.method === "POST" && pathname === "/api/actions/register-app") {
      const body = await parseJsonBody(req);
      if (!body.scriptPath || !fs.existsSync(body.scriptPath)) {
        sendJson(res, 400, { error: "Valid 'scriptPath' parameter is required" });
        return;
      }

      try {
        const { stdout } = await execFileAsync(process.execPath, [body.scriptPath, "--register-app"]);
        sendJson(res, 200, { ok: true, output: stdout.trim() || "Registered app in OS application catalog" });
      } catch (err) {
        sendJson(res, 500, { error: `Failed to register app: ${err.message}` });
      }
      return;
    }

    // 14. Action: Unregister app from OS catalog: POST /api/actions/unregister-app
    if (req.method === "POST" && pathname === "/api/actions/unregister-app") {
      const body = await parseJsonBody(req);
      if (!body.scriptPath || !fs.existsSync(body.scriptPath)) {
        sendJson(res, 400, { error: "Valid 'scriptPath' parameter is required" });
        return;
      }

      try {
        const { stdout } = await execFileAsync(process.execPath, [body.scriptPath, "--unregister-app"]);
        sendJson(res, 200, { ok: true, output: stdout.trim() || "Unregistered app from OS application catalog" });
      } catch (err) {
        sendJson(res, 500, { error: `Failed to unregister app: ${err.message}` });
      }
      return;
    }

    // 14. Action: Launch app directly: POST /api/actions/launch-app
    if (req.method === "POST" && pathname === "/api/actions/launch-app") {
      const body = await parseJsonBody(req);
      if (!body.scriptPath || !fs.existsSync(body.scriptPath)) {
        sendJson(res, 400, { error: "Valid 'scriptPath' parameter is required" });
        return;
      }

      try {
        const child = spawn(process.execPath, [body.scriptPath], {
          cwd: path.dirname(path.resolve(body.scriptPath)),
          detached: true,
          stdio: "ignore",
          windowsHide: false,
        });
        await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("spawn", resolve);
        });
        child.unref();
        sendJson(res, 200, { ok: true, pid: child.pid, message: `Application started with PID ${child.pid}` });
      } catch (err) {
        sendJson(res, 500, { error: `Failed to launch app: ${err.message}` });
      }
      return;
    }

    // Static files
    if (req.method === "GET") {
      serveStaticFile(req, res, pathname);
      return;
    }

    sendJson(res, 405, { error: "Method Not Allowed" });
  } catch (err) {
    console.error("Dashboard server error:", err);
    sendJson(res, 500, { error: "Internal Server Error", details: err.message });
  }
});

// Start listening
server.listen(PORT, HOST, () => {
  const address = `http://${HOST}:${PORT}`;
  console.log(`\x1b[32m✔ Runapp Dashboard running at:\x1b[0m \x1b[36m${address}\x1b[0m`);
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`\x1b[31mPort ${PORT} is in use. Try starting with PORT=<other-port>\x1b[0m`);
  } else {
    console.error("Server error:", err);
  }
  process.exit(1);
});

process.on("SIGINT", () => {
  server.close(() => process.exit(0));
});
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
