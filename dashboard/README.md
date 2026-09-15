# runapp Dashboard & Process Manager

Lightweight GUI window and management dashboard for `runapp`.

## Features

- **Live Application Tracking**: Monitors all running `runapp` instances across your system.
- **Process & Command Inspector**: Displays all background services, PIDs, active ports, working directories, and status.
- **Direct App Teardown**: One-click graceful stop for any running instance using native IPC.
- **Quick Directory Navigation**: Open working directories in OS file explorer or VS Code / Cursor.
- **Visual App Configuration Builder**: Interactive form to configure new multi-window and service stacks.
- **Executable Launcher Recipe & Code Export**: Copy pre-formatted Node.js launcher scripts with one click.
- **Desktop & Start Menu Integration**: Create native OS desktop shortcuts and register apps into the Windows Start Menu.
- **Self-Hosted**: Boots as a native Chromium app window powered by `runapp` itself!

## Running the Dashboard

### Using the runapp CLI
```bash
runapp dashboard
```
To install and register the Dashboard directly into your Windows Start Menu and Desktop:
```bash
runapp dashboard --register-app
```

### Direct Script Execution
```bash
node dashboard/launcher.mjs
```
Or via npm script:
```bash
pnpm dashboard
```

### Headless Web Server Only
```bash
runapp dashboard --headless
# or: node dashboard/server.mjs
```
The dashboard web UI will be accessible at [http://127.0.0.1:4188](http://127.0.0.1:4188).
