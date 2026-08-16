# Vibe Manager

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/M8N224NK0A)

If this saves you time: [buy me a coffee](https://ko-fi.com/felipelg)

Local dashboard for project commands, logs, and processes. It only listens on `127.0.0.1`. Projects and prefs live in `data/` on your machine and stay out of git.

## Run

Install [Bun](https://bun.sh), then from this folder:

```bash
bun start
```

Open [http://127.0.0.1:7331](http://127.0.0.1:7331). Use `bun run dev` if you want the server to reload on file changes.

## Use

1. **Add project** → **Find folder** (or paste a path) → pick the commands to keep.
2. **boot** on a command starts it whenever Vibe Manager starts.
3. **Startup** (off by default) relaunches Vibe Manager when you log in.

Works on Windows, macOS, and Linux. Folder picking uses the system dialog. On Linux, that needs `zenity`, `kdialog`, or `yad`; otherwise paste the path.

MIT license. See [LICENSE](LICENSE).
