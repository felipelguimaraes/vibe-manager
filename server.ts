import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";

const PORT = Number(process.env.PORT || 7331);
const HOST = "127.0.0.1";
const BOOT = Date.now();
const ROOT = import.meta.dir;
const PUBLIC = join(ROOT, "public");
const DATA = join(ROOT, "data");
const JOBS_FILE = join(DATA, "jobs.json");
const PROJECTS_FILE = join(DATA, "projects.json");
const PREFS_FILE = join(DATA, "prefs.json");
const LAUNCHER = join(ROOT, "start-hidden.vbs");
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_NAME = "Starter";
const SELF_PID = process.pid;

type Action = {
  id: string;
  label: string;
  command: string;
  persistent: boolean;
  autostart: boolean;
};

type Project = {
  id: string;
  name: string;
  cwd: string;
  favorite: boolean;
  actions: Action[];
  devUrl?: string;
};

type Suggestion = {
  label: string;
  command: string;
  highlight: boolean;
  persistent: boolean;
  source: string;
};

type Proc = {
  pid: number;
  ppid: number;
  name: string;
  ws: number;
};

type Runtime = {
  proc: Bun.Subprocess;
  pid: number;
  startedAt: number;
  logs: string[];
  projectId: string;
};

const runtimes = new Map<string, Runtime>();
const lastLogs = new Map<string, string[]>();
let projects: Project[] = [];
let procs: Proc[] = [];
const POLL_MS = 5000;
const CPU_TICK_MS = 1000;
const CPU_WINDOW = POLL_MS / CPU_TICK_MS;
let cpuTimes = { idle: 0, total: 0 };
const cpuHistory: { idle: number; total: number }[] = [];
let cpuAvg = 0;
let snapshotAt = 0;
let prefs = { autostart: true };

const FRIENDLY: Record<string, string> = {
  cursor: "Cursor",
  bun: "Bun",
  node: "Node.js",
  code: "Visual Studio Code",
  vivaldi: "Vivaldi",
  chrome: "Chrome",
  msedge: "Edge",
  msedgewebview2: "WebView2",
  discord: "Discord",
  whatsapp: "WhatsApp",
  explorer: "Windows Explorer",
  dwm: "Desktop Window Manager",
  msmpeng: "Antimalware",
  steam: "Steam",
  steamwebhelper: "Steam WebHelper",
  powershell: "PowerShell",
  pwsh: "PowerShell",
  cmd: "Command Prompt",
  windowsterminal: "Windows Terminal",
};

const PROTECTED_NAMES = new Set([
  "system",
  "registry",
  "smss",
  "csrss",
  "wininit",
  "services",
  "lsass",
  "idle",
  "memory compression",
  "secure system",
]);

function rtKey(projectId: string, actionId: string) {
  return `${projectId}:${actionId}`;
}

function highlightName(name: string) {
  const n = name.toLowerCase().replace(/\.(ps1|cmd|bat|sh|bash)$/i, "");
  if (/^(start|dev|build|test|preview|serve|watch|deploy|lint|format|tauri|prod|release)([:_\-].*)?$/.test(n)) return true;
  return /tauri|dev|build|deploy/.test(n);
}

function inferPersistent(name: string, command: string) {
  const n = `${name} ${command}`.toLowerCase();
  if (/\b(build|deploy|lint|format|test|release|check)\b/.test(n) && !/watch/.test(n)) return false;
  return /\b(dev|start|serve|watch|tauri)\b/.test(n);
}

function detectRunner(dir: string, pkg: Record<string, unknown>) {
  const pm = String(pkg.packageManager || "");
  if (pm.startsWith("bun")) return "bun";
  if (pm.startsWith("pnpm")) return "pnpm";
  if (pm.startsWith("yarn")) return "yarn";
  if (pm.startsWith("npm")) return "npm";
  if (existsSync(join(dir, "bun.lockb")) || existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bunfig.toml"))) return "bun";
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(dir, "yarn.lock"))) return "yarn";
  return "npm";
}

async function readText(path: string) {
  if (!existsSync(path)) return "";
  try {
    return await Bun.file(path).text();
  } catch {
    return "";
  }
}

async function powershell(args: string[]) {
  const child = Bun.spawn(["powershell.exe", ...args], { stdout: "pipe", stderr: "pipe" });
  const text = (await new Response(child.stdout).text()).replace(/^\uFEFF/, "").trim();
  await child.exited;
  return text;
}

