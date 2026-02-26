import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------
// Priority order — lower index = higher priority
// ---------------------------------------------------------------------------
const PRIORITY = {
  Helium: 0,
  Chrome: 1,
  Edge: 2,
  Brave: 3,
  Vivaldi: 4,
  Opera: 5,
  Chromium: 6,
};

function priorityOf(name) {
  for (const [key, val] of Object.entries(PRIORITY)) {
    if (name.toLowerCase().includes(key.toLowerCase())) return val;
  }
  return 99;
}

// ---------------------------------------------------------------------------
// Dedup + sort a [{name, path}] array by priority
// ---------------------------------------------------------------------------
function dedup(browsers) {
  const seen = new Set();
  const unique = [];
  for (const b of browsers) {
    const key = b.path.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(b);
    }
  }
  unique.sort((a, b) => priorityOf(a.name) - priorityOf(b.name));
  return unique;
}

// ---------------------------------------------------------------------------
// Convert a Windows absolute path (C:\...) to a WSL /mnt/ path.
// Only called when running under WSL.
// ---------------------------------------------------------------------------
function winToWsl(winPath) {
  // e.g. "C:\Users\pravi\AppData\Local" → "/mnt/c/Users/pravi/AppData/Local"
  return winPath
    .replace(/^([A-Za-z]):\\/, (_, drive) => `/mnt/${drive.toLowerCase()}/`)
    .replace(/\\/g, "/");
}

// ---------------------------------------------------------------------------
// Check file existence, swallowing all errors.
// ---------------------------------------------------------------------------
function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Run a PowerShell command and return stdout as a string.
// Throws on error so callers can catch and silently skip.
// ---------------------------------------------------------------------------
function runPowerShell(command) {
  return execFileSync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-OutputFormat", "Text",
    "-Command",
    command,
  ], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 8000,
  }).trim();
}

// ---------------------------------------------------------------------------
// Resolve Windows special folders when running under WSL.
// Falls back gracefully if PowerShell is unavailable.
//
// Fix #9: ProgramW6432 is the 64-bit PF on 32-bit processes — not the same
//   as ProgramFiles(x86). We only use LOCALAPPDATA, ProgramFiles, and
//   ProgramFiles(x86) (the WOW64 32-bit folder).
// Fix #2: Use [Environment]::GetEnvironmentVariable for the (x86) key —
//   the ${env:ProgramFiles(x86)} syntax is fragile in PS one-liners.
// ---------------------------------------------------------------------------
function getWindowsFolders() {
  // Prefer env vars set by WSL interop (often already present)
  const fromEnv = {
    localAppData: process.env.LOCALAPPDATA,
    programFiles: process.env.PROGRAMFILES || process.env.ProgramFiles,
    programFilesX86:
      process.env["PROGRAMFILES(X86)"] || process.env["ProgramFiles(x86)"],
  };

  if (fromEnv.localAppData && fromEnv.programFiles && fromEnv.programFilesX86) {
    return fromEnv;
  }

  // One PowerShell call to fetch whatever is missing.
  // Use [Environment]::GetEnvironmentVariable() — safe for keys with parens.
  try {
    const out = runPowerShell(
      "[Environment]::GetFolderPath('LocalApplicationData') + '|' + " +
        "[Environment]::GetFolderPath('ProgramFiles') + '|' + " +
        "[Environment]::GetEnvironmentVariable('ProgramFiles(x86)')",
    );
    const [psLocal, psPF, psPF86] = out.split("|");
    return {
      localAppData: fromEnv.localAppData || psLocal || null,
      programFiles: fromEnv.programFiles || psPF || null,
      programFilesX86: fromEnv.programFilesX86 || psPF86 || null,
    };
  } catch {
    return fromEnv;
  }
}

// ---------------------------------------------------------------------------
// Convert a Windows base dir + relative path to the correct platform path.
// On win32: plain path.join.
// On linux (WSL): convert base to /mnt/ and use forward slashes.
// ---------------------------------------------------------------------------
function buildPath(base, rel) {
  if (process.platform === "linux") {
    const wslBase = base.startsWith("/mnt/") ? base : winToWsl(base);
    return path.posix.join(wslBase, rel.replace(/\\/g, "/"));
  }
  return path.join(base, rel);
}

