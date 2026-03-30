import path from "node:path";
import type { PortCheck, RetryPolicy } from "../process-manager.js";
import type { CommandConfig, RetryOptions, RuntimeCommand } from "./types.js";

export type { CommandConfig, RetryOptions, RuntimeCommand } from "./types.js";

const DEFAULT_RETRY_OPTIONS: RetryPolicy = {
  maxCrashes: 10,
  windowMs: 60_000,
  restartDelayMs: 1_000,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeCommandString(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function normalizeEnvForIdentity(env?: Record<string, string>): string {
  if (!env) return "";
  const pairs = Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`);
  return pairs.join("\u001f");
}

function formatCommandExecution(command: CommandConfig): string {
  if (command.cmd !== undefined) {
    return [command.cmd, ...command.args].join(" ");
  }
  return normalizeCommandString(command.command);
}

function formatCommandLabel(command: CommandConfig, index: number): string {
  const pathPart = command.path ?? "(cwd)";
  return `command[${index}] ${pathPart} ${formatCommandExecution(command)}`;
}

function getCommandIdentity(command: CommandConfig): string {
  if (command.portCheck) {
    const url = new URL(command.portCheck.url);
    return `port:${url.toString()}`;
  }

  const cwd = path.resolve(command.path ?? process.cwd());
  const envKey = normalizeEnvForIdentity(command.env);
  if (command.cmd !== undefined) {
    return `cmd:${cwd}|${command.cmd}|${command.args.join("\u001f")}|env:${envKey}`;
  }

  return `command:${cwd}|${normalizeCommandString(command.command)}|env:${envKey}`;
}

function validateCommandConfig(value: unknown, location: string): CommandConfig {
  if (!isRecord(value)) {
    throw new Error(`${location}: expected an object.`);
  }

  const allowedKeys = new Set(["command", "cmd", "args", "path", "env", "portCheck"]);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `${location}: unexpected field '${key}'. Allowed fields: command, cmd, args, path, env, portCheck.`,
      );
    }
  }

  const hasCommand = Object.hasOwn(value, "command");
  const hasCmd = Object.hasOwn(value, "cmd");
  const hasArgs = Object.hasOwn(value, "args");

  if (hasCommand && (hasCmd || hasArgs)) {
    throw new Error(
      `${location}: provide either 'command' or 'cmd'+'args', not both.`,
    );
  }

  if (!hasCommand && !hasCmd && !hasArgs) {
    throw new Error(
      `${location}: missing command. Provide either 'command' or 'cmd'+'args'.`,
    );
  }

  if (hasArgs !== hasCmd) {
    throw new Error(`${location}: 'cmd' and 'args' must be provided together.`);
  }

  let commandPath: string | undefined;
  if (value.path !== undefined) {
    if (typeof value.path !== "string") {
      throw new Error(`${location}.path must be a string.`);
    }
    commandPath = value.path;
  }

  let env: Record<string, string> | undefined;
  if (value.env !== undefined) {
    if (!isRecord(value.env)) {
      throw new Error(`${location}.env must be an object of string values.`);
    }
    env = {};
    for (const [key, envValue] of Object.entries(value.env)) {
      if (typeof envValue !== "string") {
        throw new Error(`${location}.env.${key} must be a string.`);
      }
      env[key] = envValue;
    }
  }

  let portCheck: PortCheck | undefined;
  if (value.portCheck !== undefined) {
    if (!isRecord(value.portCheck)) {
      throw new Error(`${location}.portCheck must be an object.`);
    }
    const allowedPortCheckKeys = new Set(["url", "timeout"]);
    for (const key of Object.keys(value.portCheck)) {
      if (!allowedPortCheckKeys.has(key)) {
        throw new Error(
          `${location}.portCheck: unexpected field '${key}'. Allowed fields: url, timeout.`,
        );
      }
    }

    const urlRaw = value.portCheck.url;
    if (typeof urlRaw !== "string") {
      throw new Error(`${location}.portCheck.url must be a string.`);
    }
    try {
      new URL(urlRaw);
    } catch {
      throw new Error(`${location}.portCheck.url must be a valid URL.`);
    }

    const timeoutRaw = value.portCheck.timeout;
    if (
      timeoutRaw !== undefined &&
      (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0)
    ) {
      throw new Error(`${location}.portCheck.timeout must be a positive number.`);
    }

    portCheck = {
      url: urlRaw,
      timeout: timeoutRaw as number | undefined,
    };
  }

  if (hasCommand) {
    if (typeof value.command !== "string") {
      throw new Error(`${location}.command must be a string.`);
    }
    if (normalizeCommandString(value.command) === "") {
      throw new Error(`${location}.command must not be empty.`);
    }
    return {
      command: value.command,
      path: commandPath,
      env,
      portCheck,
    };
  }

  if (typeof value.cmd !== "string") {
    throw new Error(`${location}.cmd must be a string.`);
  }
  if (value.cmd.trim() === "") {
    throw new Error(`${location}.cmd must not be empty.`);
  }
  if (!Array.isArray(value.args)) {
    throw new Error(`${location}.args must be an array of strings.`);
  }
  if (!value.args.every((arg) => typeof arg === "string")) {
    throw new Error(`${location}.args must contain only strings.`);
  }

  return {
    cmd: value.cmd,
    args: value.args,
    path: commandPath,
    env,
    portCheck,
  };
}

function toRuntimeCommand(command: CommandConfig, index: number): RuntimeCommand {
  const identityKey = getCommandIdentity(command);
  return {
    config: command,
    identityKey,
    displayLabel: formatCommandLabel(command, index),
    logKey: `command[${index}] ${identityKey}`,
  };
}

export function normalizeCommandList(
  commandsValue: unknown,
  location: string,
): RuntimeCommand[] {
  if (!Array.isArray(commandsValue)) {
    throw new Error(`${location} must be an array.`);
  }

  return commandsValue.map((raw, index) => {
    const command = validateCommandConfig(raw, `${location}[${index}]`);
    return toRuntimeCommand(command, index);
  });
}

export function parseIPCCommand(value: unknown, index: number): RuntimeCommand {
  const command = validateCommandConfig(
    value,
    `ensure-commands payload commands[${index}]`,
  );
  return toRuntimeCommand(command, index);
}

export function validateRetryOptions(retryValue: unknown): RetryPolicy {
  if (retryValue === undefined) {
    return { ...DEFAULT_RETRY_OPTIONS };
  }

  if (!isRecord(retryValue)) {
    throw new Error("retry must be an object.");
  }

  const allowedKeys = new Set(["maxCrashes", "windowMs", "restartDelayMs"]);
  for (const key of Object.keys(retryValue)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `retry: unexpected field '${key}'. Allowed fields: maxCrashes, windowMs, restartDelayMs.`,
      );
    }
  }

  const resolved: RetryPolicy = { ...DEFAULT_RETRY_OPTIONS };

  const maxCrashesRaw = retryValue.maxCrashes;
  if (maxCrashesRaw !== undefined) {
    if (
      typeof maxCrashesRaw !== "number" ||
      !Number.isFinite(maxCrashesRaw) ||
      maxCrashesRaw <= 0
    ) {
      throw new Error("retry.maxCrashes must be a positive number.");
    }
    resolved.maxCrashes = maxCrashesRaw;
  }

  const windowMsRaw = retryValue.windowMs;
  if (windowMsRaw !== undefined) {
    if (
      typeof windowMsRaw !== "number" ||
      !Number.isFinite(windowMsRaw) ||
      windowMsRaw <= 0
    ) {
      throw new Error("retry.windowMs must be a positive number.");
    }
    resolved.windowMs = windowMsRaw;
  }

  const restartDelayMsRaw = retryValue.restartDelayMs;
  if (restartDelayMsRaw !== undefined) {
    if (
      typeof restartDelayMsRaw !== "number" ||
      !Number.isFinite(restartDelayMsRaw) ||
      restartDelayMsRaw <= 0
    ) {
      throw new Error("retry.restartDelayMs must be a positive number.");
    }
    resolved.restartDelayMs = restartDelayMsRaw;
  }

  return resolved;
}

export function classifyEnsureActionableError(errorMessage: string): string | null {
  const msg = errorMessage.toLowerCase();

  if (
    msg.includes("invalid command in ensure-commands payload") ||
    msg.includes("invalid payload") ||
    msg.includes("invalid url")
  ) {
    return (
      "Shared launcher command config is invalid. " +
      "Check command/cmd/args/env/portCheck in your launch script."
    );
  }

  if (msg.includes("did not become ready") || msg.includes("failed to start")) {
    return (
      "A shared service did not become ready in time. " +
      "Verify your service actually starts and matches portCheck.url."
    );
  }

  if (
    msg.includes("failed to spawn") ||
    msg.includes("enoent") ||
    msg.includes("spawn ")
  ) {
    return (
      "A shared service command could not be started. " +
      "Check command executable and working directory path."
    );
  }

  return null;
}

export function validateCreateAppName(name: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new Error(
      `Invalid app name "${name}": only letters, numbers, "_" and "-" are allowed when using --create-app.`,
    );
  }
}
