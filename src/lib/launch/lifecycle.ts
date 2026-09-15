import path from "node:path";
import { resolveBrowserExecutable } from "./browser.js";
import { reportAndExit } from "./errors.js";
import { validateCreateAppName } from "./validation.js";

interface ShortcutLifecycleInput {
  name: string;
  mutexName?: string;
  icon?: string;
  executable?: string;
  preferBrowser?: string;
  argv: string[];
}

export async function handleShortcutLifecycle({
  name,
  mutexName,
  icon,
  executable,
  preferBrowser,
  argv,
}: ShortcutLifecycleInput): Promise<boolean> {
  const allowedFlags = new Set([
    "--create-app",
    "--register-app",
    "--unregister-app",
  ]);
  const unknownFlags = argv
    .slice(2)
    .filter((arg) => arg.startsWith("--") && !allowedFlags.has(arg));

  if (unknownFlags.length > 0) {
    reportAndExit(
      new Error(
        `Unknown flag(s): ${unknownFlags.join(", ")}. Allowed flags: --create-app, --register-app, --unregister-app.`,
      ),
    );
    return true;
  }

  if (argv.includes("--create-app")) {
    try {
      validateCreateAppName(name);
      resolveBrowserExecutable({ executable, preferBrowser, logSelection: false });
      const { createShortcut } = await import("../shortcut.js");
      const scriptPath = path.resolve(argv[1]);
      const created = await createShortcut({
        name,
        mutexName,
        scriptPath,
        icon,
      });
      console.log(`Shortcut created: ${created.visiblePath}`);
      if (created.desktopCopied && created.desktopPath) {
        console.log(`Desktop shortcut created: ${created.desktopPath}`);
      }
    } catch (error) {
      reportAndExit(error);
    }
    return true;
  }

  if (argv.includes("--register-app")) {
    try {
      validateCreateAppName(name);
      resolveBrowserExecutable({ executable, preferBrowser, logSelection: false });
      const { createShortcut, registerShortcut } =
        await import("../shortcut.js");
      const scriptPath = path.resolve(argv[1]);
      const created = await createShortcut({
        name,
        mutexName,
        scriptPath,
        icon,
        visibleCopyMode: "if-exists",
      });
      if (created.visibleCopied) {
        console.log(`Shortcut refreshed: ${created.visiblePath}`);
      }
      if (created.desktopCopied && created.desktopPath) {
        console.log(`Desktop shortcut refreshed: ${created.desktopPath}`);
      }

      const registeredPath = await registerShortcut({
        name,
        shortcutPath: created.internalPath,
      });
      console.log(`App registered (per-user): ${registeredPath}`);
    } catch (error) {
      reportAndExit(error);
    }
    return true;
  }

  if (argv.includes("--unregister-app")) {
    try {
      validateCreateAppName(name);
      const { unregisterShortcut } = await import("../shortcut.js");
      const result = await unregisterShortcut({ name });
      if (result.removed) {
        console.log(`App unregistered (per-user): ${result.path}`);
      } else {
        console.log(`No registered app entry found: ${result.path}`);
      }
    } catch (error) {
      reportAndExit(error);
    }
    return true;
  }

  return false;
}