function jsonList<T>(text: string): T[] {
  if (!text) return [];
  const raw = JSON.parse(text);
  return (Array.isArray(raw) ? raw : [raw]) as T[];
}

async function addPackageScripts(dir: string, add: (s: Suggestion) => void) {
  const text = await readText(join(dir, "package.json"));
  if (!text) return "";
  try {
    const pkg = JSON.parse(text) as Record<string, unknown>;
    const runner = detectRunner(dir, pkg);
    const scripts = pkg.scripts && typeof pkg.scripts === "object" ? (pkg.scripts as Record<string, string>) : {};
    for (const script of Object.keys(scripts)) {
      const command = `${runner} run ${script}`;
      add({
        label: script,
        command,
        highlight: highlightName(script),
        persistent: inferPersistent(script, command),
        source: "package.json",
      });
      if (script !== "tauri") continue;
      add({
        label: "tauri dev",
        command: `${runner} run tauri dev`,
        highlight: true,
        persistent: true,
        source: "package.json",
      });
      add({
        label: "tauri build",
        command: `${runner} run tauri build`,
        highlight: true,
        persistent: false,
        source: "package.json",
      });
    }
    return pkg.name ? String(pkg.name).replace(/^@[^/]+\//, "") : "";
  } catch {
    return "";
  }
}

function addFolderScripts(files: string[], add: (s: Suggestion) => void) {
  for (const file of files) {
    const ext = extname(file).toLowerCase();
    if ([".ps1", ".cmd", ".bat"].includes(ext)) {
      add({
        label: file,
        command: `.\\${file}`,
        highlight: highlightName(file),
        persistent: inferPersistent(file, file),
        source: ext.slice(1),
      });
    } else if ([".sh", ".bash"].includes(ext)) {
      add({
        label: file,
        command: `bash "./${file}"`,
        highlight: highlightName(file),
        persistent: inferPersistent(file, file),
        source: "sh",
      });
    }
  }
}

async function addMakeTargets(dir: string, files: string[], add: (s: Suggestion) => void) {
  const makeFile = files.find((f) => /^(GNUmakefile|Makefile|makefile)$/.test(f));
  if (!makeFile) return;
  add({ label: "make", command: "make", highlight: false, persistent: false, source: "make" });
  const text = await readText(join(dir, makeFile));
  const targets = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9][A-Za-z0-9_-]*):/);
    if (m && m[1] !== "PHONY") targets.add(m[1]);
  }
  for (const t of targets) {
    add({
      label: `make ${t}`,
      command: `make ${t}`,
      highlight: highlightName(t),
      persistent: inferPersistent(t, `make ${t}`),
      source: "make",
    });
  }
}

async function scanFolder(cwd: string) {
  const dir = resolve(cwd);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return { error: `folder not found: ${dir}`, status: 400 as const };
  }
  const suggestions: Suggestion[] = [];
  const seen = new Set<string>();
  const add = (s: Suggestion) => {
    const key = s.command.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    suggestions.push(s);
  };

  const pkgName = await addPackageScripts(dir, add);
  let files: string[] = [];
  try {
    files = readdirSync(dir);
  } catch {
    files = [];
  }
  addFolderScripts(files, add);
  await addMakeTargets(dir, files, add);

  suggestions.sort((a, b) => Number(b.highlight) - Number(a.highlight) || a.label.localeCompare(b.label));
  return { cwd: dir, name: pkgName || basename(dir), suggestions, devUrl: await detectDevUrl(dir) };
}

function localhostUrl(port: string | number) {
  return `http://localhost:${port}`;
}

async function detectDevUrl(dir: string) {
  const tauriFiles = [
    join(dir, "src-tauri", "tauri.conf.json"),
    join(dir, "src-tauri", "tauri.conf.jsonc"),
    join(dir, "tauri.conf.json"),
  ];
  for (const file of tauriFiles) {
    const m = (await readText(file)).match(/"(?:devUrl|devPath|dev_url)"\s*:\s*"(https?:\/\/[^"]+)"/);
    if (m) return m[1].replace(/\/$/, "");
  }
  for (const file of ["vite.config.ts", "vite.config.js", "vite.config.mjs", "vite.config.mts"]) {
    const port = (await readText(join(dir, file))).match(/\bport\s*:\s*(\d+)/);
    if (port) return localhostUrl(port[1]);
  }
  try {
    const pkg = JSON.parse(await readText(join(dir, "package.json"))) as { scripts?: Record<string, string> };
    const dev = pkg.scripts?.dev || "";
    const flagged = dev.match(/--port(?:\s+|=)(\d+)/);
    if (flagged) return localhostUrl(flagged[1]);
    if (/\bnext\b/.test(dev)) return localhostUrl(3000);
    if (/\bvite\b/.test(dev)) return localhostUrl(5173);
    if (/\bastro\b/.test(dev)) return localhostUrl(4321);
  } catch {
    /* ignore */
  }
  return "";
}

