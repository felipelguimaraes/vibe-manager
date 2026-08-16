# Vibe Manager

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/M8N224NK0A)

If this saves you time: [buy me a coffee](https://ko-fi.com/felipelg)

Vibe Manager is a local dashboard for launching project commands, reading their logs, and monitoring the processes they start. It listens on `127.0.0.1`, so the dashboard stays on your machine, and stores projects and preferences in the local, git-ignored `data/` directory.

## Screenshots

![Vibe Manager dashboard](docs/dashboard.png)

![Vibe Manager terminal and logs](docs/terminal.png)

![Vibe Manager project command picker](docs/project-form.png)

## Features

- Automatically scans a project for `package.json` scripts and uses the package manager declared by the project (or inferred from its lockfile) to build commands such as `bun run dev` or `npm run build`.
- Also discovers top-level `.sh`, `.bash`, `.ps1`, `.cmd`, and `.bat` scripts, plus targets from `Makefile`, `makefile`, or `GNUmakefile`.
- Lets you choose which commands belong to a project, add custom commands, mark commands to start on Vibe Manager boot, favorite projects, and drag to reorder them.
- Starts and stops commands, keeps their output in a built-in terminal view, and remembers the last logs after a command exits.
- Detects common local development URLs from Tauri configuration, Vite configuration, and familiar Next.js, Vite, and Astro dev commands, then opens them with the globe button when available.
- Shows five-second CPU usage, RAM usage, and grouped processes. Select a process to end or restart it; protected system processes are blocked.
- Supports Windows, macOS, and Linux. The **Startup** switch registers Vibe Manager with the operating system so it can launch when you log in.

## Requirements

- [Bun](https://bun.sh) `>= 1.1.0`
- Linux users need `zenity`, `kdialog`, or `yad` for the native folder picker. If none is installed, paste a folder path into the form instead.

## Run

From this folder:

```bash
bun start
```

Open [http://127.0.0.1:7331](http://127.0.0.1:7331). For automatic server reloads while developing, use:

```bash
bun run dev
```

The port defaults to `7331`. Set `PORT` to use another one:

```powershell
# PowerShell
$env:PORT = 7332
bun start
```

```bash
# macOS/Linux
PORT=7332 bun start
```

## Quick access on Windows

Ask your coding agent to configure Vibe Manager to start with Windows, or enable the **Startup** switch in the app. For one-click access, open the dashboard in Chrome or Edge and choose **Install Vibe Manager** (or **Install page as app**) from the browser menu. It will then open like a desktop app instead of a regular browser tab.

## Use it

1. Click **Add project**.
2. Click **Find folder** or paste a path, then use **Rescan** if the project changes.
3. Click the detected command chips to include them. Add a label and command for anything custom.
4. Check **boot** beside a selected command if it should run whenever Vibe Manager launches.
5. Click a project command to start or stop it. Use the terminal icon to view output, or the globe icon to open a detected local development URL.
6. Select a process in the lower panel to end it. Right-click for **Kill** or **Restart**, and use the filter to find a process by name or PID.

Projects can be edited by double-clicking a project row or using its edit button. The project and command lists can be reordered by dragging.

## Footprint

The frontend is a static HTML/CSS/JS payload of about 38 KB, served directly by Bun. There is no Vite server or frontend dependency stack. In a current Windows run, the Bun server used about 54–56 MB of working RAM; usage varies by OS and runtime. Project processes launched through Vibe Manager are separate and can use much more memory.

## Project layout

- `server.ts` — Bun HTTP server, API routes, project persistence, command discovery, and runtime state.
- `platform.ts` — OS-specific process inspection, process control, folder picking, and autostart integration.
- `public/` — the browser UI, styles, manifest, and service worker.
- `data/` — machine-local projects and preferences; ignored by git.

## Development notes

There is no build step: Bun runs the TypeScript server directly and serves the static files in `public/`. The server binds to loopback only by design. Commands are run in their project folder with the current environment plus common Bun, Cargo, and local binary paths.

MIT license. See [LICENSE](LICENSE).
