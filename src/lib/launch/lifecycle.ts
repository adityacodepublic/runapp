import path from "node:path";
import { reportAndExit } from "./errors.js";
import { validateCreateAppName } from "./validation.js";

interface ShortcutLifecycleInput {
  name: string;
  icon?: string;
  argv: string[];
}

export async function handleShortcutLifecycle({
  name,
  icon,
  argv,
}: ShortcutLifecycleInput): Promise<boolean> {
  if (argv.includes("--create-app")) {
    try {
      validateCreateAppName(name);
      const { createShortcut } = await import("../shortcut.js");
      const scriptPath = path.resolve(argv[1]);
      const shortcutPath = await createShortcut({ name, scriptPath, icon });
      console.log(`Shortcut created: ${shortcutPath}`);
    } catch (error) {
      reportAndExit(error);
    }
    return true;
  }

  if (argv.includes("--register-app")) {
    try {
      validateCreateAppName(name);
      const { createShortcut, registerShortcut } = await import("../shortcut.js");
      const scriptPath = path.resolve(argv[1]);
      const shortcutPath = await createShortcut({ name, scriptPath, icon });
      console.log(`Shortcut recreated: ${shortcutPath}`);

      const registeredPath = await registerShortcut({
        name,
        shortcutPath,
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
