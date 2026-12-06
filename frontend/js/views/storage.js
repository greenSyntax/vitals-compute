import { h, icon, clear } from "../dom.js";
import { bytes, percent, severity, SEVERITY_LABEL, SEVERITY_ICON, dateTime } from "../format.js";

const KINDS = {
  internal: ["Internal", "hard-drive"],
  usb: ["USB", "plug"],
  removable: ["Removable", "plug"],
  network: ["Network", "globe"],
};

function ago(ts) {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function tile(label, iconName, value, sub) {
  return h("article", { class: "tile", "data-sev": "na" }, h("div", { class: "tile-top" }, h("span", { class: "tile-label" }, icon(iconName), label)), h("div", { class: "tile-value" }, String(value)), h("div", { class: "tile-foot" }, h("p", { class: "tile-sub" }, sub)));
}

function volume(p) {
  const sev = severity("disk", p.percent);
  const [kindLabel, kindIcon] = KINDS[p.kind] || KINDS.internal;
  return h(
    "div",
    { class: "part", "data-sev": sev },
    h("div", { class: "part-head" }, h("strong", null, p.mountpoint), h("span", { class: "chip" }, icon(kindIcon), kindLabel)),
    h("div", { class: "meter", role: "meter", "aria-label": `${p.mountpoint} usage`, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(p.percent)) }, h("span", { style: `width:${Math.min(100, p.percent)}%` })),
    h("div", { class: "part-head" }, h("span", { class: "part-sub" }, `${bytes(p.used)} of ${bytes(p.total)} · ${bytes(p.free)} free`), sev === "ok" ? h("span", { class: "part-sub" }, percent(p.percent)) : h("span", { class: "status", "data-sev": sev }, icon(SEVERITY_ICON[sev]), `${percent(p.percent)} · ${SEVERITY_LABEL[sev]}`)),
    h("span", { class: "part-sub" }, `${p.device} · ${p.fstype}`),
  );
}

export class StorageView {
  constructor(rescan) {
    this.rescan = rescan;
    this.storage = null;
    this.heavy = null;
    this.filter = "";

    this.summary = h("section", { class: "grid-tiles", "aria-label": "Storage summary" });
    this.external = h("div", { class: "parts" });
    this.internal = h("div", { class: "parts" });
    this.heavyStatus = h("p", { class: "muted", role: "status" });
    this.heavyHost = h("div");
    this.rescanBtn = h("button", { class: "btn", type: "button", onClick: () => this.rescan() }, icon("refresh-cw"), "Rescan");
    const search = h("input", { class: "input", type: "search", placeholder: "Filter by path", "aria-label": "Filter heavy files", onInput: (e) => { this.filter = e.target.value.trim().toLowerCase(); this.#renderHeavy(); } });

    this.el = h(
      "div",
      { style: "display:contents" },
      this.summary,
      h("section", { class: "grid-2", "aria-label": "Volumes" },
        h("article", { class: "card" }, h("div", { class: "card-head" }, h("h2", null, icon("plug"), "External storage")), this.external),
        h("article", { class: "card" }, h("div", { class: "card-head" }, h("h2", null, icon("hard-drive"), "Internal storage")), this.internal)),
      h("article", { class: "card" }, h("div", { class: "card-head" }, h("h2", null, icon("file-text"), "Heavy files"), this.rescanBtn), this.heavyStatus, h("div", { class: "filters" }, search), this.heavyHost),
    );
  }

  update(storage) {
    this.storage = storage;
    clear(this.summary);
    clear(this.external);
    clear(this.internal);
    if (storage.error) {
      this.external.append(h("p", { class: "muted" }, storage.error));
      return;
    }
    const parts = storage.partitions || [];
    const ext = parts.filter((p) => p.kind !== "internal");
    const int = parts.filter((p) => p.kind === "internal");
    // APFS volumes in one container report the same free space: count each pool once
    const pools = new Map(parts.map((p) => [`${p.total}:${p.free}`, p.free]));
    const free = [...pools.values()].reduce((n, v) => n + v, 0);
    this.summary.append(
      tile("Volumes", "hard-drive", parts.length, "Mounted filesystems"),
      tile("External", "plug", ext.length, ext.length ? ext.map((p) => p.mountpoint).join(", ") : "Nothing attached"),
      tile("Free space", "server", bytes(free), "Across all volumes"),
    );
    for (const p of ext) this.external.append(volume(p));
    if (!ext.length) this.external.append(h("p", { class: "empty" }, "No external drives mounted. USB drives and network shares appear here when mounted."));
    for (const p of int) this.internal.append(volume(p));
    if (!int.length) this.internal.append(h("p", { class: "empty" }, "No internal volumes found"));
  }

  updateHeavy(heavy) {
    this.heavy = heavy;
    this.rescanBtn.disabled = !!heavy.scanning;
    const parts = [];
    if (heavy.error) parts.push(`Scan failed: ${heavy.error}`);
    else if (heavy.scanning) parts.push(heavy.scanned_at ? `Scanning again… showing the scan from ${ago(heavy.scanned_at)}` : "Scanning for the first time. This runs slowly in the background and can take a few minutes.");
    else if (heavy.scanned_at) parts.push(`Scanned ${ago(heavy.scanned_at)} (${dateTime(heavy.scanned_at)})`);
    else parts.push("The first scan starts about a minute after the service starts.");
    if (heavy.partial) parts.push("Stopped at the time limit: the list may miss some files");
    if (heavy.unreadable_dirs) parts.push(`${heavy.unreadable_dirs} folders were not readable`);
    this.heavyStatus.textContent = parts.join(" · ");
    this.#renderHeavy();
  }

  #renderHeavy() {
    clear(this.heavyHost);
    const files = (this.heavy?.files || []).filter((f) => !this.filter || f.path.toLowerCase().includes(this.filter));
    if (!files.length) return this.heavyHost.append(h("p", { class: "empty" }, this.heavy?.files?.length ? "No files match the filter" : "No results yet"));
    const largest = files[0].size || 1;
    this.heavyHost.append(
      h("div", { class: "table-wrap" },
        h("table", { class: "tbl" },
          h("thead", null, h("tr", null, ...["File", "Size", "Modified", "Volume"].map((c, i) => h("th", { scope: "col", class: i === 1 ? "num" : null }, c)))),
          h("tbody", null, files.map((f) => h("tr", null,
            h("td", null, h("code", { title: f.path, style: "white-space:normal;word-break:break-all" }, f.path), h("div", { class: "meter", "aria-hidden": "true" }, h("span", { style: `width:${Math.max(2, (f.size / largest) * 100)}%` }))),
            h("td", { class: "num" }, bytes(f.size)),
            h("td", null, dateTime(f.modified)),
            h("td", null, f.mount),
          ))))),
    );
  }
}