// ---------------------------------------------------------------------------
// Guard: skip chrome_proxy.exe (the Windows stub that instantly delegates)
// ---------------------------------------------------------------------------
function isProxyExe(p) {
  return p.toLowerCase().endsWith("chrome_proxy.exe");
}

// ---------------------------------------------------------------------------
// Layer 1 — Filesystem scan (Windows / WSL)
// ---------------------------------------------------------------------------
function filesystemScanWindows(folders) {
  const { localAppData: L, programFiles: PF, programFilesX86: PF86 } = folders;

  const candidates = [
    // %LOCALAPPDATA% — per-user installs
    L && { name: "Helium",        rel: "imput\\Helium\\Application\\chrome.exe",              base: L   },
    L && { name: "Chrome",        rel: "Google\\Chrome\\Application\\chrome.exe",             base: L   },
    L && { name: "Chrome Canary", rel: "Google\\Chrome SxS\\Application\\chrome.exe",         base: L   },
    L && { name: "Chromium",      rel: "Chromium\\Application\\chrome.exe",                   base: L   },
    L && { name: "Brave",         rel: "BraveSoftware\\Brave-Browser\\Application\\brave.exe",base: L   },
    L && { name: "Vivaldi",       rel: "Vivaldi\\Application\\vivaldi.exe",                   base: L   },
    L && { name: "Opera",         rel: "Programs\\Opera\\opera.exe",                          base: L   },
    // Fix #7: Opera GX launcher.exe is a stub — use opera.exe instead
    L && { name: "Opera GX",      rel: "Programs\\Opera GX\\opera.exe",                       base: L   },
    // %PROGRAMFILES(X86)% — machine-wide 32-bit installs
    PF86 && { name: "Edge",   rel: "Microsoft\\Edge\\Application\\msedge.exe",                base: PF86 },
    PF86 && { name: "Chrome", rel: "Google\\Chrome\\Application\\chrome.exe",                 base: PF86 },
    PF86 && { name: "Brave",  rel: "BraveSoftware\\Brave-Browser\\Application\\brave.exe",    base: PF86 },
    // %PROGRAMFILES% — machine-wide 64-bit installs
    PF && { name: "Chrome", rel: "Google\\Chrome\\Application\\chrome.exe",                   base: PF  },
    PF && { name: "Edge",   rel: "Microsoft\\Edge\\Application\\msedge.exe",                  base: PF  },
    PF && { name: "Brave",  rel: "BraveSoftware\\Brave-Browser\\Application\\brave.exe",      base: PF  },
  ].filter(Boolean);

  const found = [];
  for (const { name, rel, base } of candidates) {
    const fullPath = buildPath(base, rel);
    if (!isProxyExe(fullPath) && exists(fullPath)) {
      found.push({ name, path: fullPath });
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Layer 2 — Windows Registry via PowerShell
//
// Fix #3: Join script lines with \n so PowerShell parses foreach/if blocks
//         correctly, then Base64-encode to avoid quoting hell entirely.
// Fix #4: Extract only the quoted exe token from the command value — the
//         registry value often includes arguments after the path.
// ---------------------------------------------------------------------------
function registryScanWindows() {
  // We build a PS script and pass it via -EncodedCommand to sidestep all
  // quoting issues between Node string → shell → PowerShell.
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    "$browsers = @()",
    "$roots = @(",
    "  'HKLM:\\SOFTWARE\\Clients\\StartMenuInternet',",
    "  'HKCU:\\SOFTWARE\\Clients\\StartMenuInternet',",
    "  'HKLM:\\SOFTWARE\\WOW6432Node\\Clients\\StartMenuInternet'",
    ")",
    "foreach ($root in $roots) {",
    "  if (Test-Path $root) {",
    "    Get-ChildItem $root | ForEach-Object {",
    "      $name = $_.PSChildName",
    "      $cmd = (Get-ItemProperty \"$($_.PSPath)\\shell\\open\\command\" -ErrorAction SilentlyContinue).'(default)'",
    "      if ($cmd) {",
    // Fix #4: strip trailing args — extract first double-quoted token, or
    // first whitespace-delimited token if no quotes present.
    "        if ($cmd -match '^\"([^\"]+)\"') { $exe = $Matches[1] }",
    "        else { $exe = ($cmd -split '\\s+')[0] }",
    "        $browsers += \"$name|$exe\"",
    "      }",
    "    }",
    "  }",
    "}",
    "$browsers | Select-Object -Unique",
  ].join("\n");

  // Base64-encode the script (UTF-16LE — what PowerShell -EncodedCommand expects)
  const encoded = Buffer.from(script, "utf16le").toString("base64");

  let out;
  try {
    out = execFileSync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      encoded,
    ], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 8000,
    }).trim();
  } catch {
    return [];
  }

  const found = [];
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const pipeIdx = trimmed.indexOf("|");
    if (pipeIdx === -1) continue;

    const regName = trimmed.slice(0, pipeIdx).trim();
    const rawPath = trimmed.slice(pipeIdx + 1).trim();

    if (!rawPath) continue;

    // Skip chrome_proxy.exe
    if (isProxyExe(rawPath)) continue;

    // Skip legacy IE / old HTML-based Edge (not Chromium)
    const lowerRaw = rawPath.toLowerCase();
    if (
      lowerRaw.includes("iexplore.exe") ||
      /system32[/\\]microsoftedge\.exe/.test(lowerRaw)
    ) {
      continue;
    }

    // Derive a friendly name from the registry key name
    let name = regName;
    if (/google.chrome.canary/i.test(regName)) name = "Chrome Canary";
    else if (/google.chrome/i.test(regName)) name = "Chrome";
    else if (/chromium/i.test(regName)) name = "Chromium";
    else if (/brave/i.test(regName)) name = "Brave";
    else if (/vivaldi/i.test(regName)) name = "Vivaldi";
    else if (/opera.gx/i.test(regName)) name = "Opera GX";
    else if (/opera/i.test(regName)) name = "Opera";
    else if (/microsoft.edge/i.test(regName) || /msedge/i.test(regName)) name = "Edge";
    else if (/helium/i.test(regName)) name = "Helium";

    // Fix #7: skip Opera GX if it resolved to launcher.exe
    if (name === "Opera GX" && lowerRaw.endsWith("launcher.exe")) continue;

    // On WSL: convert Windows path to /mnt/ path
    const resolvedPath =
      process.platform === "linux" ? winToWsl(rawPath) : rawPath;

    if (exists(resolvedPath)) {
      found.push({ name, path: resolvedPath });
    }
  }

  return found;
}

