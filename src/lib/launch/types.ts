import type { PortCheck } from "../process-manager.js";

export interface RetryOptions {
  /** Max crashes allowed inside `windowMs` before retries stop (default: `10`). */
  maxCrashes?: number;
  /** Window used for crash budget reset in ms (default: `60000`). */
  windowMs?: number;
  /** Delay before restart attempt after crash in ms (default: `1000`). */
  restartDelayMs?: number;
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
