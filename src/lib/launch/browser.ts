import { detectBrowsers } from "../browser-detector.js";

export interface ResolveBrowserInput {
  executable?: string;
  preferBrowser?: string;
}

function isWindowsBinaryOnWSL(exe: string): boolean {
  if (process.platform !== "linux") return false;
  if (!exe) return false;
  return exe.startsWith("/mnt/") || exe.toLowerCase().endsWith(".exe");
}

function isZenName(value: string): boolean {
  return /(^|\W)zen(\W|$)/i.test(value);
}

function isZenExecutablePath(exePath: string): boolean {
  const normalized = exePath.replace(/\\/g, "/").toLowerCase();
  return (
    normalized.includes("/zen browser/") ||
    /(^|\/)zen(-browser)?(\.exe)?$/.test(normalized)
  );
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
}: ResolveBrowserInput): string {
  if (preferBrowser && isZenName(preferBrowser)) {
    throw new Error(
      "Zen Browser is not supported by runapp. " +
        "Zen is Firefox-based, while runapp lifecycle monitoring requires Chromium CDP.",
    );
  }

  let resolvedExecutable = executable;
  if (!resolvedExecutable) {
    const detectedBrowsers = detectBrowsers();
    const zenDetected = detectedBrowsers.find((b) => isZenName(b.name));
    if (zenDetected) {
      throw new Error(
        "Zen Browser was detected but is not supported by runapp. " +
          "Zen is Firefox-based, while runapp lifecycle monitoring requires Chromium CDP.",
      );
    }

    if (!detectedBrowsers.length) {
      throw new Error(
        "No Chromium-based browser found. " +
          "Install a supported browser (Chrome, Edge, Brave, Chromium, Arc, Helium, etc.) or set the `executable` option manually. " +
          "You can also set `preferBrowser` to match the name of an installed browser.",
      );
    }

    if (preferBrowser) {
      const pref = preferBrowser.toLowerCase();
      const preferred = detectedBrowsers.find((b) =>
        b.name.toLowerCase().includes(pref)
      );
      if (preferred) {
        resolvedExecutable = preferred.path;
      }
    }

    if (!resolvedExecutable) {
      resolvedExecutable = detectedBrowsers[0].path;
    }

    console.log(`Using browser: ${resolvedExecutable}`);
  }

  if (isZenExecutablePath(resolvedExecutable)) {
    throw new Error(
      "Zen Browser executable is not supported by runapp. " +
        "Use a Chromium-based browser (Chrome, Edge, Brave, Chromium, Arc, Helium, etc.).",
    );
  }

  return resolvedExecutable;
}