// ---------------------------------------------------------------------------
// Layer 3 — where.exe fallback (PATH-based installs on Windows / WSL)
//
// Fix #1: Call where.exe once per exe name via execFileSync (proper arg array)
//         instead of joining all names into one shell string.
//         Also removed the `2>nul` shell redirect — not needed with execFileSync
//         since stderr is simply discarded when the command throws.
// ---------------------------------------------------------------------------
function whereExeFallback() {
  const candidates = [
    { exe: "chrome.exe",   name: "Chrome"  },
    { exe: "msedge.exe",   name: "Edge"    },
    { exe: "brave.exe",    name: "Brave"   },
    { exe: "vivaldi.exe",  name: "Vivaldi" },
    { exe: "opera.exe",    name: "Opera"   },
  ];

  const found = [];
  for (const { exe, name } of candidates) {
    try {
      // where.exe prints one path per line; take the first match.
      // stdio: pipe all three streams so "INFO: Could not find files..." on
      // stderr does not bleed through to the parent process's terminal.
      const raw = execFileSync("where.exe", [exe], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 5000,
        stdio: ["pipe", "pipe", "pipe"],
      }).trim();

      const firstLine = raw.split(/\r?\n/)[0].trim();
      if (!firstLine || isProxyExe(firstLine)) continue;

      const resolvedPath =
        process.platform === "linux" ? winToWsl(firstLine) : firstLine;

      if (exists(resolvedPath)) {
        found.push({ name, path: resolvedPath });
      }
    } catch {
      // Not found in PATH — skip
    }
  }

  return found;
}