async function pickFolder() {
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
  return text || null;
}

function asAction(raw: unknown): Action | null {
  const item = (raw || {}) as Record<string, unknown>;
  const label = String(item.label || "").trim();
  const command = String(item.command || "").trim();
  if (!label || !command) return null;
  return {
    id: String(item.id || crypto.randomUUID()),
    label,
    command,
    persistent: typeof item.persistent === "boolean" ? item.persistent : inferPersistent(label, command),
    autostart: Boolean(item.autostart),
  };
}

function adoptActionIds(existing: Action[], incoming: Action[]): Action[] {
  const existingIds = new Set(existing.map((a) => a.id));
  const byCommand = new Map(existing.map((a) => [a.command.toLowerCase(), a]));
  const taken = new Set<string>();
  return incoming.map((action) => {
    if (action.id && existingIds.has(action.id) && !taken.has(action.id)) {
      taken.add(action.id);
      return action;
    }
    const prev = byCommand.get(action.command.toLowerCase());
    if (prev && !taken.has(prev.id)) {
      taken.add(prev.id);
      return { ...action, id: prev.id };
    }
    const id = action.id && !taken.has(action.id) ? action.id : crypto.randomUUID();
    taken.add(id);
    return { ...action, id };
  });
}

function asProject(raw: Record<string, unknown>): Project | null {
  const id = String(raw.id || crypto.randomUUID());
  const name = String(raw.name || "").trim();
  const cwd = String(raw.cwd || "").trim();
  if (!name || !cwd) return null;
  let actions: Action[] = [];
  if (Array.isArray(raw.actions)) {
    actions = raw.actions.map(asAction).filter((a): a is Action => Boolean(a));
  } else if (raw.command) {
    const command = String(raw.command).trim();
    if (command) {
      actions = [{ id: crypto.randomUUID(), label: "run", command, persistent: inferPersistent("run", command), autostart: false }];
    }
  }
  return { id, name, cwd, favorite: Boolean(raw.favorite), actions, devUrl: String(raw.devUrl || "").trim() || undefined };
}

async function loadProjects() {
  try {
    const file = existsSync(PROJECTS_FILE) ? PROJECTS_FILE : existsSync(JOBS_FILE) ? JOBS_FILE : "";
    if (!file) {
      projects = [];
      return;
    }
    const parsed = JSON.parse(await Bun.file(file).text());
    projects = (Array.isArray(parsed) ? parsed : []).map((row) => asProject(row)).filter((p): p is Project => Boolean(p));
    await fillMissingDevUrls();
  } catch {
    projects = [];
  }
}

async function saveProjects() {
  mkdirSync(DATA, { recursive: true });
  const tmp = PROJECTS_FILE + ".tmp";
  await Bun.write(tmp, JSON.stringify(projects, null, 2));
  await Bun.write(PROJECTS_FILE, Bun.file(tmp));
}

async function fillMissingDevUrls() {
  let dirty = false;
  for (const project of projects) {
    if (project.devUrl) continue;
    const url = await detectDevUrl(project.cwd);
    if (!url) continue;
    project.devUrl = url;
    dirty = true;
  }
  if (dirty) await saveProjects();
}

async function fillDevUrl(project: Project, dir = project.cwd) {
  if (!project.devUrl) project.devUrl = (await detectDevUrl(dir)) || undefined;
}

async function loadPrefs() {
  try {
    if (!existsSync(PREFS_FILE)) return;
    const parsed = JSON.parse(await Bun.file(PREFS_FILE).text());
    prefs = { autostart: parsed.autostart !== false };
  } catch {
    prefs = { autostart: true };
  }
}

async function savePrefs() {
  mkdirSync(DATA, { recursive: true });
  await Bun.write(PREFS_FILE, JSON.stringify(prefs, null, 2));
}

