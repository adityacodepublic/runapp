import notifier from "toasted-notifier";

/**
 * Show a best-effort native OS notification. Fire-and-forget — errors are
 * silently swallowed so a notification failure never affects the main process.
 *
 * Uses toasted-notifier which bundles its own native binaries per platform:
 *   Windows 8-11  — ntfytoast.exe (bundled, no install required)
 *   Windows 7     — notifu.exe balloon (bundled)
 *   macOS         — terminal-notifier (bundled)
 *   Linux         — notify-send (system, requires libnotify)
 */
export function showNotification(title: string, message: string): void {
  try {
    notifier.notify(
      {
        title,
        message,
        sound: true,
        wait: false,
      },
      () => {
        // Callback intentionally empty — errors are silently ignored
      },
    );
  } catch {
    // Silently ignore — notification is best-effort
  }
}
