import { h, icon, clear } from "./dom.js";
import { getJSON } from "./api.js";
import { clock, SEVERITY_ICON } from "./format.js";
import { currentTheme, toggleTheme } from "./theme.js";
import { Overview, overallSeverity } from "./views/overview.js";
import { CpuView } from "./views/cpu.js";
import { PortsView } from "./views/ports.js";
import { NginxView } from "./views/nginx.js";
import { StorageView } from "./views/storage.js";
import { DockerView } from "./views/docker.js";

// Relative URLs so the app works at / and behind a sub-path proxy.
const API = {
  live: "api/live",
  history: (range) => `api/history?range=${range}`,
  ports: "api/ports",
  docker: "api/docker",
  storage: "api/storage",
  heavy: "api/storage/heavy",
  nginx: "api/nginx",
  nginxRaw: "api/nginx/raw",
};

const TABS = [
  ["overview", "Overview", "layout-dashboard"],
  ["cpu", "CPU", "cpu"],
  ["ports", "Ports", "plug"],
  ["storage", "Storage", "hard-drive"],
  ["docker", "Docker", "container"],
  ["nginx", "Nginx", "server"],
];
const RANGES = ["1h", "6h", "24h", "7d"];
const LIVE_MS = 5000;
const HISTORY_MS = 30000;
const PORTS_MS = 15000;
const DOCKER_MS = 10000;

const state = { tab: "overview", range: "1h", mode: "chart", online: true, updated: null };
const views = {
  overview: new Overview(),
  cpu: new CpuView(),
  ports: new PortsView(),
  docker: new DockerView(),
  storage: new StorageView(() => refreshStorage(true)),
  nginx: new NginxView(() => getJSON(API.nginxRaw)),
};

const CHART_TABS = ["overview", "cpu"]; // tabs that show history charts and the range/mode controls
const chartViews = () => CHART_TABS.map((t) => views[t]);

const main = document.getElementById("main");
const badge = document.getElementById("status-badge");
const hostEl = document.getElementById("hostname");
const themeBtn = document.getElementById("theme-btn");
const tabsNav = document.getElementById("tabs");

// ---------- chrome ----------

function setBadge(sev, label, iconName) {
  badge.dataset.sev = sev;
  clear(badge).append(icon(iconName || SEVERITY_ICON[sev]), label);
}

const BADGE_LABEL = { ok: "Healthy", warn: "Warning", danger: "Critical", na: "No data" };

function renderThemeButton() {
  clear(themeBtn).append(icon(currentTheme() === "dark" ? "sun" : "moon"));
  themeBtn.title = currentTheme() === "dark" ? "Switch to light theme" : "Switch to dark theme";
}

themeBtn.addEventListener("click", () => {
  toggleTheme();
  renderThemeButton();
  chartViews().forEach((v) => v.rebuildCharts());
});

function renderTabs() {
  clear(tabsNav).append(
    ...TABS.map(([id, label, iconName]) => h("a", { class: "tab", href: `#/${id}`, "aria-current": id === state.tab ? "page" : null }, icon(iconName), label)),
  );
}

// ---------- toolbar: the one filter row ----------

const updatedEl = h("span", { class: "updated", role: "status" }, "Loading…");
const rangeSeg = h("div", { class: "seg", role: "group", "aria-label": "Time range" });
const modeSeg = h("div", { class: "seg", role: "group", "aria-label": "Chart or table view" });
const refreshBtn = h("button", { class: "btn", type: "button", onClick: () => refreshCurrent(true) }, icon("refresh-cw"), "Refresh");

for (const r of RANGES) {
  rangeSeg.append(h("button", { type: "button", "aria-pressed": String(r === state.range), dataset: { value: r }, onClick: () => setRange(r) }, r));
}
for (const [value, label, iconName] of [["chart", "Chart", "chart-line"], ["table", "Table", "table"]]) {
  modeSeg.append(h("button", { type: "button", "aria-pressed": String(value === state.mode), dataset: { value }, onClick: () => setMode(value) }, icon(iconName), label));
}
const chartControls = h("div", { class: "toolbar", style: "display:contents" }, rangeSeg, modeSeg);
const toolbar = h("div", { class: "toolbar" }, chartControls, h("span", { class: "spacer" }), updatedEl, refreshBtn);

function pressed(seg, value) {
  seg.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.value === value)));
}

function setRange(range) {
  state.range = range;
  pressed(rangeSeg, range);
  refreshHistory();
}