function vbsStr(s: string) {
  return `"${s.replace(/"/g, '""')}"`;
}

async function writeLauncher() {
  const bun = process.execPath;
  const cmd = `"${bun}" run server.ts`;
  const vbs =
    [
      'Set sh = CreateObject("WScript.Shell")',
      `sh.CurrentDirectory = ${vbsStr(ROOT)}`,
      `sh.Run ${vbsStr(cmd)}, 0, False`,
    ].join("\r\n") + "\r\n";
  await Bun.write(LAUNCHER, vbs);
}

async function reg(args: string[]) {
  const child = Bun.spawn(["reg.exe", ...args], { stdout: "pipe", stderr: "pipe" });
  await child.exited;
  return child.exitCode === 0;
}

async function setAutostart(enabled: boolean) {
  prefs.autostart = enabled;
  await savePrefs();
  if (enabled) {
    await writeLauncher();
    await reg(["add", RUN_KEY, "/v", RUN_NAME, "/t", "REG_SZ", "/d", `wscript.exe //nologo "${LAUNCHER}"`, "/f"]);
  } else {
    await reg(["delete", RUN_KEY, "/v", RUN_NAME, "/f"]);
  }
  return { autostart: prefs.autostart };
}

function psQuote(s: string) {
  return "'" + s.replace(/'/g, "''") + "'";
}

function stripAnsi(s: string) {
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

function rememberUrl(rt: Runtime, line: string) {
  const m = line.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+/i);
  if (!m) return;
  const url = m[0].replace(/0\.0\.0\.0/i, "localhost").replace("[::1]", "localhost");
  const project = projectById(rt.projectId);
  if (project && project.devUrl !== url) {
    project.devUrl = url;
    void saveProjects();
  }
}

function appendLog(rt: Runtime, chunk: string) {
  const lines = stripAnsi(chunk).replace(/\r/g, "").split("\n");
  for (const line of lines) {
    if (!line.length) continue;
    rt.logs.push(line);
    rememberUrl(rt, line);
  }
  if (rt.logs.length > 400) rt.logs.splice(0, rt.logs.length - 400);
}

async function pump(stream: ReadableStream<Uint8Array> | number | undefined, rt: Runtime) {
  if (!stream || typeof stream === "number") return;
  const reader = stream.getReader();
  const dec = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      appendLog(rt, dec.decode(value, { stream: true }));
    }
  } catch {
    /* process died */
  }
}

function actionEnv(cwd: string) {
  const env = { ...process.env } as Record<string, string | undefined>;
  const home = env.USERPROFILE || env.HOME || "";
  const isSandbox = (v?: string) => Boolean(v && /cursor-sandbox|\\Temp\\|\/tmp\//i.test(v));

  if (isSandbox(env.CARGO_TARGET_DIR)) delete env.CARGO_TARGET_DIR;
  if (isSandbox(env.CARGO_HOME)) delete env.CARGO_HOME;
  if (isSandbox(env.RUSTUP_HOME)) delete env.RUSTUP_HOME;
  if (env.CARGO_INCREMENTAL === "0") delete env.CARGO_INCREMENTAL;
  if (!env.CARGO_HOME && home) env.CARGO_HOME = join(home, ".cargo");
  if (!env.RUSTUP_HOME && home) env.RUSTUP_HOME = join(home, ".rustup");

  const extra = [home && join(home, ".cargo", "bin"), home && join(home, ".bun", "bin")].filter(Boolean) as string[];
  const path = [...extra, env.PATH || env.Path || ""].join(";");
  env.PATH = path;
  env.Path = path;
  return env;
}

async function startAction(project: Project, action: Action) {
  const key = rtKey(project.id, action.id);
  if (runtimes.has(key)) return { error: "already running", status: 409 };
  const cwd = project.cwd.trim() ? resolve(project.cwd) : ROOT;
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    return { error: `cwd not found: ${cwd}`, status: 400 };
  }
  const script = `Set-Location -LiteralPath ${psQuote(cwd)}; ${action.command}`;
  const proc = Bun.spawn(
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
    { cwd, stdout: "pipe", stderr: "pipe", env: actionEnv(cwd) },
  );
  const rt: Runtime = {
    proc,
    pid: proc.pid,
    startedAt: Date.now(),
    logs: [`${action.label} · pid ${proc.pid}`],
    projectId: project.id,
  };
  await fillDevUrl(project, cwd);
  runtimes.set(key, rt);
  lastLogs.delete(key);
  pump(proc.stdout, rt);
  pump(proc.stderr, rt);
  proc.exited.then((code) => {
    const cur = runtimes.get(key);
    if (cur?.pid === proc.pid) {
      appendLog(cur, `exited ${code}`);
      lastLogs.set(key, cur.logs.slice());
      runtimes.delete(key);
    }
  });
  return { ok: true };
}

