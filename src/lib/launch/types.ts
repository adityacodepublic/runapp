import type { PortCheck } from "../process-manager.js";

export type LaunchMode = "window" | "service" | "detached";

export interface RetryOptions {
  /** Max crashes allowed inside `windowMs` before retries stop (default: `10`). */
  maxCrashes?: number;
  /** Window used for crash budget reset in ms (default: `60000`). */
  windowMs?: number;
  /** Delay before restart attempt after crash in ms (default: `1000`). */
  restartDelayMs?: number;
}

export interface BrowserWindowConfig {
  /** Launch mode: app window or regular browser window. */
  mode?: "app" | "browser";
  /** Single URL target (shorthand for `urls: [url]`). */
  url?: string;
  /** URL targets. For browser mode, entries open as tabs in one window. */
  urls?: string[];
  /** Absolute path to a Chromium-based browser binary. */
  executable?: string;
  /** Preferred browser name substring, e.g. "chrome" or "edge". */
  preferBrowser?: string;
  /** Extra CLI arguments forwarded to the browser process. */
  args?: string[];
  /** Custom browser profile directory for this window/session. */
  profileDir?: string;
}

export type BrowserWindowInput = string | BrowserWindowConfig;

export interface BrowserConfig {
  /** Absolute path to a Chromium-based browser binary. */
  executable?: string;
  /** Preferred browser name substring, e.g. "chrome" or "edge". */
  preferBrowser?: string;
  /** Extra CLI arguments forwarded to browser windows by default. */
  args?: string[];
  /** Default browser profile directory shared by windows unless overridden. */
  profileDir?: string;
  /** Windows to open for this launcher invocation. */
  windows?: BrowserWindowInput[];
}

/**
 * A background service to start before the browser is opened.
 *
 * Use **either** the shorthand `command` string **or** the structured
 * `cmd` + `args` form — mixing both is a type error.
 */
export type CommandConfig =
  | {
      /**
       * Single-string command that will be split on whitespace.
       * Example: `"node dist/index.js"`.
       */
      command: string;
      cmd?: never;
      args?: never;
      /** Working directory for this process (relative or absolute). */
      path?: string;
      /** Extra environment variables merged with the current process env. */
      env?: Record<string, string>;
      portCheck?: PortCheck;
    }
  | {
      /** Executable to run (takes precedence over `command`). */
      cmd: string;
      /** Argument list for `cmd`. */
      args: string[];
      command?: never;
      /** Working directory for this process (relative or absolute). */
      path?: string;
      /** Extra environment variables merged with the current process env. */
      env?: Record<string, string>;
      portCheck?: PortCheck;
    };

export interface RuntimeCommand {
  config: CommandConfig;
  identityKey: string;
  displayLabel: string;
  logKey: string;
}

export interface RuntimeWindow {
  requested: BrowserWindowConfig;
  mode: "app" | "browser";
  targets: string[];
  executable?: string;
  preferBrowser?: string;
  args: string[];
  profileDir?: string;
  identityKey: string;
  displayLabel: string;
}
