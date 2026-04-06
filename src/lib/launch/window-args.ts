import type { RuntimeWindow } from "./types.js";

export function buildWindowLaunchArgs(window: RuntimeWindow): string[] {
  const args = [...window.args];
  const hasAppArg = args.some((arg) => arg.startsWith("--app="));
  const hasUrlArg = args.some((arg) => /^https?:\/\//i.test(arg));
  const hasNewWindow = args.some((arg) => arg === "--new-window");

  if (window.mode === "app") {
    if (!hasAppArg && !hasUrlArg) {
      args.push(`--app=${window.targets[0]}`);
    }
    return args;
  }

  if (!hasNewWindow) {
    args.push("--new-window");
  }
  if (!hasUrlArg && !hasAppArg) {
    args.push(...window.targets);
  }

  return args;
}
