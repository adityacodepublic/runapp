import path from "node:path";
import { reportAndExit } from "./errors.js";
import { validateCreateAppName } from "./validation.js";

interface ShortcutLifecycleInput {
  name: string;
  mutexName?: string;
  icon?: string;
  argv: string[];
}

export async function handleShortcutLifecycle({
  name,
  mutexName,
  icon,
  argv,
}: ShortcutLifecycleInput): Promise<boolean> {
  if (argv.includes("--create-app")) {
    try {
      validateCreateAppName(name);
      const { createShortcut } = await import("../shortcut.js");
      const scriptPath = path.resolve(argv[1]);
      const created = await createShortcut({
        name,
        mutexName,
        scriptPath,
        icon,
      });
      console.log(`Shortcut created: ${created.visiblePath}`);
    } catch (error) {
      reportAndExit(error);
    }
    return true;
  }

  if (argv.includes("--register-app")) {
    try {
      validateCreateAppName(name);
      const { createShortcut, registerShortcut } =
        await import("../shortcut.js");
      const scriptPath = path.resolve(argv[1]);
      const created = await createShortcut({
        name,
        mutexName,
        scriptPath,
        icon,
      });
      console.log(`Shortcut recreated: ${created.visiblePath}`);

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