async function startBootActions() {
  for (const project of projects) {
    for (const action of project.actions) {
      if (!action.autostart) continue;
      const res = await startAction(project, action);
      if ("error" in res && res.status !== 409) {
        console.log(`boot ${project.name} / ${action.label}: ${res.error}`);
      }
    }
  }
}

async function killPids(pids: number[], tree: boolean) {
  const uniq = [...new Set(pids)].filter((pid) => pid > 8 && pid !== SELF_PID);
  if (!uniq.length) return { error: "nothing to kill", status: 400 };
  await Promise.all(
    uniq.map(async (pid) => {
      const args = ["taskkill.exe", "/PID", String(pid), ...(tree ? ["/T"] : []), "/F"];
      const kill = Bun.spawn(args, { stdout: "ignore", stderr: "ignore" });
      await kill.exited;
    }),
  );
  return { ok: true, killed: uniq };
}

async function exePathsForPids(pids: number[]) {
  const list = [...new Set(pids)].filter((pid) => pid > 8);
  if (!list.length) return [];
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

async function restartPids(pids: number[]) {
  const paths = await exePathsForPids(pids);
  if (!paths.length) return { error: "could not find executable to restart", status: 400 };
  const killed = await killPids(pids, false);
  if ("error" in killed) return killed;
  await Bun.sleep(400);
  for (const exe of paths) {
    await powershell(["-NoProfile", "-Command", `Start-Process -FilePath ${psQuote(exe)}`]);
  }
  return { ok: true, restarted: paths };
}

async function stopAction(project: Project, action: Action) {
  const key = rtKey(project.id, action.id);
  const rt = runtimes.get(key);
  if (!rt) return { ok: true };
  appendLog(rt, "stopping…");
  await killPids([rt.pid], true);
  try {
    rt.proc.kill();
  } catch {
    /* already gone */
  }
  await Promise.race([rt.proc.exited, Bun.sleep(3000)]);
  if (runtimes.get(key)?.pid === rt.pid) {
    lastLogs.set(key, rt.logs.slice());
    runtimes.delete(key);
  }
  return { ok: true };
}

async function stopProject(project: Project) {
  for (const action of project.actions) await stopAction(project, action);
}

function readCpuTimes() {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function tickCpu() {
  cpuTimes = readCpuTimes();
  cpuHistory.push(cpuTimes);
  while (cpuHistory.length > CPU_WINDOW + 1) cpuHistory.shift();
  const prev = cpuHistory[0];
  const dt = cpuTimes.total - prev.total;
  const di = cpuTimes.idle - prev.idle;
  if (dt > 0) cpuAvg = (1 - di / dt) * 100;
}

function displayName(raw: string) {
  const base = raw.replace(/\.exe$/i, "");
  return FRIENDLY[base.toLowerCase()] ?? base;
}

function treeMem(rootPid: number) {
  const byId = new Map(procs.map((p) => [p.pid, p]));
  const kids = new Map<number, number[]>();
  for (const p of procs) {
    const arr = kids.get(p.ppid);
    if (arr) arr.push(p.pid);
    else kids.set(p.ppid, [p.pid]);
  }
  const seen = new Set<number>();
  let sum = 0;
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    sum += byId.get(pid)?.ws ?? 0;
    const ch = kids.get(pid);
    if (ch) stack.push(...ch);
  }
  return sum;
}

async function refreshProcs() {
  try {
    const script = [
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new()",
      "$p = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize)",
      "$p | ConvertTo-Json -Compress",
    ].join("; ");
    const text = await powershell(["-NoProfile", "-NonInteractive", "-Command", script]);
    if (!text) return;
    procs = jsonList<{ ProcessId?: number; ParentProcessId?: number; Name?: string; WorkingSetSize?: number }>(text)
      .map((row) => ({
        pid: Number(row.ProcessId) || 0,
        ppid: Number(row.ParentProcessId) || 0,
        name: displayName(String(row.Name || "")),
        ws: Number(row.WorkingSetSize) || 0,
      }))
      .filter((p) => p.pid > 0 && p.name);
    snapshotAt = Date.now();
  } catch {
    /* keep last snapshot */
  }
}

function publicState() {
  const ramTotal = totalmem();
  const ramUsed = ramTotal - freemem();
  return {
    projects: projects.map((project) => {
      const actions = project.actions.map((action) => {
        const key = rtKey(project.id, action.id);
        const rt = runtimes.get(key);
        return {
          ...action,
          running: Boolean(rt),
          pid: rt?.pid ?? null,
          mem: rt ? treeMem(rt.pid) : 0,
          logs: rt?.logs ?? lastLogs.get(key) ?? [],
        };
      });
      const running = actions.filter((a) => a.running);
      return {
        ...project,
        actions,
        running: running.length > 0,
        mem: running.reduce((n, a) => n + a.mem, 0),
      };
    }),
    system: { cpu: cpuAvg, ramUsed, ramTotal },
    processes: procs.map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, mem: p.ws })),
    selfPid: SELF_PID,
    snapshotAt,
    autostart: prefs.autostart,
    boot: BOOT,
  };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function projectById(id: string) {
  return projects.find((p) => p.id === id);
}

