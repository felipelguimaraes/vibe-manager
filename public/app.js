const $ = (id) => document.getElementById(id);

const state = {
  projects: [],
  system: { cpu: 0, ramUsed: 0, ramTotal: 1 },
  processes: [],
  selfPid: 0,
  selectedProject: null,
  selectedAction: null,
  selectedGroup: null,
  selectedPid: null,
  expanded: new Set(),
  autostart: false,
  boot: 0,
  termOpen: false,
  dragging: false,
};

const form = {
  suggestions: [],
  cwd: "",
  devUrl: "",
};

const globeSvg = `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor"/><ellipse cx="8" cy="8" rx="2.2" ry="5.5" fill="none" stroke="currentColor"/><path d="M2.5 8h11M3.8 5.2h8.4M3.8 10.8h8.4" stroke="currentColor" fill="none"/></svg>`;
const termSvg = `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="#111" stroke="currentColor"/><path d="M4 6.5l2.5 1.5L4 9.5M8.5 9.5H12" stroke="currentColor" fill="none" stroke-width="1.2"/></svg>`;
const editSvg = `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M9.4 3.1l3.5 3.5-7.6 7.6H1.8v-3.5z" fill="none" stroke="currentColor"/><path d="M8.2 4.3l3.5 3.5" fill="none" stroke="currentColor"/></svg>`;
const SCRIPT_HI = /dev|build|start|deploy|tauri|test/;

function cls(...names) {
  return names.filter(Boolean).join(" ");
}

function currentProject() {
  return state.projects.find((p) => p.id === state.selectedProject) || null;
}

function selectedCommands() {
  return form.suggestions.filter((s) => s.selected).map((s) => s.command);
}

function openDevUrl(url) {
  if (url) window.open(url, "_blank", "noopener");
}

async function tryAlert(fn) {
  try {
    await fn();
  } catch (err) {
    alert(err.message);
  }
}

if (window.matchMedia("(display-mode: standalone)").matches) {
  try {
    window.resizeTo(700, 860);
  } catch {
    /* chrome may ignore */
  }
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js");
}

function fmtMem(n) {
  if (!n) return "—";
  const mb = n / 1048576;
  if (mb < 1024) return mb.toLocaleString(undefined, { maximumFractionDigits: 1 }) + " MB";
  return (mb / 1024).toLocaleString(undefined, { maximumFractionDigits: 2 }) + " GB";
}

function pctClass(p) {
  if (p >= 85) return "hot";
  if (p >= 60) return "warn";
  return "";
}

