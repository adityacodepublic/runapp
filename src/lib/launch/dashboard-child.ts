import type { ChildProcess } from "node:child_process";

/** Wait for dashboard shutdown without turning a console interrupt into a failure. */
export function waitForDashboardChild(
  child: ChildProcess,
  parent: Pick<NodeJS.Process, "on" | "removeListener" | "platform"> = process,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let cancellation: NodeJS.Signals | undefined;
    const interrupt = (signal: NodeJS.Signals) => {
      if (cancellation) return;
      cancellation = signal;
      // Windows console Ctrl+C already reaches the child. kill(SIGINT) there
      // forcibly terminates it instead of allowing its cleanup handlers to run.
      if (parent.platform !== "win32") {
        try {
          child.kill(signal);
        } catch (error) {
          onError(error instanceof Error ? error : new Error(String(error)));
        }
      }
    };
    const onInterrupt = () => interrupt("SIGINT");
    const onTerminate = () => interrupt("SIGTERM");
    const dispose = () => {
      parent.removeListener("SIGINT", onInterrupt);
      parent.removeListener("SIGTERM", onTerminate);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
    };
    const onError = (error: Error) => {
      dispose();
      reject(error);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      dispose();
      const cancelled = cancellation && (
        signal === cancellation ||
        code === (cancellation === "SIGINT" ? 130 : 143) ||
        (parent.platform === "win32" && cancellation === "SIGINT" &&
          (code === -1073741510 || code === 3221225786))
      );
      if (code === 0 || cancelled) resolve();
      else reject(new Error(signal
        ? `Dashboard exited with signal ${signal}`
        : `Dashboard exited with code ${code}`));
    };
    parent.on("SIGINT", onInterrupt);
    parent.on("SIGTERM", onTerminate);
    child.once("error", onError);
    child.once("close", onClose);
  });
}
