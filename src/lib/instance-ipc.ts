import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface InstanceIPCRequest {
  type: string;
  [key: string]: unknown;
}

export interface InstanceIPCResponse {
  ok: boolean;
  error?: string;
}

export interface InstanceIPCServer {
  close: () => Promise<void>;
}

function getSafeName(mutexName: string): string {
  return mutexName.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function getEndpoint(mutexName: string): string {
  const safeName = getSafeName(mutexName);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\runapp-${safeName}`;
  }
  return path.join(os.tmpdir(), `runapp-${safeName}.sock`);
}

export async function startInstanceServer(
  mutexName: string,
  handler: (
    request: InstanceIPCRequest,
  ) => Promise<InstanceIPCResponse> | InstanceIPCResponse,
): Promise<InstanceIPCServer> {
  const endpoint = getEndpoint(mutexName);

  if (process.platform !== "win32") {
    try {
      if (fs.existsSync(endpoint)) {
        fs.unlinkSync(endpoint);
      }
    } catch {
      // Best-effort stale socket cleanup.
    }
  }

  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex < 0) return;

      const line = buffer.slice(0, newlineIndex).trim();
      buffer = "";

      if (!line) {
        socket.end(JSON.stringify({ ok: false, error: "Empty request" }) + "\n");
        return;
      }

      (async () => {
        try {
          const parsed = JSON.parse(line) as InstanceIPCRequest;
          const response = await handler(parsed);
          socket.end(JSON.stringify(response) + "\n");
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          socket.end(JSON.stringify({ ok: false, error: msg }) + "\n");
        }
      })().catch(() => {
        socket.end(
          JSON.stringify({ ok: false, error: "Unexpected IPC handler failure" }) +
            "\n",
        );
      });
    });

    socket.on("error", () => {
      // Ignore per-connection errors.
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  return {
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });

      if (process.platform !== "win32") {
        try {
          if (fs.existsSync(endpoint)) {
            fs.unlinkSync(endpoint);
          }
        } catch {
          // Ignore stale socket cleanup failure.
        }
      }
    },
  };
}

export async function sendInstanceRequest(
  mutexName: string,
  request: InstanceIPCRequest,
  timeoutMs = 5000,
): Promise<InstanceIPCResponse> {
  const endpoint = getEndpoint(mutexName);

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let settled = false;
    let buffer = "";

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.removeAllListeners();
      try {
        socket.end();
      } catch {
        // Ignore socket teardown errors.
      }
      fn();
    };

    const timeout = setTimeout(() => {
      settle(() => reject(new Error(`IPC request timed out after ${timeoutMs}ms`)));
    }, timeoutMs);

    socket.setEncoding("utf8");

    socket.once("connect", () => {
      socket.write(JSON.stringify(request) + "\n");
    });

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex < 0) return;

      const line = buffer.slice(0, newlineIndex).trim();
      settle(() => {
        if (!line) {
          reject(new Error("IPC response was empty"));
          return;
        }
        try {
          const parsed = JSON.parse(line) as InstanceIPCResponse;
          resolve(parsed);
        } catch {
          reject(new Error("IPC response was invalid JSON"));
        }
      });
    });

    socket.once("error", (error) => {
      settle(() => reject(error));
    });
  });
}