async function api(path, opts) {
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function renderMeters() {
  const cpu = state.system.cpu || 0;
  const ramPct = state.system.ramTotal ? (state.system.ramUsed / state.system.ramTotal) * 100 : 0;
  $("meters").innerHTML = `
    <div class="meter ${pctClass(cpu)}"><b>${cpu.toFixed(0)}%</b> <span>CPU 5s</span><div class="bar"><i style="width:${Math.min(100, cpu)}%"></i></div></div>
    <div class="meter ${pctClass(ramPct)}"><b>${ramPct.toFixed(0)}%</b> <span>${fmtMem(state.system.ramUsed)} / ${fmtMem(state.system.ramTotal)}</span><div class="bar"><i style="width:${Math.min(100, ramPct)}%"></i></div></div>
  `;
}

function renderSuggests() {
  if (!form.suggestions.length) {
    $("suggests").innerHTML = form.cwd ? `<span class="hint">No scripts found in this folder.</span>` : "";
    return;
  }
  $("suggests").innerHTML = form.suggestions
    .map((s, i) => {
      const boot = s.selected
        ? `<label class="boot" data-boot="${i}" title="Auto run on boot"><input type="checkbox" ${s.autostart ? "checked" : ""} /> boot</label>`
        : "";
      return `<span class="cmd" draggable="true" data-i="${i}"><button type="button" class="${cls("chip", s.highlight && "hi", s.selected && "on")}" data-i="${i}" title="${escapeAttr(s.command)}">${escapeHtml(s.label)}</button>${boot}</span>`;
    })
    .join("");
}

function renderProjects() {
  const rows = state.projects;
  if (!rows.length) {
    $("projects").innerHTML = `<div class="empty">No projects yet. Find a folder and pick commands.</div>`;
    return;
  }
  $("projects").innerHTML = rows
    .map((project) => {
      const on = project.id === state.selectedProject ? "on" : "";
      const acts = (project.actions || [])
        .map((action) => {
          const hi = SCRIPT_HI.test(action.label.toLowerCase()) ? "hi" : "";
          const run = action.running ? "run" : "";
          const sel = action.id === state.selectedAction ? "on" : "";
          const label = action.running && action.persistent ? "Stop" : action.label;
          const title = action.command + (action.autostart ? " · boot" : "");
          return `<button type="button" class="${cls("act", hi, run, sel)}" draggable="true" data-act="run" data-action="${action.id}" title="${escapeAttr(title)}">${escapeHtml(label)}</button>`;
        })
        .join("");
      return `<div class="project ${on}" draggable="true" data-project="${project.id}">
        <span class="star ${project.favorite ? "on" : ""}" data-act="fav">★</span>
        <span class="pip ${project.running ? "run" : ""}"></span>
        <div class="name">${escapeHtml(project.name)}</div>
        <div class="project-acts">${acts || ""}</div>
        <div class="num">${project.running ? fmtMem(project.mem) : ""}</div>
        <div class="icon-btns">
          ${iconBtn("term", "Terminal", termSvg, state.termOpen && project.id === state.selectedProject ? "on" : "")}
          ${iconBtn("open", project.devUrl ? "Open " + project.devUrl : "No local URL yet", globeSvg, project.devUrl ? "ready" : "", !project.devUrl)}
          ${iconBtn("edit", "Edit", editSvg)}
        </div>
      </div>`;
    })
    .join("");
}

function groupedProcs() {
  const q = $("filter").value.trim().toLowerCase();
  const groups = new Map();
  for (const p of state.processes) {
    if (q && !p.name.toLowerCase().includes(q) && !String(p.pid).includes(q)) continue;
    const g = groups.get(p.name) || { name: p.name, mem: 0, pids: [] };
    g.mem += p.mem;
    g.pids.push(p);
    groups.set(p.name, g);
  }
  return [...groups.values()].sort((a, b) => b.mem - a.mem);
}

function renderProcs() {
  const groups = groupedProcs();
  $("procs").innerHTML = groups
    .map((g) => {
      const open = state.expanded.has(g.name);
      const selected = state.selectedGroup === g.name && !state.selectedPid ? "on" : "";
      const count = g.pids.length > 1 ? `<span class="count">${g.pids.length}</span>` : "";
      const head = `<div class="row proc-row ${selected}" data-group="${escapeAttr(g.name)}">
        <div class="name">${g.pids.length > 1 ? (open ? "▾ " : "▸ ") : ""}${escapeHtml(g.name)} ${count}</div>
        <div>${g.pids.length === 1 ? g.pids[0].pid : ""}</div>
        <div class="num">${fmtMem(g.mem)}</div>
      </div>`;
      if (!open || g.pids.length < 2) return head;
      const kids = [...g.pids]
        .sort((a, b) => b.mem - a.mem)
        .map((p) => {
          const on = state.selectedPid === p.pid ? "on" : "";
          const self = p.pid === state.selfPid;
          return `<div class="row proc-row ${on}" data-group="${escapeAttr(g.name)}" data-pid="${p.pid}">
            <div class="name kid">${self ? "this app" : "instance"}</div>
            <div>${p.pid}</div>
            <div class="num">${fmtMem(p.mem)}</div>
          </div>`;
        })
        .join("");
      return head + kids;
    })
    .join("");
  $("end-btn").disabled = !state.selectedGroup && !state.selectedPid;
}

function currentAction() {
  const project = currentProject();
  if (!project) return null;
  return project.actions.find((a) => a.id === state.selectedAction) || project.actions.find((a) => a.running) || project.actions[0] || null;
}

function renderLogs() {
  const open = state.termOpen;
  $("term-pane").classList.toggle("hidden", !open);
  $("procs-pane").classList.toggle("hidden", open);
  if (!open) return;
  const project = currentProject();
  const action = currentAction();
  $("logs-title").textContent = (project?.name || "Terminal") + (action ? ` · ${action.label}` : "") + (action?.running ? ` · ${action.pid}` : "");
  $("logs-stop").classList.toggle("hidden", !action?.running);
  const openBtn = $("logs-open");
  openBtn.disabled = !project?.devUrl;
  openBtn.classList.toggle("ready", Boolean(project?.devUrl));
  openBtn.title = project?.devUrl ? "Open " + project.devUrl : "No local URL yet";
  const pre = $("logs");
  const stick = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 28;
  pre.textContent = (action?.logs || []).join("\n") || (project ? `${project.cwd}\n${action?.command || ""}` : "");
  if (stick) pre.scrollTop = pre.scrollHeight;
}

function setTerm(open, projectId) {
  state.termOpen = Boolean(open);
  if (open && projectId) state.selectedProject = projectId;
  renderProjects();
  renderLogs();
}

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
function escapeAttr(s) {
  return escapeHtml(s).replaceAll('"', "&quot;");
}

function iconBtn(act, title, svg, extra = "", disabled = false) {
  return `<button type="button" class="${cls("icon-btn", extra)}" data-act="${act}" title="${escapeAttr(title)}"${disabled ? " disabled" : ""}>${svg}</button>`;
}

function applyScan(data, keepCommands) {
  const prev = new Map(form.suggestions.map((s) => [s.command.toLowerCase(), s]));
  form.cwd = data.cwd;
  if (data.devUrl) form.devUrl = data.devUrl;
  $("f-cwd").value = data.cwd;
  if (!$("f-name").value.trim()) $("f-name").value = data.name || "";
  const keepList = keepCommands || [];
  const keep = new Set(keepList.map((c) => c.toLowerCase()));
  const scanned = (data.suggestions || []).map((s) => {
    const old = prev.get(s.command.toLowerCase());
    return {
      ...s,
      id: s.id || old?.id,
      autostart: Boolean(s.autostart || old?.autostart),
      selected: keep.has(s.command.toLowerCase()) || (keep.size === 0 && s.highlight),
    };
  });
  const byCmd = new Map(scanned.map((s) => [s.command.toLowerCase(), s]));
  const out = [];
  const seen = new Set();
  for (const command of keepList) {
    const key = command.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const s = byCmd.get(key) || prev.get(key);
    if (s) {
      out.push({ ...s, selected: true, autostart: Boolean(s.autostart) });
      continue;
    }
    out.push({
      id: prev.get(key)?.id,
      label: command,
      command,
      highlight: false,
      persistent: false,
      autostart: Boolean(prev.get(key)?.autostart),
      source: "custom",
      selected: true,
    });
  }
  for (const s of scanned) {
    const key = s.command.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  form.suggestions = out;
  renderSuggests();
}

async function openForm(project) {
  $("project-form").classList.remove("hidden");
  $("f-id").value = project?.id || "";
  $("f-name").value = project?.name || "";
  $("f-fav").checked = Boolean(project?.favorite);
  $("form-delete").classList.toggle("hidden", !project);
  form.cwd = project?.cwd || "";
  form.devUrl = project?.devUrl || "";
  $("f-cwd").value = form.cwd;
  form.suggestions = (project?.actions || []).map((a) => ({
    id: a.id,
    label: a.label,
    command: a.command,
    highlight: SCRIPT_HI.test(a.label.toLowerCase()),
    persistent: a.persistent,
    autostart: Boolean(a.autostart),
    source: "saved",
    selected: true,
  }));
  renderSuggests();
  if (project?.cwd) await rescanFolder(project.actions.map((a) => a.command));
  if (!project) $("f-name").focus();
}

async function rescanFolder(keepCommands) {
  if (!form.cwd) return;
  const data = await api("/api/scan", { method: "POST", body: JSON.stringify({ cwd: form.cwd }) });
  applyScan(data, keepCommands ?? selectedCommands());
}

function closeForm() {
  $("project-form").classList.add("hidden");
  $("project-form").reset();
  form.cwd = "";
  form.devUrl = "";
  form.suggestions = [];
  $("f-cwd").value = "";
  renderSuggests();
}

function payloadFromForm() {
  const actions = form.suggestions
    .filter((s) => s.selected)
    .map((s) => ({
      id: s.id,
      label: s.label,
      command: s.command,
      persistent: s.persistent,
      autostart: Boolean(s.autostart),
    }));
  return {
    name: $("f-name").value,
    cwd: form.cwd,
    favorite: $("f-fav").checked,
    actions,
    devUrl: form.devUrl || undefined,
  };
}

$("autostart").onchange = async () => {
  try {
    const data = await api("/api/autostart", {
      method: "POST",
      body: JSON.stringify({ enabled: $("autostart").checked }),
    });
    state.autostart = data.autostart;
    $("autostart").checked = data.autostart;
  } catch (err) {
    $("autostart").checked = state.autostart;
    alert(err.message);
  }
};

$("add-btn").onclick = () => openForm(null);
$("form-cancel").onclick = closeForm;
$("logs-close").onclick = () => setTerm(false);
$("logs-open").onclick = () => openDevUrl(currentProject()?.devUrl);
$("logs-stop").onclick = () =>
  tryAlert(async () => {
    const project = currentProject();
    const action = currentAction();
    if (!project || !action?.running) return;
    await api(`/api/projects/${project.id}/actions/${action.id}/stop`, { method: "POST" });
    await tick();
  });

$("pick-folder").onclick = async () => {
  $("pick-folder").disabled = true;
  try {
    const data = await api("/api/pick-folder", { method: "POST", body: "{}" });
    if (data.cancelled) {
      if (data.reason === "no-picker") alert("No folder picker on this system. Paste a path instead.");
      return;
    }
    applyScan(data, $("f-id").value ? selectedCommands() : []);
  } catch (err) {
    alert(err.message);
  } finally {
    $("pick-folder").disabled = false;
  }
};

$("f-cwd").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("f-cwd").blur();
  }
});

