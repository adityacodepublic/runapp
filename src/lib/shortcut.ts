/**
 * Cross-platform shortcut creator. Creates a native launchable shortcut
 * for a Node.js/Bun script file — no terminal window appears on launch.
 *
 * Platform implementations:
 *   Windows  — .lnk (via PowerShell COM) + .vbs (WScript.Shell.Run hidden)
 *   WSL      — .sh launcher (PATH-prepend + exec) + .vbs (wsl.exe -e) + .lnk
 *   macOS    — .app bundle (shell script + Info.plist + optional .icns icon)
 *   Linux    — .desktop file (freedesktop.org spec) + normalized .png icon
 *
 * Uses native OS tools plus image normalization helpers for icon assets.
 */

import { execSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crossSpawn from "cross-spawn";
import { prepareIconAssets } from "./icon-normalize.js";
import {
  MISSING_SCRIPT_MESSAGE,
  writeWindowsNotificationScript,
} from "./notify.js";
import { getWindowsTempDir, isWSL, sanitize, toWindowsPath } from "./wsl.js";

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

export interface CreateShortcutOptions {
  /** Application name — used for the shortcut filename and display name. */
  name: string;
  /** Optional identity override used for internal artifact folder derivation. */
  mutexName?: string;
  /** Absolute path to the .js script file the shortcut should run. */
  scriptPath: string;
  /** Absolute path to an icon file (.png/.jpg/.jpeg/.svg/.ico/.webp). */
  icon?: string;
  /**
   * Absolute path to the runtime executable (node, bun, etc.).
   * Defaults to `process.execPath`.
   */
  runtime?: string;
  /**
   * Controls whether a user-visible copy is written next to the launch script.
   * "always" writes/overwrites the visible copy.
   * "if-exists" updates only when the visible copy already exists.
   */
  visibleCopyMode?: "always" | "if-exists";
  /**
   * Whether to place a copy on the user's OS Desktop screen.
   * Defaults to true (set to false for --register-app).
   */
  desktop?: boolean;
}

export interface RegisterShortcutOptions {
  /** Application name — used for the registered app entry. */
  name: string;
  /** Internal path returned by createShortcut(). */
  shortcutPath: string;
}

export interface UnregisterShortcutOptions {
  /** Application name — used for the registered app entry. */
  name: string;
}

export interface CreateShortcutResult {
  /** Internal artifact path stored in the reserved runapp directory. */
  internalPath: string;
  /** User-visible artifact copy path in the launch script directory. */
  visiblePath: string;
  /** Whether the visible artifact was copied/updated. */
  visibleCopied: boolean;
  /** User-visible artifact copy path on the actual OS Desktop screen. */
  desktopPath?: string;
  /** Whether the desktop artifact was copied/updated. */
  desktopCopied?: boolean;
}

/**
 * Create a platform-native shortcut for the given script.
 * Internal artifacts are written into a reserved per-user runapp directory.
 * A user-visible copy of the final shortcut artifact is written next to `scriptPath`.
 *
 * @returns Internal and visible artifact paths.
 */
export async function createShortcut(
  options: CreateShortcutOptions,
): Promise<CreateShortcutResult> {
  const {
    name,
    mutexName,
    scriptPath,
    icon,
    runtime: runtimeInput = process.execPath,
    visibleCopyMode = "always",
    desktop = true,
  } = options;

  // Persist the executable behind version-manager symlinks/junctions, rather
  // than a temporary shell-specific path that can disappear after logout.
  const runtime = fs.realpathSync(runtimeInput);
  const scriptDir = path.dirname(scriptPath);
  const identity = mutexName || name;
  const artifactsDir = getReservedShortcutDir(identity, scriptPath);
  ensureDirExists(artifactsDir);
  const iconTarget = process.platform === "win32" || isWSL() ? "windows" : "unix";
  const [iconAssets, windowsToolPath] = await Promise.all([
    prepareIconAssets(icon, artifactsDir, iconTarget),
    process.platform === "win32"
      ? prepareWindowsToolPath(runtime, scriptDir)
      : Promise.resolve(""),
  ]);

  let internalPath: string;

  if (process.platform === "win32") {
    // UNC WSL path: \\wsl.localhost\\... or \\wsl$\\... — script is on WSL FS.
    // Windows node.exe cannot execute Linux binaries from WSL.
    if (/^\\\\wsl[.$\\]/i.test(scriptPath)) {
      const linuxPath = scriptPath
        .replace(/^\\\\wsl\.localhost\\[^\\]+/i, "")
        .replace(/^\\\\wsl\$\\[^\\]+/i, "")
        .replace(/\\/g, "/");
      throw new Error(
        `Cannot create a Windows shortcut for a script on the WSL filesystem.\n` +
          `The project uses Linux binaries and must be launched from WSL.\n\n` +
          `Run from WSL instead:\n` +
          `  node "${linuxPath}" --create-app`,
      );
    }
    // Linux-style absolute path on Windows (e.g. /home or /mnt) indicates WSL.
    if (scriptPath.startsWith("/")) {
      throw new Error(
        `Script path "${scriptPath}" is not a valid Windows path.\n` +
          `This looks like a WSL path. Run from WSL instead:\n` +
          `  node "${scriptPath}" --create-app`,
      );
    }
    internalPath = createWindowsShortcut(
      name,
      scriptPath,
      scriptDir,
      artifactsDir,
      iconAssets.windowsIcoPath,
      runtime,
      windowsToolPath,
    );
  } else if (isWSL()) {
    // Script on the Windows filesystem (/mnt/d/...): node_modules are Windows binaries.
    if (/^\/mnt\/[a-zA-Z]\//.test(scriptPath)) {
      const winPath = toWindowsPath(scriptPath);
      throw new Error(
        `Cannot create a WSL shortcut for a script on the Windows filesystem.\n` +
          `The project uses Windows binaries and must be launched from PowerShell.\n\n` +
          `Run from Windows PowerShell instead:\n` +
          `  node "${winPath}" --create-app`,
      );
    }
    // WSL filesystem: create a .sh launcher.
    internalPath = createWSLShortcut(
      name,
      scriptPath,
      scriptDir,
      artifactsDir,
      iconAssets.windowsIcoPath,
      runtime,
    );
  } else if (process.platform === "darwin") {
    internalPath = createMacOSShortcut(
      name,
      scriptPath,
      scriptDir,
      artifactsDir,
      iconAssets.unixPngPath,
      runtime,
    );
  } else {
    internalPath = createLinuxShortcut(
      name,
      scriptPath,
      scriptDir,
      artifactsDir,
      iconAssets.unixPngPath,
      runtime,
    );
  }

  const visiblePath = path.join(scriptDir, path.basename(internalPath));
  let visibleCopied = false;
  if (visibleCopyMode === "always") {
    copyArtifact(internalPath, visiblePath);
    visibleCopied = true;
  } else if (fs.existsSync(visiblePath)) {
    copyArtifact(internalPath, visiblePath);
    visibleCopied = true;
  }

  let desktopPath: string | undefined;
  let desktopCopied = false;
  if (desktop) {
    const desktopDir = getOSDesktopDir();
    if (desktopDir && fs.existsSync(desktopDir)) {
      desktopPath = path.join(desktopDir, path.basename(internalPath));
      copyArtifact(internalPath, desktopPath);
      if (process.platform === "linux" && !isWSL() && desktopPath.endsWith(".desktop")) {
        try {
          fs.chmodSync(desktopPath, 0o755);
        } catch {
          // best effort
        }
      }
      desktopCopied = true;
    }
  }

  return { internalPath, visiblePath, visibleCopied, desktopPath, desktopCopied };
}

/**
 * Resolve the user's actual Desktop directory across platforms:
 * - Windows: C:\Users\<Username>\Desktop (or OneDrive\Desktop if redirected)
 * - WSL: /mnt/c/Users/<Username>/Desktop
 * - macOS: /Users/<Username>/Desktop
 * - Linux: ~/Desktop (resolved via XDG_DESKTOP_DIR if available)
 */
export function getOSDesktopDir(): string | null {
  if (process.platform === "win32") {
    const home = os.homedir();
    const oneDriveDesktop = path.join(home, "OneDrive", "Desktop");
    if (fs.existsSync(oneDriveDesktop)) return oneDriveDesktop;
    const standardDesktop = path.join(home, "Desktop");
    if (fs.existsSync(standardDesktop)) return standardDesktop;
    return standardDesktop;
  }

  if (isWSL()) {
    try {
      const winUser = spawnSync("cmd.exe", ["/c", "echo", "%USERPROFILE%"], {
        windowsHide: true,
        timeout: 5000,
      })
        .stdout.toString()
        .trim();
      if (winUser) {
        const wslPath = spawnSync("wslpath", [winUser], { timeout: 5000 })
          .stdout.toString()
          .trim();
        if (wslPath) {
          const oneDrive = path.join(wslPath, "OneDrive", "Desktop");
          if (fs.existsSync(oneDrive)) return oneDrive;
          const std = path.join(wslPath, "Desktop");
          if (fs.existsSync(std)) return std;
        }
      }
    } catch {
      // Fall through
    }
  }

  if (process.platform === "darwin") {
    const macDesktop = path.join(os.homedir(), "Desktop");
    return fs.existsSync(macDesktop) ? macDesktop : null;
  }

  // Linux: check ~/.config/user-dirs.dirs for XDG_DESKTOP_DIR
  try {
    const userDirsFile = path.join(os.homedir(), ".config", "user-dirs.dirs");
    if (fs.existsSync(userDirsFile)) {
      const content = fs.readFileSync(userDirsFile, "utf8");
      const match = content.match(/^XDG_DESKTOP_DIR="?([^"\r\n]+)"?/m);
      if (match && match[1]) {
        const resolved = match[1].replace("$HOME", os.homedir());
        if (fs.existsSync(resolved)) return resolved;
      }
    }
  } catch {
    // Fall through
  }

  const defaultDesktop = path.join(os.homedir(), "Desktop");
  return defaultDesktop;
}