function setMode(mode) {
  state.mode = mode;
  pressed(modeSeg, mode);
  chartViews().forEach((v) => v.setMode(mode));
}

function showUpdated() {
  if (!state.updated) return;
  updatedEl.textContent = state.online ? `Updated ${clock(state.updated)}` : `Offline · last update ${clock(state.updated)}`;
}

// ---------- data ----------

let historyRequest = 0;

async function refreshLive() {
  try {
    const live = await getJSON(API.live);
    state.online = true;
    main.classList.remove("is-stale");
    state.updated = live.timestamp;
    chartViews().forEach((v) => v.update(live));
    const host = live.system?.hostname;
    if (host) {
      hostEl.textContent = host;
      hostEl.title = host;
      hostEl.hidden = false;
    }
    const sev = overallSeverity(live);
    setBadge(sev, BADGE_LABEL[sev]);
  } catch {
    state.online = false;
    main.classList.add("is-stale"); // old readings must not look live
    setBadge("danger", "Offline", "circle-x");
  }
  showUpdated();
}

async function refreshHistory() {
  const id = ++historyRequest;
  chartViews().forEach((v) => v.setLoading(true));
  try {
    const res = await getJSON(API.history(state.range));
    if (id !== historyRequest) return; // a newer range was picked meanwhile
    if (res.error) throw new Error(res.error);
    chartViews().forEach((v) => {
      v.setHistory(res);
      v.setMode(state.mode);
    });
  } catch {
    /* previous render stays; the header badge reports connectivity */
  } finally {
    if (id === historyRequest) chartViews().forEach((v) => v.setLoading(false));
  }
}

async function refreshPorts() {
  try {
    views.ports.update(await getJSON(API.ports));
  } catch (err) {
    views.ports.update({ error: err.message });
  }
}

async function refreshDocker() {
  try {
    views.docker.update(await getJSON(API.docker));
  } catch (err) {
    views.docker.update({ error: err.message });
  }
}

async function refreshStorage(rescan = false) {
  const [disks, heavy] = await Promise.allSettled([getJSON(API.storage), getJSON(rescan ? `${API.heavy}?rescan=1` : API.heavy)]);
  views.storage.update(disks.status === "fulfilled" ? disks.value : { error: disks.reason.message });
  if (heavy.status === "fulfilled") views.storage.updateHeavy(heavy.value);
  else views.storage.updateHeavy({ files: [], error: heavy.reason.message });
}

async function refreshNginx() {
  try {
    views.nginx.update(await getJSON(API.nginx));
  } catch (err) {
    views.nginx.update({ installed: true, error: "exec_failed", config_test: { ok: false, output: err.message }, servers: [], files: [] });
  }
}

function refreshCurrent(manual = false) {
  refreshLive();
  if (CHART_TABS.includes(state.tab)) refreshHistory();
  else if (state.tab === "ports") refreshPorts();
  else if (state.tab === "docker") refreshDocker();
  else if (state.tab === "storage") refreshStorage();
  else if (state.tab === "nginx" && manual) refreshNginx();
}

// ---------- routing & polling ----------

function route() {
  const id = (location.hash.match(/^#\/(\w+)/) || [])[1];
  state.tab = TABS.some(([t]) => t === id) ? id : "overview";
  renderTabs();
  const charts = CHART_TABS.includes(state.tab);
  chartControls.hidden = !charts;
  chartControls.style.display = charts ? "contents" : "none";
  clear(main).append(toolbar, views[state.tab].el);
  document.title = `${TABS.find(([t]) => t === state.tab)[1]} · Vitals`;
  if (CHART_TABS.includes(state.tab)) refreshHistory();
  else if (state.tab === "ports") refreshPorts();
  else if (state.tab === "docker") refreshDocker();
  else if (state.tab === "storage") refreshStorage();
  else refreshNginx();
  showUpdated();
}

function every(ms, fn) {
  setInterval(() => {
    if (!document.hidden) fn();
  }, ms);
}

every(LIVE_MS, refreshLive);
every(HISTORY_MS, () => CHART_TABS.includes(state.tab) && refreshHistory());
every(PORTS_MS, () => state.tab === "ports" && refreshPorts());
every(PORTS_MS, () => state.tab === "storage" && refreshStorage());
every(DOCKER_MS, () => state.tab === "docker" && refreshDocker());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshCurrent();
});
window.addEventListener("hashchange", route);

renderThemeButton();
setBadge("na", "Loading…", "activity");
route();
refreshLive();
