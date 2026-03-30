import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Public types

export interface BrowserInfo {
  name: string;
  path: string;
}

// Priority order — lower index = higher priority

const PRIORITY: Array<{ key: string; order: number }> = [
  // Specific channel names before generic names to avoid substring collisions.
  { key: "Chrome Canary", order: 11 },
  { key: "Chrome Beta", order: 12 },
  { key: "Chrome Dev", order: 13 },
  { key: "Edge Beta", order: 14 },
  { key: "Edge Dev", order: 15 },
  { key: "Brave Beta", order: 16 },
  { key: "Brave Nightly", order: 17 },
  { key: "Opera GX", order: 7 },
  { key: "Ungoogled Chromium", order: 18 },
  // Stable/default priority order.
  { key: "Helium", order: 0 },
  { key: "Chrome", order: 1 },
  { key: "Edge", order: 2 },
  { key: "Brave", order: 3 },
  { key: "Vivaldi", order: 4 },
  { key: "Opera", order: 5 },
  { key: "Chromium", order: 6 },
  { key: "Arc", order: 8 },
];

function priorityOf(name: string): number {
  for (const { key, order } of PRIORITY) {
    if (name.toLowerCase().includes(key.toLowerCase())) return order;
  }
  return 99;
}

// Dedup + sort a BrowserInfo[] by priority