function getReservedShortcutDir(identity: string, scriptPath: string): string {
  const id = createHash("sha1").update(scriptPath).digest("hex").slice(0, 10);
  const safeIdentity = identity.replace(/[^a-zA-Z0-9_-]/g, "-");
  return path.join(os.homedir(), ".runapp", "shortcuts", `${safeIdentity}-${id}`);
}

function copyArtifact(sourcePath: string, targetPath: string): void {
  fs.rmSync(targetPath, { recursive: true, force: true });

  const stat = fs.statSync(sourcePath);
  if (stat.isDirectory()) {
    fs.cpSync(sourcePath, targetPath, { recursive: true });
    return;
  }

  ensureDirExists(path.dirname(targetPath));
  fs.copyFileSync(sourcePath, targetPath);
}

/**
 * Register a created launcher artifact in per-user OS app locations so it
 * becomes discoverable in default app search interfaces.
 *
 * Windows / WSL: Start Menu Programs
 * macOS:         ~/Applications
 * Linux:         ~/.local/share/applications
 */
export async function registerShortcut(
  options: RegisterShortcutOptions,
): Promise<string> {
  const { name, shortcutPath } = options;

  if (process.platform === "win32" || isWSL()) {
    return registerWindowsStartMenuShortcut(name, shortcutPath);
  }
  if (process.platform === "darwin") {
    return registerMacOSApplication(name, shortcutPath);
  }
  return registerLinuxDesktopEntry(name, shortcutPath);
}

