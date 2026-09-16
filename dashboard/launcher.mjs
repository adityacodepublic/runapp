import path from "node:path";
import { fileURLToPath } from "node:url";
let launchApp;
try {
  ({ launchApp } = await import("../dist/index.js"));
} catch {
  try {
    ({ launchApp } = await import("@gitcodepublic/runapp"));
  } catch {
    ({ launchApp } = await import("runapp"));
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 4188;
const dashboardUrl = `http://127.0.0.1:${PORT}`;
const iconPath = path.join(__dirname, "icon.svg");

await launchApp({
  name: "RunappDashboard",
  mode: "window",
  icon: iconPath,
  browser: {
    windows: [
      {
        mode: "app",
        url: dashboardUrl,
      },
    ],
  },
  commands: [
    {
      cmd: process.execPath,
      args: ["server.mjs"],
      path: __dirname,
      portCheck: {
        url: `${dashboardUrl}/api/health`,
        timeout: 20000,
      },
    },
  ],
  onReady: () => {
    console.log(`\x1b[32m✔ Runapp Dashboard running and window opened at ${dashboardUrl}\x1b[0m`);
  },
  onClose: () => {
    console.log("Runapp Dashboard window closed. Shutdown complete.");
  },
  onError: (err) => {
    console.error("Dashboard launcher error:", err);
  },
});