$("f-cwd").addEventListener("change", () => {
  const cwd = $("f-cwd").value.trim();
  if (!cwd || cwd === form.cwd) return;
  form.cwd = cwd;
  tryAlert(() => rescanFolder($("f-id").value ? selectedCommands() : []));
});

$("rescan-folder").onclick = () => tryAlert(() => rescanFolder());

$("suggests").onclick = (e) => {
  const boot = e.target.closest("[data-boot]");
  if (boot) {
    const s = form.suggestions[Number(boot.dataset.boot)];
    if (!s) return;
    const box = boot.matches("input") ? boot : boot.querySelector("input");
    s.autostart = Boolean(box?.checked);
    if (s.autostart) s.selected = true;
    renderSuggests();
    return;
  }
  const chip = e.target.closest("[data-i]");
  if (!chip) return;
  const s = form.suggestions[Number(chip.dataset.i)];
  if (!s) return;
  s.selected = !s.selected;
  if (!s.selected) s.autostart = false;
  renderSuggests();
};

$("c-add").onclick = () => {
  const label = $("c-label").value.trim();
  const command = $("c-cmd").value.trim();
  if (!label || !command) return;
  form.suggestions.push({ label, command, highlight: false, persistent: false, autostart: false, source: "custom", selected: true });
  $("c-label").value = "";
  $("c-cmd").value = "";
  renderSuggests();
};