export async function unregisterShortcut(
  options: UnregisterShortcutOptions,
): Promise<{ path: string; removed: boolean }> {
  const { name } = options;

  if (process.platform === "win32" || isWSL()) {
    const targetPath = getWindowsStartMenuShortcutPath(name);
    return removeRegisteredPath(targetPath);
  }
  if (process.platform === "darwin") {
    const targetPath = getMacOSApplicationsPath(name);
    return removeRegisteredPath(targetPath);
  }

  const targetPath = getLinuxDesktopEntryPath(name);
  return removeRegisteredPath(targetPath);
}

function removeRegisteredPath(targetPath: string): { path: string; removed: boolean } {
  if (!fs.existsSync(targetPath)) {
    return { path: targetPath, removed: false };
  }

  const stat = fs.statSync(targetPath);
  if (stat.isDirectory()) {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } else {
    fs.unlinkSync(targetPath);
  }

  return { path: targetPath, removed: true };
}

function resolveWindowsAppDataDir(): string {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (!appData) {
      throw new Error("APPDATA is not set. Cannot register Start Menu app.");
    }
    return appData;
  }

  try {
    const winPath = spawnSync("cmd.exe", ["/c", "echo", "%APPDATA%"], {
      windowsHide: true,
      timeout: 5000,
    })
      .stdout.toString()
      .trim();
    if (!winPath) {
      throw new Error("Could not resolve %APPDATA% from cmd.exe.");
    }

    const wslPath = spawnSync("wslpath", [winPath], { timeout: 5000 })
      .stdout.toString()
      .trim();
    if (!wslPath) {
      throw new Error("Could not convert APPDATA path via wslpath.");
    }

    return wslPath;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to resolve Windows APPDATA path: ${msg}`);
  }
}

function registerWindowsStartMenuShortcut(
  name: string,
  shortcutPath: string,
): string {
  if (!shortcutPath.toLowerCase().endsWith(".lnk")) {
    throw new Error(
      `Expected a .lnk shortcut for Windows registration, got: ${shortcutPath}`,
    );
  }

  const startMenuDir = getWindowsStartMenuProgramsDir();
  ensureDirExists(startMenuDir);

  const targetPath = path.join(startMenuDir, `${name}.lnk`);
  fs.copyFileSync(shortcutPath, targetPath);
  return targetPath;
}

function getWindowsStartMenuProgramsDir(): string {
  const appDataDir = resolveWindowsAppDataDir();
  return path.join(
    appDataDir,
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
  );
}

function getWindowsStartMenuShortcutPath(name: string): string {
  return path.join(getWindowsStartMenuProgramsDir(), `${name}.lnk`);
}

function ensureDirExists(dirPath: string): void {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      throw error;
    }
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(dirPath);
  } catch {
    throw new Error(`Could not create directory: ${dirPath}`);
  }

  if (!stat.isDirectory()) {
    throw new Error(`Path exists but is not a directory: ${dirPath}`);
  }
}

function registerMacOSApplication(name: string, appPath: string): string {
  if (!appPath.endsWith(".app")) {
    throw new Error(`Expected a .app bundle for macOS registration, got: ${appPath}`);
  }
  if (!fs.existsSync(appPath)) {
    throw new Error(`App bundle not found: ${appPath}`);
  }

  const applicationsDir = path.join(os.homedir(), "Applications");
  fs.mkdirSync(applicationsDir, { recursive: true });

  const targetPath = getMacOSApplicationsPath(name);
  fs.rmSync(targetPath, { recursive: true, force: true });
  fs.cpSync(appPath, targetPath, { recursive: true });

  return targetPath;
}

function getMacOSApplicationsPath(name: string): string {
  return path.join(os.homedir(), "Applications", `${name}.app`);
}

function registerLinuxDesktopEntry(name: string, desktopPath: string): string {
  if (!desktopPath.endsWith(".desktop")) {
    throw new Error(
      `Expected a .desktop file for Linux registration, got: ${desktopPath}`,
    );
  }
  if (!fs.existsSync(desktopPath)) {
    throw new Error(`Desktop entry not found: ${desktopPath}`);
  }

  const applicationsDir = path.join(os.homedir(), ".local", "share", "applications");
  fs.mkdirSync(applicationsDir, { recursive: true });

  const targetPath = getLinuxDesktopEntryPath(name);
  fs.copyFileSync(desktopPath, targetPath);
  fs.chmodSync(targetPath, 0o755);
  return targetPath;
}

function getLinuxDesktopEntryPath(name: string): string {
  return path.join(os.homedir(), ".local", "share", "applications", `${name}.desktop`);
}

// ---------------------------------------------------------------------------
// Windows (.lnk + .vbs)
// ---------------------------------------------------------------------------

/**
 * Escape a path for embedding inside VBScript double-quoted strings.
 * VBScript uses `""` to represent a literal `"` inside a string.
 */
function vbsQuote(s: string): string {
  return s.replace(/"/g, '""');
}

/**
 * Resolve an icon path to a Windows-native path, handling the case where
 * the consumer passes a Windows-style path (e.g. `D:\...\icon.ico`) from
 * WSL. `path.resolve()` on Linux would mangle such a path by prepending
 * the cwd, so we detect the Windows format and return it as-is.
 */
function resolveWindowsIconPath(iconPath: string): string {
  // Already a Windows absolute path (e.g. D:\... or C:\...)
  if (/^[A-Za-z]:[/\\]/.test(iconPath)) {
    return iconPath;
  }
  // WSL/Linux path — resolve and convert
  return toWindowsPath(path.resolve(iconPath));
}

/**
 * Escape a path for embedding inside PowerShell single-quoted strings.
 * PowerShell uses `''` to represent a literal `'` inside a single-quoted string.
 */
function psQuote(s: string): string {
  return s.replace(/'/g, "''");
}

function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

async function prepareWindowsToolPath(runtime: string, scriptDir: string): Promise<string> {
  // Probe the executable, not just its PATH directory: version-manager shims
  // can live elsewhere. Failure is optional for applications using only Bun.
  const nodeDirectory = new Promise<string | undefined>((resolve) => {
    const child = crossSpawn("node", [
      "-p", "JSON.stringify(process.versions.bun ? null : process.execPath)",
    ], { cwd: scriptDir, windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (data: string) => {
      output += data;
      if (output.length > 65536) {
        child.kill();
        resolve(undefined);
      }
    });
    child.once("error", () => resolve(undefined));
    child.once("close", (code) => {
      if (code !== 0) return resolve(undefined);
      try {
        const executable: unknown = JSON.parse(output.trim());
        if (typeof executable === "string" && path.isAbsolute(executable)) {
          const resolved = fs.realpathSync(executable);
          if (fs.statSync(resolved).isFile()) return resolve(path.dirname(resolved));
        }
      } catch {
        // Nonstandard or unavailable Node launchers must not block creation.
      }
      resolve(undefined);
    });
  });
  const inheritedPath = Object.entries(process.env)
    .find(([key]) => key.toUpperCase() === "PATH")?.[1] || "";
  // Directory checks and the Node probe run concurrently, preserving PATH order.
  const [nodeDir, directories] = await Promise.all([
    nodeDirectory,
    Promise.all([path.dirname(runtime), ...inheritedPath.split(path.delimiter)].map(async (entry) => {
      if (!entry || !path.isAbsolute(entry)) return undefined;
      try {
        const resolved = await fs.promises.realpath(entry);
        return (await fs.promises.stat(resolved)).isDirectory() ? resolved : undefined;
      } catch {
        return undefined;
      }
    })),
  ]);
  const seen = new Set<string>();
  return [directories[0], nodeDir, ...directories.slice(1)].filter((entry): entry is string => {
    if (!entry || seen.has(entry.toLowerCase())) return false;
    seen.add(entry.toLowerCase());
    return true;
  }).join(path.delimiter);
}

function createWindowsShortcut(
  name: string,
  scriptPath: string,
  scriptDir: string,
  artifactsDir: string,
  iconIcoPath: string | undefined,
  runtime: string,
  toolPath: string,
): string {
  const notifyScript = writeWindowsNotificationScript(
    name,
    MISSING_SCRIPT_MESSAGE,
    artifactsDir,
  );

  // 1. Create the .vbs launcher (hides the console window)
  const vbsPath = path.join(artifactsDir, `${name}.vbs`);
  const vbsContent = [
    `Set shell = CreateObject("WScript.Shell")`,
    `Set fso = CreateObject("Scripting.FileSystemObject")`,
    `If Not fso.FileExists("${vbsQuote(scriptPath)}") Then`,
    `  shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ""${vbsQuote(notifyScript.windowsPath)}""", 0, True`,
    `  WScript.Quit 1`,
    `End If`,
    `Set env = shell.Environment("Process")`,
    `env("PATH") = "${vbsQuote(toolPath)};" & env("PATH")`,
    `shell.CurrentDirectory = "${vbsQuote(scriptDir)}"`,
    `shell.Run """${vbsQuote(runtime)}"" ""${vbsQuote(scriptPath)}""", 0, False`,
  ].join("\r\n");
  fs.writeFileSync(vbsPath, vbsContent, "utf8");

  // 2. Create the .lnk shortcut via PowerShell COM
  //    Point directly at the canonical .vbs so Shortcut Properties and
  //    "Open File Location" resolve to internal launcher artifacts.
  const lnkPath = path.join(artifactsDir, `${name}.lnk`);
  const psLines = [
    `$ws = New-Object -ComObject WScript.Shell`,
    `$s = $ws.CreateShortcut('${psQuote(lnkPath)}')`,
    `$s.TargetPath = '${psQuote(vbsPath)}'`,
    `$s.WorkingDirectory = '${psQuote(scriptDir)}'`,
    `$s.Description = '${psQuote(name)}'`,
  ];

  if (iconIcoPath) {
    psLines.push(`$s.IconLocation = '${psQuote(path.resolve(iconIcoPath))}, 0'`);
  }

  psLines.push(`$s.Save()`);

  spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psLines.join("; ")],
    { windowsHide: true, timeout: 15000 },
  );

  return lnkPath;
}

// ---------------------------------------------------------------------------
// WSL (creates .sh launcher + Windows .lnk + .vbs)
//
// Strategy: write a small .sh launcher next to the script at creation time.
// The .sh prepends dirname(runtime) to PATH and exec's the runtime directly.
// The .vbs calls "wsl.exe -e <name>.sh" — no shell init, no plugin loading,
// no lazy-loading issues with nvm/fnm/volta/zinit/oh-my-zsh/etc.
//
// Why PATH prepend instead of just exec'ing the absolute runtime?
//   Child processes spawned by the script (e.g. "pnpm dev" → next, vite, etc.)
//   need node, pnpm, npx etc. on PATH. dirname(runtime) contains all of them
//   for any version manager (nvm, fnm, volta) — captured at creation time.
//
// Files created (internal artifactsDir):
//   <name>.sh   — bash launcher: export PATH + cd + exec
//   <name>.vbs  — hidden-window bridge: wscript.exe → wsl.exe -e <name>.sh
//   <name>.lnk  — Windows shortcut → <name>.vbs
// ---------------------------------------------------------------------------

function createWSLShortcut(
  name: string,
  scriptPath: string,
  scriptDir: string,
  artifactsDir: string,
  iconIcoPath: string | undefined,
  runtime: string,
): string {
  const runtimeBinDir = path.dirname(runtime);
  const notifyScript = writeWindowsNotificationScript(
    name,
    MISSING_SCRIPT_MESSAGE,
    artifactsDir,
  );

  // 1. Write the .sh launcher
  const shPath = path.join(artifactsDir, `${name}.sh`);
  const shContent = [
    `#!/bin/bash`,
    `if [ ! -f ${shellSingleQuote(scriptPath)} ]; then`,
    `  powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${shellSingleQuote(notifyScript.windowsPath)} >/dev/null 2>&1`,
    `  exit 1`,
    `fi`,
    `export PATH="${runtimeBinDir}:$PATH"`,
    `cd "${scriptDir}"`,
    `exec "${runtime}" "${scriptPath}"`,
  ].join("\n");
  fs.writeFileSync(shPath, shContent, { encoding: "utf8", mode: 0o755 });

  // 2. Write the .vbs launcher (hidden console window)
  //    wsl.exe -e runs the .sh directly — no shell init needed.
  const vbsPath = path.join(artifactsDir, `${name}.vbs`);
  const winVbsPath = toWindowsPath(vbsPath);
  const vbsContent =
    `CreateObject("WScript.Shell").Run "wsl.exe -e ""${vbsQuote(shPath)}""", 0, False`;
  fs.writeFileSync(vbsPath, vbsContent, "utf8");

  // 3. Write the .lnk via a temp .ps1 file (avoids bash $ escaping)
  const lnkPath = path.join(artifactsDir, `${name}.lnk`);
  const winLnkPath = toWindowsPath(lnkPath);
  const winScriptDir = toWindowsPath(scriptDir);

  const psLines = [
    `$ws = New-Object -ComObject WScript.Shell`,
    `$s = $ws.CreateShortcut('${psQuote(winLnkPath)}')`,
    `$s.TargetPath = '${psQuote(winVbsPath)}'`,
    `$s.WorkingDirectory = '${psQuote(winScriptDir)}'`,
    `$s.Description = '${psQuote(name)}'`,
  ];

  if (iconIcoPath) {
    const winIcon = resolveWindowsIconPath(iconIcoPath);
    psLines.push(`$s.IconLocation = '${psQuote(winIcon)}, 0'`);
  }

  psLines.push(`$s.Save()`);

  const tmpDir = getWindowsTempDir();
  const ps1Path = path.join(tmpDir, "runapp-shortcut.ps1");
  fs.writeFileSync(ps1Path, psLines.join("\n"), "utf8");
  const winPs1Path = toWindowsPath(ps1Path);

  spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", winPs1Path],
    { windowsHide: true, timeout: 15000 },
  );

  return lnkPath;
}

// ---------------------------------------------------------------------------
// macOS (.app bundle)
// ---------------------------------------------------------------------------

function createMacOSShortcut(
  name: string,
  scriptPath: string,
  scriptDir: string,
  artifactsDir: string,
  iconPngPath: string | undefined,
  runtime: string,
): string {
  const title = sanitize(name);
  const message = sanitize(MISSING_SCRIPT_MESSAGE);
  const appPath = path.join(artifactsDir, `${name}.app`);
  const contentsDir = path.join(appPath, "Contents");
  const macosDir = path.join(contentsDir, "MacOS");
  const resourcesDir = path.join(contentsDir, "Resources");

  // Create directory structure
  fs.mkdirSync(macosDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  // Launcher shell script — executed directly by Finder (no Terminal.app)
  const launcherPath = path.join(macosDir, name);
  const launcherContent = [
    `#!/bin/bash`,
    `if [ ! -f ${shellSingleQuote(scriptPath)} ]; then`,
    `  osascript -e 'display notification "${message}" with title "${title}"' >/dev/null 2>&1`,
    `  exit 1`,
    `fi`,
    `exec "${runtime}" "${scriptPath}"`,
  ].join("\n");
  fs.writeFileSync(launcherPath, launcherContent, { mode: 0o755 });

  // Convert icon if provided
  let hasIcon = false;
  if (iconPngPath) {
    convertPngToIcns(iconPngPath, path.join(resourcesDir, "app.icns"));
    hasIcon = true;
  }

  // Info.plist
  const sanitizedBundleId = name
    .replace(/[^a-zA-Z0-9.-]/g, "-")
    .toLowerCase();
  const plist = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"`,
    `  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `    <key>CFBundlePackageType</key>`,
    `    <string>APPL</string>`,
    `    <key>CFBundleExecutable</key>`,
    `    <string>${escapeXml(name)}</string>`,
    `    <key>CFBundleName</key>`,
    `    <string>${escapeXml(name)}</string>`,
    `    <key>CFBundleIdentifier</key>`,
    `    <string>com.runapp.${escapeXml(sanitizedBundleId)}</string>`,
    `    <key>CFBundleVersion</key>`,
    `    <string>1.0</string>`,
    `    <key>LSUIElement</key>`,
    `    <true/>`,
    ...(hasIcon
      ? [
          `    <key>CFBundleIconFile</key>`,
          `    <string>app.icns</string>`,
        ]
      : []),
    `</dict>`,
    `</plist>`,
  ].join("\n");
  fs.writeFileSync(path.join(contentsDir, "Info.plist"), plist, "utf8");

  // PkgInfo (optional but conventional)
  fs.writeFileSync(path.join(contentsDir, "PkgInfo"), "APPL????", "utf8");

  return appPath;
}

/**
 * Convert a PNG file to .icns using native macOS tools (sips + iconutil).
 */
function convertPngToIcns(pngPath: string, icnsPath: string): void {
  const tmpDir = fs.mkdtempSync(path.join("/tmp", "runapp-icon-"));
  const tmpPng = path.join(tmpDir, "icon.png");
  const iconsetDir = path.join(tmpDir, "app.iconset");

  try {
    fs.copyFileSync(pngPath, tmpPng);
    fs.mkdirSync(iconsetDir);

    // Generate all required iconset sizes using sips
    const sizes: Array<[number, string]> = [
      [16, "icon_16x16.png"],
      [32, "icon_16x16@2x.png"],
      [32, "icon_32x32.png"],
      [64, "icon_32x32@2x.png"],
      [128, "icon_128x128.png"],
      [256, "icon_128x128@2x.png"],
      [256, "icon_256x256.png"],
      [512, "icon_256x256@2x.png"],
      [512, "icon_512x512.png"],
      [1024, "icon_512x512@2x.png"],
    ];

    for (const [size, filename] of sizes) {
      execSync(
        `sips -z ${size} ${size} "${tmpPng}" --out "${path.join(iconsetDir, filename)}"`,
        { stdio: "ignore", timeout: 10000 },
      );
    }

    // Convert iconset to icns
    execSync(`iconutil -c icns "${iconsetDir}" -o "${icnsPath}"`, {
      stdio: "ignore",
      timeout: 10000,
    });
  } finally {
    // Clean up temp files
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

/** Escape special XML characters in attribute/element values. */
function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// ---------------------------------------------------------------------------
// Linux (.desktop file + normalized .png icon)
// ---------------------------------------------------------------------------

function createLinuxShortcut(
  name: string,
  scriptPath: string,
  scriptDir: string,
  artifactsDir: string,
  iconPngPath: string | undefined,
  runtime: string,
): string {
  const iconPath = iconPngPath ? path.resolve(iconPngPath) : "";
  const launcherPath = path.join(artifactsDir, `${name}.sh`);
  const title = sanitize(name);
  const message = sanitize(MISSING_SCRIPT_MESSAGE);

  const launcherLines = [
    `#!/bin/bash`,
    `if [ ! -f ${shellSingleQuote(scriptPath)} ]; then`,
    `  notify-send -a ${shellSingleQuote(title)} ${shellSingleQuote(title)} ${shellSingleQuote(message)} >/dev/null 2>&1 || true`,
    `  exit 1`,
    `fi`,
    `cd "${scriptDir}"`,
    `exec "${runtime}" "${scriptPath}"`,
  ];
  fs.writeFileSync(launcherPath, launcherLines.join("\n") + "\n", {
    encoding: "utf8",
    mode: 0o755,
  });

  const desktopPath = path.join(artifactsDir, `${name}.desktop`);
  const lines = [
    `[Desktop Entry]`,
    `Version=1.1`,
    `Type=Application`,
    `Name=${name}`,
    `Comment=Launch ${name}`,
    `Exec="${launcherPath}"`,
    `Terminal=false`,
    `Categories=Utility;`,
  ];

  if (iconPath) {
    lines.push(`Icon=${iconPath}`);
  }

  fs.writeFileSync(desktopPath, lines.join("\n") + "\n", "utf8");

  // Make the .desktop file executable (required by some DEs like GNOME)
  fs.chmodSync(desktopPath, 0o755);

  return desktopPath;
}
