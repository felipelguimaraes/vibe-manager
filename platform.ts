import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export const IS_WIN = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";

export type Proc = {
  pid: number;
  ppid: number;
  name: string;
  ws: number;
};

export type PickFolderResult =
  | { path: string }
  | { cancelled: true }
  | { unsupported: true };

function jsonList<T>(text: string): T[] {
  if (!text) return [];
  const raw = JSON.parse(text);
  return (Array.isArray(raw) ? raw : [raw]) as T[];
}

function psQuote(s: string) {
  return "'" + s.replace(/'/g, "''") + "'";
}

function shQuote(s: string) {
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

function xmlEscape(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function desktopArg(s: string) {
  return /[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

export async function capture(argv: string[]): Promise<{ text: string; code: number }> {
  try {
    const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
    const text = (await new Response(child.stdout).text()).replace(/^\uFEFF/, "").trim();
    const code = (await child.exited) ?? 1;
    return { text, code };
  } catch {
    return { text: "", code: 1 };
  }
}

async function powershell(args: string[]) {
  const { text } = await capture(["powershell.exe", ...args]);
  return text;
}

async function hasCmd(cmd: string) {
  const { code } = IS_WIN ? await capture(["where.exe", cmd]) : await capture(["sh", "-c", `command -v ${cmd}`]);
  return code === 0;
}

export function actionEnv() {
  const env = { ...process.env } as Record<string, string | undefined>;
  const home = env.USERPROFILE || env.HOME || homedir();
  const isSandbox = (v?: string) => Boolean(v && /cursor-sandbox|\\Temp\\|\/tmp\//i.test(v));
  const sep = IS_WIN ? ";" : ":";

  if (isSandbox(env.CARGO_TARGET_DIR)) delete env.CARGO_TARGET_DIR;
  if (isSandbox(env.CARGO_HOME)) delete env.CARGO_HOME;
  if (isSandbox(env.RUSTUP_HOME)) delete env.RUSTUP_HOME;
  if (env.CARGO_INCREMENTAL === "0") delete env.CARGO_INCREMENTAL;
  if (!env.CARGO_HOME && home) env.CARGO_HOME = join(home, ".cargo");
  if (!env.RUSTUP_HOME && home) env.RUSTUP_HOME = join(home, ".rustup");

  const extra = [
    home && join(home, ".cargo", "bin"),
    home && join(home, ".bun", "bin"),
    home && join(home, ".local", "bin"),
    !IS_WIN && "/opt/homebrew/bin",
    !IS_WIN && "/usr/local/bin",
  ].filter(Boolean) as string[];
  const path = [...extra, env.PATH || env.Path || ""].join(sep);
  env.PATH = path;
  if (IS_WIN) env.Path = path;
  return env;
}

export function spawnAction(command: string, cwd: string, env: Record<string, string | undefined>) {
  if (IS_WIN) {
    const script = `Set-Location -LiteralPath ${psQuote(cwd)}; ${command}`;
    return Bun.spawn(
      [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-Command",
        script,
      ],
      { cwd, stdout: "pipe", stderr: "pipe", env },
    );
  }
  const shell = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  const args = shell.endsWith("bash") ? ["-lc", command] : ["-c", command];
  return Bun.spawn([shell, ...args], { cwd, stdout: "pipe", stderr: "pipe", env });
}

export function scriptCommand(file: string, ext: string) {
  if ([".ps1", ".cmd", ".bat"].includes(ext)) {
    if (!IS_WIN && ext !== ".ps1") return null;
    return IS_WIN ? `.\\${file}` : `pwsh -File "./${file}"`;
  }
  if ([".sh", ".bash"].includes(ext)) return `bash "./${file}"`;
  return null;
}

export async function pickFolder(): Promise<PickFolderResult> {
  if (IS_WIN) {
    const script = `
      Add-Type -AssemblyName System.Windows.Forms
      $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
      $dialog.Description = 'Select project folder'
      $dialog.ShowNewFolderButton = $true
      $form = New-Object System.Windows.Forms.Form
      $form.TopMost = $true
      $form.ShowInTaskbar = $false
      $form.WindowState = 'Minimized'
      $form.Show()
      $result = $dialog.ShowDialog($form)
      $form.Close()
      $form.Dispose()
      if ($result -eq [Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {
        [Console]::Out.Write($dialog.SelectedPath)
      }
    `;
    const text = await powershell(["-STA", "-NoProfile", "-Command", script]);
    return text ? { path: text } : { cancelled: true };
  }

  if (IS_MAC) {
    const script = `
      try
        POSIX path of (choose folder with prompt "Select project folder")
      on error
        return ""
      end try
    `;
    const { text, code } = await capture(["osascript", "-e", script]);
    return text && code === 0 ? { path: text } : { cancelled: true };
  }

  const candidates = [
    ["zenity", "--file-selection", "--directory", "--title=Select project folder"],
    ["kdialog", "--getexistingdirectory", ".", "Select project folder"],
    ["yad", "--file-selection", "--directory", "--title=Select project folder"],
  ];
  for (const argv of candidates) {
    if (!(await hasCmd(argv[0]))) continue;
    const { text, code } = await capture(argv);
    return text && code === 0 ? { path: text.split("\n")[0] } : { cancelled: true };
  }
  return { unsupported: true };
}

async function unixChildren(pid: number) {
  const { text, code } = await capture(["pgrep", "-P", String(pid)]);
  if (code === 0 && text) {
    return text
      .split(/\s+/)
      .map(Number)
      .filter((n) => n > 1);
  }
  try {
    const kids = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8");
    return kids
      .trim()
      .split(/\s+/)
      .map(Number)
      .filter((n) => n > 1);
  } catch {
    return [];
  }
}

async function unixTree(pid: number) {
  const seen = new Set<number>();
  const stack = [pid];
  while (stack.length) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    stack.push(...(await unixChildren(cur)));
  }
  return [...seen];
}

export async function killPids(pids: number[], tree: boolean, selfPid: number) {
  const uniq = [...new Set(pids)].filter((pid) => pid > (IS_WIN ? 8 : 1) && pid !== selfPid);
  if (!uniq.length) return { error: "nothing to kill", status: 400 as const };

  if (IS_WIN) {
    await Promise.all(
      uniq.map(async (pid) => {
        const args = ["taskkill.exe", "/PID", String(pid), ...(tree ? ["/T"] : []), "/F"];
        const kill = Bun.spawn(args, { stdout: "ignore", stderr: "ignore" });
        await kill.exited;
      }),
    );
    return { ok: true, killed: uniq };
  }

  const targets = new Set<number>();
  for (const pid of uniq) {
    if (tree) for (const child of await unixTree(pid)) targets.add(child);
    else targets.add(pid);
  }
  targets.delete(selfPid);
  for (const pid of targets) {
    if (pid <= 1) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  return { ok: true, killed: [...targets] };
}

export async function exePathsForPids(pids: number[]) {
  const list = [...new Set(pids)].filter((pid) => pid > (IS_WIN ? 8 : 1));
  if (!list.length) return [];

  if (IS_WIN) {
    const script = [
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new()",
      `$ids = @(${list.join(",")})`,
      "$p = @(Get-CimInstance Win32_Process | Where-Object { $ids -contains $_.ProcessId } | Select-Object ExecutablePath)",
      "$p | ConvertTo-Json -Compress",
    ].join("; ");
    const text = await powershell(["-NoProfile", "-NonInteractive", "-Command", script]);
    try {
      return [...new Set(jsonList<{ ExecutablePath?: string }>(text).map((row) => String(row.ExecutablePath || "").trim()).filter(Boolean))];
    } catch {
      return [];
    }
  }

  const paths: string[] = [];
  for (const pid of list) {
    try {
      const exe = realpathSync(`/proc/${pid}/exe`);
      if (exe) paths.push(exe);
      continue;
    } catch {
      /* macOS or no /proc */
    }
    const { text } = await capture(["ps", "-p", String(pid), "-ww", "-o", "command="]);
    const first = text.trim().split(/\s+/)[0];
    if (first) paths.push(first);
  }
  return [...new Set(paths)];
}

export async function restartExes(paths: string[]) {
  for (const exe of paths) {
    if (IS_WIN) {
      await powershell(["-NoProfile", "-Command", `Start-Process -FilePath ${psQuote(exe)}`]);
      continue;
    }
    const child = Bun.spawn(["sh", "-c", `nohup ${shQuote(exe)} >/dev/null 2>&1 &`], {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
    });
    await child.exited;
  }
}

function procName(raw: string, displayName: (name: string) => string) {
  const base = basename(raw).replace(/\.exe$/i, "");
  return displayName(base);
}

export async function listProcesses(displayName: (name: string) => string): Promise<Proc[]> {
  if (IS_WIN) {
    const script = [
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new()",
      "$p = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize)",
      "$p | ConvertTo-Json -Compress",
    ].join("; ");
    const text = await powershell(["-NoProfile", "-NonInteractive", "-Command", script]);
    if (!text) return [];
    return jsonList<{ ProcessId?: number; ParentProcessId?: number; Name?: string; WorkingSetSize?: number }>(text)
      .map((row) => ({
        pid: Number(row.ProcessId) || 0,
        ppid: Number(row.ParentProcessId) || 0,
        name: procName(String(row.Name || ""), displayName),
        ws: Number(row.WorkingSetSize) || 0,
      }))
      .filter((p) => p.pid > 0 && p.name);
  }

  const { text } = await capture(["ps", "-axo", "pid=,ppid=,rss=,comm="]);
  if (!text) return [];
  const procs: Proc[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    procs.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      name: procName(m[4], displayName),
      ws: Number(m[3]) * 1024,
    });
  }
  return procs;
}

function vbsStr(s: string) {
  return `"${s.replace(/"/g, '""')}"`;
}

async function winAutostart(enabled: boolean, root: string, bun: string) {
  const launcher = join(root, "start-hidden.vbs");
  const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  const runName = "VibeManager";
  const reg = async (args: string[]) => {
    const child = Bun.spawn(["reg.exe", ...args], { stdout: "pipe", stderr: "pipe" });
    await child.exited;
    return child.exitCode === 0;
  };
  await reg(["delete", runKey, "/v", "Starter", "/f"]);
  if (!enabled) {
    await reg(["delete", runKey, "/v", runName, "/f"]);
    return;
  }
  const cmd = `"${bun}" run server.ts`;
  const vbs =
    [
      'Set sh = CreateObject("WScript.Shell")',
      `sh.CurrentDirectory = ${vbsStr(root)}`,
      `sh.Run ${vbsStr(cmd)}, 0, False`,
    ].join("\r\n") + "\r\n";
  await Bun.write(launcher, vbs);
  await reg(["add", runKey, "/v", runName, "/t", "REG_SZ", "/d", `wscript.exe //nologo "${launcher}"`, "/f"]);
}

function macPlist(root: string, bun: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.vibe-manager</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(bun)}</string>
    <string>run</string>
    <string>${xmlEscape(join(root, "server.ts"))}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(root)}</string>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`;
}

async function macAutostart(enabled: boolean, root: string, bun: string) {
  const dir = join(homedir(), "Library", "LaunchAgents");
  const plist = join(dir, "dev.vibe-manager.plist");
  if (!enabled) {
    await capture(["launchctl", "unload", plist]);
    try {
      unlinkSync(plist);
    } catch {
      /* missing */
    }
    return;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(plist, macPlist(root, bun));
  await capture(["launchctl", "unload", plist]);
  await capture(["launchctl", "load", plist]);
}

async function linuxAutostart(enabled: boolean, root: string, bun: string) {
  const dir = join(homedir(), ".config", "autostart");
  const desktop = join(dir, "vibe-manager.desktop");
  if (!enabled) {
    try {
      unlinkSync(desktop);
    } catch {
      /* missing */
    }
    return;
  }
  mkdirSync(dir, { recursive: true });
  const body = [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Vibe Manager",
    `Exec=${desktopArg(bun)} run ${desktopArg(join(root, "server.ts"))}`,
    `Path=${root}`,
    "X-GNOME-Autostart-enabled=true",
    "Hidden=false",
  ].join("\n");
  writeFileSync(desktop, body + "\n");
}

export async function applyAutostart(enabled: boolean, opts: { root: string; bun: string }) {
  try {
    if (IS_WIN) await winAutostart(enabled, opts.root, opts.bun);
    else if (IS_MAC) await macAutostart(enabled, opts.root, opts.bun);
    else await linuxAutostart(enabled, opts.root, opts.bun);
  } catch {
    /* keep prefs even if OS registration fails */
  }
}