// ---------------------------------------------------------------------------
// Windows / WSL combined detection
// Fix #5: All three layers are synchronous — drop the misleading async wrapper.
// ---------------------------------------------------------------------------
function findWindows() {
  const folders = getWindowsFolders();
  const layer1 = filesystemScanWindows(folders);
  const layer2 = registryScanWindows();
  const layer3 = whereExeFallback();
  return dedup([...layer1, ...layer2, ...layer3]);
}

// ---------------------------------------------------------------------------
// macOS detection
// Fix #5: Synchronous filesystem scan + sync execFileSync — no async needed.
// ---------------------------------------------------------------------------
function findMacOS() {
  const home = os.homedir();

  const knownApps = [
    { name: "Chrome",        app: "Google Chrome",        exe: "Google Chrome"        },
    { name: "Chrome Canary", app: "Google Chrome Canary", exe: "Google Chrome Canary" },
    { name: "Chromium",      app: "Chromium",             exe: "Chromium"             },
    { name: "Edge",          app: "Microsoft Edge",       exe: "Microsoft Edge"       },
    { name: "Brave",         app: "Brave Browser",        exe: "Brave Browser"        },
    { name: "Vivaldi",       app: "Vivaldi",              exe: "Vivaldi"              },
    { name: "Opera",         app: "Opera",                exe: "Opera"                },
    { name: "Opera GX",      app: "Opera GX",             exe: "Opera GX"             },
  ];

  const found = [];

  // Layer 1 — known .app paths in /Applications and ~/Applications
  for (const { name, app, exe } of knownApps) {
    for (const base of ["/Applications", path.join(home, "Applications")]) {
      const p = path.join(base, `${app}.app`, "Contents", "MacOS", exe);
      if (exists(p)) {
        found.push({ name, path: p });
        break;
      }
    }
  }

  // Layer 2 — mdfind (Spotlight) fallback for non-standard install locations
  // Fix #10: only probe via mdfind if Layer 1 didn't already find this browser,
  //          avoiding redundant work and duplicate entries before dedup.
  const foundNames = new Set(found.map((b) => b.name));

  const bundleIds = [
    { id: "com.google.Chrome",         name: "Chrome",        exe: "Google Chrome"        },
    { id: "com.google.Chrome.canary",  name: "Chrome Canary", exe: "Google Chrome Canary" },
    { id: "org.chromium.Chromium",     name: "Chromium",      exe: "Chromium"             },
    { id: "com.microsoft.edgemac",     name: "Edge",          exe: "Microsoft Edge"       },
    { id: "com.brave.Browser",         name: "Brave",         exe: "Brave Browser"        },
    { id: "com.vivaldi.Vivaldi",       name: "Vivaldi",       exe: "Vivaldi"              },
    { id: "com.operasoftware.Opera",   name: "Opera",         exe: "Opera"                },
    { id: "com.operasoftware.OperaGX", name: "Opera GX",      exe: "Opera GX"             },
  ];

  for (const { id, name, exe } of bundleIds) {
    if (foundNames.has(name)) continue; // already found via filesystem scan

    try {
      const appPath = execFileSync(
        "mdfind",
        [`kMDItemCFBundleIdentifier == '${id}'`],
        { encoding: "utf8", timeout: 5000 },
      )
        .trim()
        .split("\n")[0];

      if (!appPath) continue;

      const bin = path.join(appPath, "Contents", "MacOS", exe);
      if (exists(bin)) {
        found.push({ name, path: bin });
      }
    } catch {
      // mdfind unavailable or bundle not found — skip
    }
  }

  return dedup(found);
}