$("project-form").onsubmit = (e) => {
  e.preventDefault();
  const payload = payloadFromForm();
  const id = $("f-id").value;
  tryAlert(async () => {
    if (id) await api("/api/projects/" + id, { method: "PATCH", body: JSON.stringify({ ...payload, id }) });
    else await api("/api/projects", { method: "POST", body: JSON.stringify(payload) });
    closeForm();
    await tick();
  });
};

$("form-delete").onclick = async () => {
  const id = $("f-id").value;
  if (!id || !confirm("Delete this project?")) return;
  await api("/api/projects/" + id, { method: "DELETE" });
  closeForm();
  state.selectedProject = null;
  state.selectedAction = null;
  await tick();
};

function placeBefore(el, over, pos, axis) {
  if (!el || !over || el === over) return;
  const rect = over.getBoundingClientRect();
  const mid = axis === "x" ? rect.left + rect.width / 2 : rect.top + rect.height / 2;
  over.parentNode.insertBefore(el, pos < mid ? over : over.nextSibling);
}

function bindListDrag(root, { item, axis, ignore, onDrop }) {
  let el = null;
  root.addEventListener("dragstart", (e) => {
    if (ignore && e.target.closest(ignore)) {
      e.preventDefault();
      return;
    }
    const node = e.target.closest(item);
    if (!node || !root.contains(node)) return;
    el = node;
    state.dragging = true;
    node.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", "move");
  });
  root.addEventListener("dragover", (e) => {
    if (!el) return;
    const over = e.target.closest(item);
    if (!over || !root.contains(over)) return;
    e.preventDefault();
    placeBefore(el, over, axis === "x" ? e.clientX : e.clientY, axis);
  });
  root.addEventListener("drop", (e) => e.preventDefault());
  root.addEventListener("dragend", () => {
    if (!el) return;
    el.classList.remove("dragging");
    const nodes = [...root.querySelectorAll(item)];
    onDrop(nodes);
    el = null;
    state.dragging = false;
  });
}