function protectedError(pids: number[]) {
  for (const pid of pids) {
    const proc = procs.find((p) => p.pid === pid);
    if (proc && PROTECTED_NAMES.has(proc.name.toLowerCase())) {
      return { error: `protected: ${proc.name}`, status: 400 as const };
    }
  }
  return null;
}

async function jsonScan(cwd: string) {
  const scanned = await scanFolder(cwd);
  return "error" in scanned ? json(scanned, scanned.status) : json(scanned);
}

async function readProjectInput(req: Request) {
  const body = (await req.json()) as Record<string, unknown>;
  const parsed = asProject({ ...body, id: body.id || crypto.randomUUID() });
  if (!parsed) return { error: "name and folder required" };
  if (!parsed.actions.length) return { error: "pick at least one command" };
  return parsed;
}

function crc32(buf: Uint8Array) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function pngChunk(type: string, data: Uint8Array) {
  const te = new TextEncoder();
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, data.length);
  const typeB = te.encode(type);
  const crcSrc = new Uint8Array(typeB.length + data.length);
  crcSrc.set(typeB);
  crcSrc.set(data, typeB.length);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(crcSrc));
  const out = new Uint8Array(4 + typeB.length + data.length + 4);
  out.set(len, 0);
  out.set(typeB, 4);
  out.set(data, 8);
  out.set(crc, 8 + data.length);
  return out;
}

function makeIconPng(size: number) {
  const raw = new Uint8Array((size + 1) * size);
  const px = (x: number, y: number, on: boolean) => {
    const i = y * (size + 1) + 1 + x;
    raw[i] = on ? 200 : 28;
  };
  for (let y = 0; y < size; y++) {
    raw[y * (size + 1)] = 0;
    for (let x = 0; x < size; x++) raw[y * (size + 1) + 1 + x] = 20;
  }
  const barH = Math.max(2, Math.round(size * 0.07));
  const gap = Math.max(3, Math.round(size * 0.09));
  const left = Math.round(size * 0.18);
  const widths = [0.64, 0.44, 0.55];
  widths.forEach((w, i) => {
    const y0 = Math.round(size * 0.28) + i * (barH + gap);
    const wpx = Math.round(size * w);
    for (let y = y0; y < y0 + barH; y++) {
      for (let x = left; x < left + wpx; x++) px(x, y, i === 0);
    }
  });
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, size);
  dv.setUint32(4, size);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const idat = deflateSync(raw);
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const parts = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", new Uint8Array())];
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function ensureIcons() {
  const grayPng = (size: number, path: string) => {
    if (existsSync(path)) return;
    return Bun.write(path, makeIconPng(size));
  };
  await grayPng(192, join(PUBLIC, "icon-192.png"));
  await grayPng(512, join(PUBLIC, "icon-512.png"));
}

await loadProjects();
await loadPrefs();
if (prefs.autostart) await setAutostart(true);
tickCpu();
await ensureIcons();
const t0 = Date.now();
await refreshProcs();
const procMs = Date.now() - t0;
setInterval(tickCpu, CPU_TICK_MS);
setInterval(refreshProcs, POLL_MS);