function dedup(browsers: BrowserInfo[]): BrowserInfo[] {
  const seen = new Set<string>();
  const unique: BrowserInfo[] = [];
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

// Convert a Windows absolute path (C:\...) to a WSL /mnt/ path.
// Only called when running under WSL.

function winToWsl(winPath: string): string {
  // e.g. "C:\Users\pravi\AppData\Local" → "/mnt/c/Users/pravi/AppData/Local"
  return winPath
    .replace(/^([A-Za-z]):\\/, (_, drive: string) => `/mnt/${drive.toLowerCase()}/`)
    .replace(/\\/g, "/");
}

// Check file existence (ignore errors).

function exists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

// Run a PowerShell command and return stdout as a string. Throws on error.

function runPowerShell(command: string): string {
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

// Resolved Windows special folders

interface WindowsFolders {
  localAppData: string | undefined;
  programFiles: string | undefined;
  programFilesX86: string | undefined;
}

// Resolve Windows special folders when running under WSL. Falls back if PowerShell is unavailable.

function getWindowsFolders(): WindowsFolders {
  // Prefer env vars set by WSL interop (often already present)
  const fromEnv: WindowsFolders = {
    localAppData: process.env.LOCALAPPDATA,
    programFiles: process.env.PROGRAMFILES || process.env.ProgramFiles,
    programFilesX86:
      process.env["PROGRAMFILES(X86)"] || process.env["ProgramFiles(x86)"],
  };

  if (fromEnv.localAppData && fromEnv.programFiles && fromEnv.programFilesX86) {
    return fromEnv;
  }

  try {
    const out = runPowerShell(
      "[Environment]::GetFolderPath('LocalApplicationData') + '|' + " +
        "[Environment]::GetFolderPath('ProgramFiles') + '|' + " +
        "[Environment]::GetEnvironmentVariable('ProgramFiles(x86)')",
    );
    const [psLocal, psPF, psPF86] = out.split("|");
    return {
      localAppData: fromEnv.localAppData || psLocal || undefined,
      programFiles: fromEnv.programFiles || psPF || undefined,
      programFilesX86: fromEnv.programFilesX86 || psPF86 || undefined,
    };
  } catch {
    return fromEnv;
  }
}

// ---------------------------------------------------------------------------
// Convert a Windows base dir + relative path to the correct platform path.
// ---------------------------------------------------------------------------

function buildPath(base: string, rel: string): string {
  if (process.platform === "linux") {
    const wslBase = base.startsWith("/mnt/") ? base : winToWsl(base);
    return path.posix.join(wslBase, rel.replace(/\\/g, "/"));
  }
  return path.join(base, rel);
}

// ---------------------------------------------------------------------------
// Guard: skip chrome_proxy.exe
// ---------------------------------------------------------------------------

function isProxyExe(p: string): boolean {
  return p.toLowerCase().endsWith("chrome_proxy.exe");
}

// ---------------------------------------------------------------------------
// Layer 1 — Filesystem scan (Windows / WSL)
// ---------------------------------------------------------------------------

interface Candidate {
  name: string;
  rel: string;
  base: string;
}

function filesystemScanWindows(folders: WindowsFolders): BrowserInfo[] {
  const { localAppData: L, programFiles: PF, programFilesX86: PF86 } = folders;

  const candidates: Array<Candidate | false> = [
    // %LOCALAPPDATA% — per-user installs
    L ? { name: "Helium",        rel: "imput\\Helium\\Application\\chrome.exe",               base: L   } : false,
    L ? { name: "Arc",           rel: "Programs\\Arc\\Arc.exe",                                 base: L   } : false,
    L ? { name: "Chrome",        rel: "Google\\Chrome\\Application\\chrome.exe",              base: L   } : false,
    L ? { name: "Chrome Canary", rel: "Google\\Chrome SxS\\Application\\chrome.exe",          base: L   } : false,
    L ? { name: "Chrome Beta",   rel: "Google\\Chrome Beta\\Application\\chrome.exe",         base: L   } : false,
    L ? { name: "Chrome Dev",    rel: "Google\\Chrome Dev\\Application\\chrome.exe",          base: L   } : false,
    L ? { name: "Chromium",      rel: "Chromium\\Application\\chrome.exe",                    base: L   } : false,
    L ? { name: "Ungoogled Chromium", rel: "Programs\\Ungoogled Chromium\\chrome.exe",         base: L   } : false,
    L ? { name: "Brave",         rel: "BraveSoftware\\Brave-Browser\\Application\\brave.exe", base: L   } : false,
    L ? { name: "Brave Beta",    rel: "BraveSoftware\\Brave-Browser-Beta\\Application\\brave.exe", base: L } : false,
    L ? { name: "Brave Nightly", rel: "BraveSoftware\\Brave-Browser-Nightly\\Application\\brave.exe", base: L } : false,
    L ? { name: "Vivaldi",       rel: "Vivaldi\\Application\\vivaldi.exe",                    base: L   } : false,
    L ? { name: "Opera",         rel: "Programs\\Opera\\opera.exe",                           base: L   } : false,
    L ? { name: "Opera GX",      rel: "Programs\\Opera GX\\opera.exe",                        base: L   } : false,
    // %PROGRAMFILES(X86)% — machine-wide 32-bit installs
    PF86 ? { name: "Edge",   rel: "Microsoft\\Edge\\Application\\msedge.exe",                base: PF86 } : false,
    PF86 ? { name: "Edge Beta", rel: "Microsoft\\Edge Beta\\Application\\msedge.exe",         base: PF86 } : false,
    PF86 ? { name: "Edge Dev",  rel: "Microsoft\\Edge Dev\\Application\\msedge.exe",          base: PF86 } : false,
    PF86 ? { name: "Chrome", rel: "Google\\Chrome\\Application\\chrome.exe",                 base: PF86 } : false,
    PF86 ? { name: "Chrome Beta", rel: "Google\\Chrome Beta\\Application\\chrome.exe",        base: PF86 } : false,
    PF86 ? { name: "Chrome Dev",  rel: "Google\\Chrome Dev\\Application\\chrome.exe",         base: PF86 } : false,
    PF86 ? { name: "Brave",  rel: "BraveSoftware\\Brave-Browser\\Application\\brave.exe",    base: PF86 } : false,
    PF86 ? { name: "Brave Beta", rel: "BraveSoftware\\Brave-Browser-Beta\\Application\\brave.exe", base: PF86 } : false,
    PF86 ? { name: "Brave Nightly", rel: "BraveSoftware\\Brave-Browser-Nightly\\Application\\brave.exe", base: PF86 } : false,
    // %PROGRAMFILES% — machine-wide 64-bit installs
    PF ? { name: "Chrome", rel: "Google\\Chrome\\Application\\chrome.exe",                   base: PF  } : false,
    PF ? { name: "Chrome Beta", rel: "Google\\Chrome Beta\\Application\\chrome.exe",          base: PF  } : false,
    PF ? { name: "Chrome Dev", rel: "Google\\Chrome Dev\\Application\\chrome.exe",            base: PF  } : false,
    PF ? { name: "Edge",   rel: "Microsoft\\Edge\\Application\\msedge.exe",                  base: PF  } : false,
    PF ? { name: "Edge Beta", rel: "Microsoft\\Edge Beta\\Application\\msedge.exe",           base: PF  } : false,
    PF ? { name: "Edge Dev", rel: "Microsoft\\Edge Dev\\Application\\msedge.exe",             base: PF  } : false,
    PF ? { name: "Brave",  rel: "BraveSoftware\\Brave-Browser\\Application\\brave.exe",      base: PF  } : false,
    PF ? { name: "Brave Beta", rel: "BraveSoftware\\Brave-Browser-Beta\\Application\\brave.exe", base: PF } : false,
    PF ? { name: "Brave Nightly", rel: "BraveSoftware\\Brave-Browser-Nightly\\Application\\brave.exe", base: PF } : false,
  ];

  const found: BrowserInfo[] = [];
  for (const c of candidates) {
    if (!c) continue;
    const fullPath = buildPath(c.base, c.rel);
    if (!isProxyExe(fullPath) && exists(fullPath)) {
      found.push({ name: c.name, path: fullPath });
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Layer 2 — Windows Registry via PowerShell
// ---------------------------------------------------------------------------

function registryScanWindows(): BrowserInfo[] {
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
    "        if ($cmd -match '^\"([^\"]+)\"') { $exe = $Matches[1] }",
    "        else { $exe = ($cmd -split '\\s+')[0] }",
    "        $browsers += \"$name|$exe\"",
    "      }",
    "    }",
    "  }",
    "}",
    "$browsers | Select-Object -Unique",
  ].join("\n");

  const encoded = Buffer.from(script, "utf16le").toString("base64");

  let out: string;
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

  const found: BrowserInfo[] = [];
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const pipeIdx = trimmed.indexOf("|");
    if (pipeIdx === -1) continue;

    const regName = trimmed.slice(0, pipeIdx).trim();
    const rawPath = trimmed.slice(pipeIdx + 1).trim();

    if (!rawPath) continue;
    if (isProxyExe(rawPath)) continue;

    const lowerRaw = rawPath.toLowerCase();
    if (
      lowerRaw.includes("iexplore.exe") ||
      /system32[/\\]microsoftedge\.exe/.test(lowerRaw)
    ) {
      continue;
    }

    let name = regName;
    if (/google\.chrome\.canary/i.test(regName)) name = "Chrome Canary";
    else if (/google\.chrome\.beta/i.test(regName)) name = "Chrome Beta";
    else if (/google\.chrome\.dev/i.test(regName)) name = "Chrome Dev";
    else if (/google\.chrome/i.test(regName)) name = "Chrome";
    else if (/ungoogled/i.test(regName)) name = "Ungoogled Chromium";
    else if (/chromium/i.test(regName)) name = "Chromium";
    else if (/brave.*nightly/i.test(regName)) name = "Brave Nightly";
    else if (/brave.*beta/i.test(regName)) name = "Brave Beta";
    else if (/brave/i.test(regName)) name = "Brave";
    else if (/vivaldi/i.test(regName)) name = "Vivaldi";
    else if (/opera.gx/i.test(regName)) name = "Opera GX";
    else if (/opera/i.test(regName)) name = "Opera";
    else if (/microsoft\.edge\.beta/i.test(regName) || /msedgebeta/i.test(regName)) name = "Edge Beta";
    else if (/microsoft\.edge\.dev/i.test(regName) || /msedgedev/i.test(regName)) name = "Edge Dev";
    else if (/microsoft\.edge/i.test(regName) || /msedge/i.test(regName)) name = "Edge";
    else if (/arc/i.test(regName)) name = "Arc";
    else if (/helium/i.test(regName)) name = "Helium";

    if (name === "Opera GX" && lowerRaw.endsWith("launcher.exe")) continue;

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
// ---------------------------------------------------------------------------

function whereExeFallback(): BrowserInfo[] {
  const candidates = [
    { exe: "chrome.exe",   name: "Chrome"  },
    { exe: "arc.exe",      name: "Arc"     },
    { exe: "msedge.exe",   name: "Edge"    },
    { exe: "msedgebeta.exe", name: "Edge Beta" },
    { exe: "msedgedev.exe",  name: "Edge Dev"  },
    { exe: "brave.exe",    name: "Brave"   },
    { exe: "chrome-beta.exe", name: "Chrome Beta" },
    { exe: "chrome-dev.exe", name: "Chrome Dev" },
    { exe: "brave-beta.exe", name: "Brave Beta" },
    { exe: "brave-nightly.exe", name: "Brave Nightly" },
    { exe: "vivaldi.exe",  name: "Vivaldi" },
    { exe: "opera.exe",    name: "Opera"   },
    { exe: "ungoogled-chromium.exe", name: "Ungoogled Chromium" },
  ];

  const found: BrowserInfo[] = [];
  for (const { exe, name } of candidates) {
    try {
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
// ---------------------------------------------------------------------------

function findWindows(): BrowserInfo[] {
  const folders = getWindowsFolders();
  const layer1 = filesystemScanWindows(folders);
  const layer2 = registryScanWindows();
  const layer3 = whereExeFallback();
  return dedup([...layer1, ...layer2, ...layer3]);
}

// ---------------------------------------------------------------------------
// macOS detection
// ---------------------------------------------------------------------------

interface MacAppEntry {
  name: string;
  app: string;
  exe: string;
}

interface MacBundleEntry {
  id: string;
  name: string;
  exe: string;
}

function findMacOS(): BrowserInfo[] {
  const home = os.homedir();

  const knownApps: MacAppEntry[] = [
    { name: "Helium",        app: "Helium",               exe: "Helium"              },
    { name: "Arc",           app: "Arc",                  exe: "Arc"                 },
    { name: "Chrome",        app: "Google Chrome",        exe: "Google Chrome"        },
    { name: "Chrome Canary", app: "Google Chrome Canary", exe: "Google Chrome Canary" },
    { name: "Chrome Beta",   app: "Google Chrome Beta",   exe: "Google Chrome Beta"   },
    { name: "Chrome Dev",    app: "Google Chrome Dev",    exe: "Google Chrome Dev"    },
    { name: "Chromium",      app: "Chromium",             exe: "Chromium"             },
    { name: "Ungoogled Chromium", app: "Ungoogled Chromium", exe: "Ungoogled Chromium" },
    { name: "Edge",          app: "Microsoft Edge",       exe: "Microsoft Edge"       },
    { name: "Edge Beta",     app: "Microsoft Edge Beta",  exe: "Microsoft Edge Beta"  },
    { name: "Edge Dev",      app: "Microsoft Edge Dev",   exe: "Microsoft Edge Dev"   },
    { name: "Brave",         app: "Brave Browser",        exe: "Brave Browser"        },
    { name: "Brave Beta",    app: "Brave Browser Beta",   exe: "Brave Browser Beta"   },
    { name: "Brave Nightly", app: "Brave Browser Nightly", exe: "Brave Browser Nightly" },
    { name: "Vivaldi",       app: "Vivaldi",              exe: "Vivaldi"              },
    { name: "Opera",         app: "Opera",                exe: "Opera"                },
    { name: "Opera GX",      app: "Opera GX",             exe: "Opera GX"             },
  ];

  const found: BrowserInfo[] = [];

  for (const { name, app, exe } of knownApps) {
    for (const base of ["/Applications", path.join(home, "Applications")]) {
      const p = path.join(base, `${app}.app`, "Contents", "MacOS", exe);
      if (exists(p)) {
        found.push({ name, path: p });
        break;
      }
    }
  }

  const foundNames = new Set(found.map((b) => b.name));

  const bundleIds: MacBundleEntry[] = [
    { id: "company.thebrowser.Browser", name: "Arc", exe: "Arc" },
    { id: "com.google.Chrome",         name: "Chrome",        exe: "Google Chrome"        },
    { id: "com.google.Chrome.canary",  name: "Chrome Canary", exe: "Google Chrome Canary" },
    { id: "com.google.Chrome.beta",    name: "Chrome Beta",   exe: "Google Chrome Beta"   },
    { id: "com.google.Chrome.dev",     name: "Chrome Dev",    exe: "Google Chrome Dev"    },
    { id: "org.chromium.Chromium",     name: "Chromium",      exe: "Chromium"             },
    { id: "org.chromium.ungoogled",    name: "Ungoogled Chromium", exe: "Ungoogled Chromium" },
    { id: "com.microsoft.edgemac",     name: "Edge",          exe: "Microsoft Edge"       },
    { id: "com.microsoft.edgemac.Beta", name: "Edge Beta",    exe: "Microsoft Edge Beta"  },
    { id: "com.microsoft.edgemac.Dev", name: "Edge Dev",      exe: "Microsoft Edge Dev"   },
    { id: "com.brave.Browser",         name: "Brave",         exe: "Brave Browser"        },
    { id: "com.brave.Browser.beta",    name: "Brave Beta",    exe: "Brave Browser Beta"   },
    { id: "com.brave.Browser.nightly", name: "Brave Nightly", exe: "Brave Browser Nightly" },
    { id: "com.vivaldi.Vivaldi",       name: "Vivaldi",       exe: "Vivaldi"              },
    { id: "com.operasoftware.Opera",   name: "Opera",         exe: "Opera"                },
    { id: "com.operasoftware.OperaGX", name: "Opera GX",      exe: "Opera GX"             },
  ];

  for (const { id, name, exe } of bundleIds) {
    if (foundNames.has(name)) continue;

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
// ---------------------------------------------------------------------------

function findLinux(): BrowserInfo[] {
  const found: BrowserInfo[] = [];

  const desktopDirs = [
    "/usr/share/applications",
    path.join(os.homedir(), ".local", "share", "applications"),
  ];

  const chromiumExePattern =
    /google-chrome|chromium|ungoogled-chromium|brave|vivaldi|opera|microsoft-edge|arc|helium/i;

  for (const dir of desktopDirs) {
    if (!exists(dir)) continue;
    let entries: string[];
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

        const tokens = execLine.slice(5).trim().split(/\s+/);
        let exe: string | null = null;
        for (const token of tokens) {
          if (token.startsWith("%") || token.includes("=")) continue;
          if (token === "env" || token === "sudo" || token === "nice") continue;
          if (token.startsWith("/")) {
            exe = token;
            break;
          }
          exe = token;
          break;
        }

        if (!exe) continue;
        if (!chromiumExePattern.test(exe)) continue;
        if (!exists(exe)) continue;

        let name = "Chromium";
        if (/google-chrome-beta/i.test(exe)) name = "Chrome Beta";
        else if (/google-chrome-unstable/i.test(exe)) name = "Chrome Dev";
        else if (/google-chrome/i.test(exe)) name = "Chrome";
        else if (/brave.*nightly/i.test(exe)) name = "Brave Nightly";
        else if (/brave.*beta/i.test(exe)) name = "Brave Beta";
        else if (/brave/i.test(exe)) name = "Brave";
        else if (/vivaldi/i.test(exe)) name = "Vivaldi";
        else if (/opera/i.test(exe)) name = "Opera";
        else if (/microsoft-edge-beta/i.test(exe)) name = "Edge Beta";
        else if (/microsoft-edge-dev/i.test(exe)) name = "Edge Dev";
        else if (/microsoft-edge/i.test(exe)) name = "Edge";
        else if (/ungoogled-chromium/i.test(exe)) name = "Ungoogled Chromium";
        else if (/arc/i.test(exe)) name = "Arc";
        else if (/helium/i.test(exe)) name = "Helium";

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
    { exe: "google-chrome-beta",   name: "Chrome Beta" },
    { exe: "google-chrome-unstable", name: "Chrome Dev" },
    { exe: "chromium-browser",     name: "Chromium" },
    { exe: "chromium",             name: "Chromium" },
    { exe: "ungoogled-chromium",   name: "Ungoogled Chromium" },
    { exe: "brave-browser",        name: "Brave"    },
    { exe: "brave-browser-beta",   name: "Brave Beta" },
    { exe: "brave-browser-nightly", name: "Brave Nightly" },
    { exe: "microsoft-edge",       name: "Edge"     },
    { exe: "microsoft-edge-beta",  name: "Edge Beta" },
    { exe: "microsoft-edge-dev",   name: "Edge Dev" },
    { exe: "vivaldi",              name: "Vivaldi"  },
    { exe: "opera",                name: "Opera"    },
    { exe: "arc",                  name: "Arc"      },
    { exe: "arc-browser",          name: "Arc"      },
    { exe: "helium",               name: "Helium"   },
    { exe: "helium-browser",       name: "Helium"   },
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
// ---------------------------------------------------------------------------

function isWSL(): boolean {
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
 */
export function detectBrowsers(): BrowserInfo[] {
  try {
    if (process.platform === "win32") return findWindows();
    if (isWSL()) return findWindows();
    if (process.platform === "darwin") return findMacOS();
    return findLinux();
  } catch {
    return [];
  }
}

/**
 * Find the best available browser, optionally matching a preference string.
 *
 * @param preference - Substring matched against browser names (case-insensitive).
 *   e.g. "helium", "chrome", "edge". If the preferred browser is not found,
 *   silently falls back to the highest-priority available browser.
 * @returns Absolute path to the browser binary, or null if none found.
 */
export function findBrowser(preference?: string): string | null {
  const browsers = detectBrowsers();
  if (!browsers.length) return null;

  if (preference) {
    const pref = preference.toLowerCase();
    const match = browsers.find((b) => b.name.toLowerCase().includes(pref));
    if (match) return match.path;
  }

  return browsers[0].path;
}
