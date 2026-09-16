# runapp Dashboard & Process Manager

Lightweight GUI window and management dashboard for `runapp`.

## Features

- **Live Application Tracking**: Monitors all running `runapp` instances across your system.
- **Process & Command Inspector**: Displays all background services, PIDs, active ports, working directories, and status.
- **Direct App Teardown**: One-click graceful stop for any running instance using native IPC.
- **Quick Directory Navigation**: Open working directories in OS file explorer or VS Code / Cursor.
- **Visual App Configuration Builder**: Interactive form to configure new multi-window and service stacks.
- **Executable Launcher Recipe & Code Export**: Copy pre-formatted Node.js launcher scripts with one click.
- **Desktop & OS Search Integration**: Create native OS desktop shortcuts and register/unregister apps in system search catalogs (Windows Start Menu, macOS Spotlight, Linux App Menus).
- **Self-Hosted**: Boots as a native Chromium app window powered by `runapp` itself!

## Running the Dashboard

### Using the runapp CLI
```bash
runapp dashboard
```
Register the Dashboard directly into your OS application catalog (Start Menu, Spotlight, App Menu):
```bash
runapp dashboard --register-app
```
Create a shortcut on your Desktop screen:
```bash
runapp dashboard --create-app
```
Remove the Dashboard from your OS application catalog:
```bash
runapp dashboard --unregister-app
```

### Direct Script Execution
```bash
node dashboard/launcher.mjs
# With Bun:
bun dashboard/launcher.mjs
```

### Headless Web Server Only
```bash
runapp dashboard --headless
# or: node dashboard/server.mjs
# or: bun dashboard/server.mjs
```
The dashboard web UI will be accessible at [http://127.0.0.1:4188](http://127.0.0.1:4188).