Bun.serve({
  hostname: HOST,
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const { pathname } = url;
    const method = req.method;

    if (pathname === "/api/state" && method === "GET") return json(publicState());

    if (pathname === "/api/autostart" && method === "POST") {
      const body = (await req.json()) as { enabled?: boolean };
      return json(await setAutostart(Boolean(body.enabled)));
    }

    if (pathname === "/api/pick-folder" && method === "POST") {
      const cwd = await pickFolder();
      if (!cwd) return json({ cancelled: true });
      return jsonScan(cwd);
    }

    if (pathname === "/api/scan" && method === "POST") {
      const body = (await req.json()) as { cwd?: string };
      if (!body.cwd) return json({ error: "cwd required" }, 400);
      return jsonScan(body.cwd);
    }

    if (pathname === "/api/projects" && method === "POST") {
      const input = await readProjectInput(req);
      if ("error" in input) return json(input, 400);
      const project: Project = { ...input, id: crypto.randomUUID(), actions: input.actions.map((a) => ({ ...a, id: crypto.randomUUID() })) };
      await fillDevUrl(project);
      projects.push(project);
      await saveProjects();
      return json(project, 201);
    }

    const actionMatch = pathname.match(/^\/api\/projects\/([^/]+)\/actions\/([^/]+)\/(start|stop|restart)$/);
    if (actionMatch && method === "POST") {
      const project = projectById(actionMatch[1]);
      if (!project) return json({ error: "not found" }, 404);
      const action = project.actions.find((a) => a.id === actionMatch[2]);
      if (!action) return json({ error: "action not found" }, 404);
      const verb = actionMatch[3];
      if (verb === "start") {
        const res = await startAction(project, action);
        return json(res, "error" in res ? res.status : 200);
      }
      if (verb === "stop") return json(await stopAction(project, action));
      await stopAction(project, action);
      const res = await startAction(project, action);
      return json(res, "error" in res ? res.status : 200);
    }

    const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (projectMatch) {
      const project = projectById(projectMatch[1]);
      if (!project) return json({ error: "not found" }, 404);
      if (method === "PATCH") {
        const input = await readProjectInput(req);
        if ("error" in input) return json(input, 400);
        const actions = adoptActionIds(project.actions, input.actions);
        const cwdChanged = input.cwd !== project.cwd;
        for (const action of project.actions) {
          const next = actions.find((a) => a.id === action.id);
          if (cwdChanged || !next || next.command !== action.command) await stopAction(project, action);
        }
        Object.assign(project, {
          name: input.name,
          cwd: input.cwd,
          favorite: input.favorite,
          actions,
          devUrl: input.devUrl || project.devUrl || (await detectDevUrl(input.cwd)) || undefined,
        });
        await saveProjects();
        return json(project);
      }
      if (method === "DELETE") {
        await stopProject(project);
        projects = projects.filter((p) => p.id !== project.id);
        await saveProjects();
        return json({ ok: true });
      }
    }

    if (pathname === "/api/kill" && method === "POST") {
      const body = (await req.json()) as { pids?: number[]; tree?: boolean };
      const pids = (body.pids || []).map(Number);
      const blocked = protectedError(pids);
      if (blocked) return json(blocked, blocked.status);
      const res = await killPids(pids, Boolean(body.tree));
      return json(res, "error" in res ? res.status : 200);
    }

    if (pathname === "/api/restart" && method === "POST") {
      const body = (await req.json()) as { pids?: number[] };
      const pids = (body.pids || []).map(Number);
      const blocked = protectedError(pids);
      if (blocked) return json(blocked, blocked.status);
      const res = await restartPids(pids);
      return json(res, "error" in res ? res.status : 200);
    }

    const rel = decodeURIComponent(pathname === "/" ? "index.html" : pathname).replace(/^\/+/, "");
    if (!rel || rel.split(/[/\\]/).includes("..")) return new Response("no", { status: 403 });
    const filePath = join(PUBLIC, rel);
    if (!resolve(filePath).startsWith(resolve(PUBLIC))) return new Response("no", { status: 403 });
    const file = Bun.file(filePath);
    if (await file.exists()) {
      return new Response(file, {
        headers: {
          "content-type": file.type || "application/octet-stream",
          "cache-control": "no-store",
        },
      });
    }
    return new Response("Not found", { status: 404 });
  },
});

console.log(`Starter  http://${HOST}:${PORT}  (${procs.length} processes in ${procMs}ms)`);
void startBootActions();