$("projects").ondblclick = (e) => {
  if (e.target.closest("[data-act]")) return;
  const card = e.target.closest("[data-project]");
  if (!card) return;
  const project = state.projects.find((p) => p.id === card.dataset.project);
  if (project) openForm(project);
};

{
  let drag = null;
  $("projects").addEventListener("dragstart", (e) => {
    const act = e.target.closest(".act");
    if (act) {
      drag = { el: act, type: "action", scope: act.closest(".project-acts") };
    } else if (e.target.closest("[data-act]")) {
      e.preventDefault();
      return;
    } else {
      const row = e.target.closest(".project");
      if (!row) return;
      drag = { el: row, type: "project", scope: $("projects") };
    }
    state.dragging = true;
    drag.el.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", "move");
  });
  $("projects").addEventListener("dragover", (e) => {
    if (!drag) return;
    e.preventDefault();
    if (drag.type === "project") {
      placeBefore(drag.el, e.target.closest(".project"), e.clientY, "y");
      return;
    }
    const over = e.target.closest(".act");
    if (over && over.closest(".project-acts") === drag.scope) placeBefore(drag.el, over, e.clientX, "x");
  });
  $("projects").addEventListener("drop", (e) => e.preventDefault());
  $("projects").addEventListener("dragend", () => {
    if (!drag) return;
    drag.el.classList.remove("dragging");
    if (drag.type === "project") {
      const ids = [...$("projects").querySelectorAll(":scope > .project")].map((n) => n.dataset.project);
      state.projects = ids.map((id) => state.projects.find((p) => p.id === id)).filter(Boolean);
      tryAlert(() => api("/api/reorder", { method: "POST", body: JSON.stringify({ projectIds: ids }) }));
    } else if (drag.scope) {
      const projectId = drag.scope.closest("[data-project]")?.dataset.project;
      const ids = [...drag.scope.querySelectorAll(".act")].map((n) => n.dataset.action);
      const project = state.projects.find((p) => p.id === projectId);
      if (project) {
        const byId = new Map(project.actions.map((a) => [a.id, a]));
        project.actions = ids.map((id) => byId.get(id)).filter(Boolean);
      }
      tryAlert(() => api("/api/reorder", { method: "POST", body: JSON.stringify({ projectId, actionIds: ids }) }));
    }
    drag = null;
    state.dragging = false;
  });
}

bindListDrag($("suggests"), {
  item: ".cmd",
  axis: "x",
  ignore: "input, .boot",
  onDrop: (nodes) => {
    form.suggestions = nodes.map((n) => form.suggestions[Number(n.dataset.i)]).filter(Boolean);
    renderSuggests();
  },
});