// ---------------------------------------------------------------------------
// Linux detection
// Fix #5: All sync — no async needed.
// ---------------------------------------------------------------------------
function findLinux() {
  const found = [];

  // Layer 1 — .desktop file scan
  const desktopDirs = [
    "/usr/share/applications",
    path.join(os.homedir(), ".local", "share", "applications"),
  ];

  const chromiumExePattern =
    /google-chrome|chromium|brave|vivaldi|opera|microsoft-edge/i;

  for (const dir of desktopDirs) {
    if (!exists(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.endsWith(".desktop")) continue;
      try {
        const content = fs.readFileSync(path.join(dir, entry), "utf8");
        const execLine = content
          .split("\n")
          .find((l) => l.startsWith("Exec="));
        if (!execLine) continue;

        // Fix #8: handle "Exec=env VAR=value /path/to/exe %U" prefixes.
        // Walk tokens until we find one that looks like an absolute path.
        const tokens = execLine.slice(5).trim().split(/\s+/);
        let exe = null;
        for (const token of tokens) {
          // Skip field codes (%U, %F, etc.) and VAR=value assignments
          if (token.startsWith("%") || token.includes("=")) continue;
          // Skip known wrapper commands that are not the browser binary
          if (token === "env" || token === "sudo" || token === "nice") continue;
          // First remaining token that starts with / is the binary
          if (token.startsWith("/")) {
            exe = token;
            break;
          }
          // Relative path or bare name — take as-is (which will resolve below)
          exe = token;
          break;
        }

        if (!exe) continue;
        if (!chromiumExePattern.test(exe)) continue;
        if (!exists(exe)) continue;

        // Derive name from executable path
        let name = "Chromium";
        if (/google-chrome/i.test(exe)) name = "Chrome";
        else if (/brave/i.test(exe)) name = "Brave";
        else if (/vivaldi/i.test(exe)) name = "Vivaldi";
        else if (/opera/i.test(exe)) name = "Opera";
        else if (/microsoft-edge/i.test(exe)) name = "Edge";

        found.push({ name, path: exe });
      } catch {
        // Unreadable .desktop file — skip
      }
    }
  }

  // Layer 2 — which fallback
  const candidates = [
    { exe: "google-chrome-stable", name: "Chrome"   },
    { exe: "google-chrome",        name: "Chrome"   },
    { exe: "chromium-browser",     name: "Chromium" },
    { exe: "chromium",             name: "Chromium" },
    { exe: "brave-browser",        name: "Brave"    },
    { exe: "microsoft-edge",       name: "Edge"     },
    { exe: "vivaldi",              name: "Vivaldi"  },
    { exe: "opera",                name: "Opera"    },
  ];

  for (const { exe, name } of candidates) {
    try {
      const p = execFileSync("which", [exe], {
        encoding: "utf8",
        timeout: 3000,
      }).trim();
      if (p && exists(p)) {
        found.push({ name, path: p });
      }
    } catch {
      // Not found in PATH — skip
    }
  }

  return dedup(found);
}

// ---------------------------------------------------------------------------
// Detect whether we are running inside WSL
// Fix #6: Also check /proc/version as a fallback for kernels that don't
//         include "microsoft" in os.release().
// ---------------------------------------------------------------------------
function isWSL() {
  if (process.platform !== "linux") return false;
  if (os.release().toLowerCase().includes("microsoft")) return true;
  try {
    return fs
      .readFileSync("/proc/version", "utf8")
      .toLowerCase()
      .includes("microsoft");
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Detect all installed Chromium-based browsers on the current platform.
 * Returns an array of { name, path } sorted by priority (best first).
 *
 * @returns {Array<{name: string, path: string}>}
 */
export function detectBrowsers() {
  try {
    if (process.platform === "win32") return findWindows();
    if (isWSL()) return findWindows(); // findWindows() is WSL-aware via winToWsl()
    if (process.platform === "darwin") return findMacOS();
    return findLinux(); // native Linux
  } catch {
    return [];
  }
}

/**
 * Find the best available browser, optionally matching a preference string.
 *
 * @param {string} [preference] - Substring matched against browser names (case-insensitive).
 *   e.g. "helium", "chrome", "edge". If the preferred browser is not found,
 *   silently falls back to the highest-priority available browser.
 * @returns {string|null} Absolute path to the browser binary, or null if none found.
 */
export function findBrowser(preference) {
  const browsers = detectBrowsers();
  if (!browsers.length) return null;

  if (preference) {
    const pref = preference.toLowerCase();
    const match = browsers.find((b) => b.name.toLowerCase().includes(pref));
    if (match) return match.path;
    // Silent fallback — preferred browser not found, use highest-priority available
  }

  return browsers[0].path;
}
