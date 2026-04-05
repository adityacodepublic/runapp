import { detectBrowsers } from "../browser-detector.js";

export interface ResolveBrowserInput {
  executable?: string;
  preferBrowser?: string;
  logSelection?: boolean;
}

const INSTALLABLE_BROWSER_LIST =
  "Arc, Brave, Chrome, Chromium, Edge, Helium, Opera, Opera GX, Ungoogled Chromium, Vivaldi";

const SUPPORTED_BROWSER_KEYS = [
  "helium",
  "chrome canary",
  "chrome beta",
  "chrome dev",
  "chrome",
  "edge beta",
  "edge dev",
  "edge",
  "brave nightly",
  "brave beta",
  "brave",
  "vivaldi",
  "opera gx",
  "opera",
  "ungoogled chromium",
  "chromium",
  "arc",
];

const SUPPORTED_BROWSERS_DISPLAY =
  "Helium, Chrome (Stable/Canary/Beta/Dev), Edge (Stable/Beta/Dev), Brave (Stable/Beta/Nightly), Vivaldi, Opera, Opera GX, Chromium, Ungoogled Chromium, Arc";

function supportedBrowsersMutedHint(): string {
  return `\n\x1b[90mSupported browsers: ${SUPPORTED_BROWSERS_DISPLAY}\x1b[0m`;
}

function installSuggestionMutedHint(): string {
  return (
    "\n\x1b[90mInstall a Chromium-based browser, for example: " +
    `${INSTALLABLE_BROWSER_LIST}\n` +
    "Or set the `executable` option manually.\x1b[0m"
  );
}

function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function isSupportedBrowserName(value: string): boolean {
  const normalized = normalizeName(value);
  return SUPPORTED_BROWSER_KEYS.some((key) => normalized.includes(key));
}

function browserNameFromExecutablePath(executablePath: string): string {
  const normalized = executablePath.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? executablePath;
  return base.replace(/\.(exe|app|bin)$/i, "") || executablePath;
}

function isSupportedExecutablePath(executablePath: string): boolean {
  const normalized = executablePath.replace(/\\/g, "/").toLowerCase();
  return SUPPORTED_BROWSER_KEYS.some((key) => normalized.includes(key));
}

function unsupportedBrowserError(browserName: string): Error {
  const display = browserName.trim() || "Provided";
  return new Error(
    `"${display}" browser is not supported.` + supportedBrowsersMutedHint(),
  );
}

function isWindowsBinaryOnWSL(exe: string): boolean {
  if (process.platform !== "linux") return false;
  if (!exe) return false;
  return exe.startsWith("/mnt/") || exe.toLowerCase().endsWith(".exe");
}

export function buildBrowserArgs(
  userArgs: string[],
  profileDir: string,
  exe: string,
): string[] {
  const args = [...userArgs];
  const hasDebugPort = args.some((a) =>
    a.startsWith("--remote-debugging-port"),
  );
  const hasUserDataDir = args.some((a) => a.startsWith("--user-data-dir"));
  const hasEnableLogging = args.some((a) => a.startsWith("--enable-logging"));
  const hasNoSandbox = args.some((a) => a === "--no-sandbox");

  if (!hasDebugPort) {
    args.push("--remote-debugging-port=0");
  }
  if (!hasUserDataDir) {
    args.push(`--user-data-dir=${profileDir}`);
  }
  if (!hasEnableLogging) {
    args.push("--enable-logging=stderr");
  }

  if (!args.includes("--no-first-run")) {
    args.push("--no-first-run");
  }
  if (!args.includes("--no-default-browser-check")) {
    args.push("--no-default-browser-check");
  }

  if (!hasNoSandbox && isWindowsBinaryOnWSL(exe)) {
    args.push("--no-sandbox");
    args.push("--disable-dev-shm-usage");
  }

  return args;
}

export function resolveBrowserExecutable({
  executable,
  preferBrowser,
  logSelection = true,
}: ResolveBrowserInput): string {
  if (preferBrowser && !isSupportedBrowserName(preferBrowser)) {
    throw unsupportedBrowserError(preferBrowser);
  }

  let resolvedExecutable = executable;
  if (resolvedExecutable) {
    if (!isSupportedExecutablePath(resolvedExecutable)) {
      throw unsupportedBrowserError(
        browserNameFromExecutablePath(resolvedExecutable),
      );
    }
    return resolvedExecutable;
  }

  const detectedBrowsers = detectBrowsers();
  const supportedBrowsers = detectedBrowsers.filter((browser) =>
    isSupportedBrowserName(browser.name),
  );

  if (!supportedBrowsers.length) {
    if (detectedBrowsers.length > 0) {
      throw unsupportedBrowserError(detectedBrowsers[0].name);
    }
    throw new Error(
      "No supported browser was found." + installSuggestionMutedHint(),
    );
  }

  if (preferBrowser) {
    const pref = preferBrowser.toLowerCase();
    const preferred = supportedBrowsers.find((b) =>
      b.name.toLowerCase().includes(pref),
    );
    if (!preferred) {
      throw new Error(
        `"${preferBrowser}" browser was requested but is not installed on this system. ${installSuggestionMutedHint()}`,
      );
    }
    resolvedExecutable = preferred.path;
  }

  if (!resolvedExecutable) {
    resolvedExecutable = supportedBrowsers[0].path;
  }

  if (logSelection) {
    console.log(`Using browser: ${resolvedExecutable}`);
  }

  return resolvedExecutable;
}