$("projects").onclick = async (e) => {
  const card = e.target.closest("[data-project]");
  if (!card) return;
  const id = card.dataset.project;
  const project = state.projects.find((p) => p.id === id);
  const act = e.target.closest("[data-act]")?.dataset.act;
  const actionId = e.target.closest("[data-action]")?.dataset.action;
  if (act === "fav") {
    await api("/api/projects/" + id, {
      method: "PATCH",
      body: JSON.stringify({ ...project, favorite: !project.favorite }),
    });
    return tick();
  }
  if (act === "open") {
    openDevUrl(project.devUrl);
    return;
  }
  if (act === "term") {
    const same = state.termOpen && state.selectedProject === id;
    state.selectedProject = id;
    setTerm(!same, id);
    return;
  }
  if (act === "edit") {
    openForm(project);
    return;
  }
  if (act === "run" && actionId) {
    const action = project.actions.find((a) => a.id === actionId);
    state.selectedProject = id;
    state.selectedAction = actionId;
    await tryAlert(async () => {
      const verb = action.running ? "stop" : "start";
      await api(`/api/projects/${id}/actions/${actionId}/${verb}`, { method: "POST" });
    });
    return tick();
  }
  state.selectedProject = id;
  renderProjects();
  renderLogs();
};

$("filter").oninput = renderProcs;

function selectProcRow(row) {
  const name = row.dataset.group;
  const pid = row.dataset.pid ? Number(row.dataset.pid) : null;
  if (!pid && groupedProcs().find((g) => g.name === name)?.pids.length > 1) {
    if (state.expanded.has(name)) state.expanded.delete(name);
    else state.expanded.add(name);
  }
  state.selectedGroup = name;
  state.selectedPid = pid;
  renderProcs();
}

$("procs").onclick = (e) => {
  const row = e.target.closest("[data-group]");
  if (!row) return;
  selectProcRow(row);
};

function hideCtx() {
  $("ctx").classList.add("hidden");
}

$("procs").oncontextmenu = (e) => {
  const row = e.target.closest("[data-group]");
  if (!row) return;
  e.preventDefault();
  const name = row.dataset.group;
  const pid = row.dataset.pid ? Number(row.dataset.pid) : null;
  state.selectedGroup = name;
  state.selectedPid = pid;
  renderProcs();
  const menu = $("ctx");
  menu.classList.remove("hidden");
  const x = Math.min(e.clientX, window.innerWidth - 140);
  const y = Math.min(e.clientY, window.innerHeight - 80);
  menu.style.left = x + "px";
  menu.style.top = y + "px";
};

document.addEventListener("click", hideCtx);

function selectedPids() {
  if (state.selectedPid) return [state.selectedPid];
  if (state.selectedGroup) {
    const g = groupedProcs().find((x) => x.name === state.selectedGroup);
    return (g?.pids || []).map((p) => p.pid);
  }
  return [];
}

async function runOnSelected(path, selfPrompt) {
  const pids = selectedPids();
  if (!pids.length) return;
  if (pids.includes(state.selfPid) && !confirm(selfPrompt)) return;
  await api(path, { method: "POST", body: JSON.stringify({ pids }) });
  state.selectedPid = null;
  await tick();
}

$("end-btn").onclick = () => {
  hideCtx();
  tryAlert(() => runOnSelected("/api/kill", "This is Vibe Manager itself. Kill it?"));
};

function ctxAction(fn) {
  return (e) => {
    e.stopPropagation();
    hideCtx();
    tryAlert(fn);
  };
}

$("ctx-kill").onclick = ctxAction(() => runOnSelected("/api/kill", "This is Vibe Manager itself. Kill it?"));
$("ctx-restart").onclick = ctxAction(() => runOnSelected("/api/restart", "This is Vibe Manager itself. Restart it?"));

async function tick() {
  try {
    const data = await api("/api/state");
    state.projects = data.projects || [];
    state.system = data.system;
    state.processes = data.processes;
    state.selfPid = data.selfPid;
    if (typeof data.autostart === "boolean") {
      state.autostart = data.autostart;
      $("autostart").checked = data.autostart;
    }
    if (typeof data.boot === "number") {
      if (state.boot && state.boot !== data.boot) {
        location.reload();
        return;
      }
      state.boot = data.boot;
    }
    renderMeters();
    if (!state.dragging) renderProjects();
    renderProcs();
    renderLogs();
  } catch {
    /* server briefly restarting */
  }
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.termOpen) setTerm(false);
});

tick();
setInterval(tick, 5000);
