import { h, icon, clear } from "../dom.js";
import { bytes } from "../format.js";

// state -> [label, severity, icon]. Calm states stay uncoloured; only problems get a colour.
function describe(c) {
  if (c.health === "unhealthy") return ["Unhealthy", "danger", "octagon-alert"];
  if (c.state === "restarting") return ["Restarting", "danger", "octagon-alert"];
  if (c.state === "dead") return ["Dead", "danger", "octagon-alert"];
  if (c.state === "paused") return ["Paused", "warn", "triangle-alert"];
  if (c.state === "running") return c.health === "starting" ? ["Starting", "ok", "info"] : ["Running", "ok", "circle-check"];
  if (c.state === "exited") {
    const code = /Exited \((-?\d+)\)/.exec(c.status || "")?.[1];
    return code && code !== "0" ? [`Exited (${code})`, "warn", "triangle-alert"] : ["Stopped", "na", "info"];
  }
  return [c.state ? c.state[0].toUpperCase() + c.state.slice(1) : "Unknown", "na", "info"];
}

const STATE_RANK = { danger: 0, warn: 1, ok: 2, na: 3 };

const REASONS = {
  disabled: ["info", "Docker monitoring is turned off", "PIVITALS_DOCKER_SOCKET is empty. Set it to the Docker socket path (usually /var/run/docker.sock) to enable this tab."],
  not_found: ["info", "Docker is not installed on this device", "No Docker socket was found. If Docker is installed somewhere else, set PIVITALS_DOCKER_SOCKET."],
  not_running: ["warn", "Docker is not running", "The socket exists but the Docker engine is not answering. Try: sudo systemctl start docker"],
  permission_denied: ["warn", "Vitals is not allowed to read the Docker socket", "Re-run the installer with --docker to add the service user to the docker group. That group is root-equivalent: read the README first."],
  error: ["danger", "Could not read Docker", ""],
};

const COLUMNS = [
  ["name", "Container"],
  ["image", "Image"],
  ["state", "Status"],
  ["ports", "Ports"],
  ["cpu_percent", "CPU", true],
  ["memory_bytes", "Memory", true],
];

function summaryTile(label, iconName, value, sub, sev) {
  return h(
    "article",
    { class: "tile", "data-sev": sev || "na" },
    h("div", { class: "tile-top" }, h("span", { class: "tile-label" }, icon(iconName), label)),
    h("div", { class: "tile-value" }, String(value)),
    h("div", { class: "tile-foot" }, h("p", { class: "tile-sub" }, sub), sev === "danger" || sev === "warn" ? h("span", { class: "status", "data-sev": sev }, icon(sev === "danger" ? "octagon-alert" : "triangle-alert"), sev === "danger" ? "Critical" : "Review") : null),
  );
}

function portChips(ports) {
  const published = ports.filter((p) => p.public_port);
  if (!published.length) return h("span", { class: "muted" }, "–");
  return h(
    "span",
    { class: "chips" },
    published.map((p) => {
      const open = p.ip === "0.0.0.0" || p.ip === "::";
      return h("span", { class: "chip", "data-sev": open ? "warn" : "ok", title: open ? "Published on all interfaces" : `Bound to ${p.ip}` }, icon(open ? "shield-alert" : "lock"), `${p.public_port}→${p.private_port}/${p.protocol}`);
    }),
  );
}

export class DockerView {
  constructor() {
    this.data = null;
    this.sort = { key: "state", dir: 1 };
    this.filter = { state: "all", text: "" };

    this.summary = h("section", { class: "grid-tiles", "aria-label": "Container summary" });
    this.note = h("div", { "aria-live": "polite" });
    this.tableHost = h("div");
    this.card = h("article", { class: "card" });

    const search = h("input", {
      class: "input",
      type: "search",
      placeholder: "Filter by name, image or project",
      "aria-label": "Filter containers",
      onInput: (e) => {
        this.filter.text = e.target.value.trim().toLowerCase();
        this.#renderTable();
      },
    });
    this.seg = h("div", { class: "seg", role: "group", "aria-label": "State filter" });
    for (const [value, label] of [["all", "All"], ["running", "Running"], ["stopped", "Stopped"], ["problem", "Problems"]]) {
      this.seg.append(h("button", { type: "button", "aria-pressed": String(value === "all"), dataset: { value }, onClick: () => this.#setState(value) }, label));
    }
    this.card.append(h("div", { class: "card-head" }, h("h2", null, icon("container"), "Containers")), h("div", { class: "filters" }, this.seg, search), this.tableHost);
    this.el = h("div", { style: "display:contents" }, this.summary, this.note, this.card);
  }

  #setState(value) {
    this.filter.state = value;
    this.seg.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.value === value)));
    this.#renderTable();
  }

  update(data) {
    this.data = data;
    clear(this.summary);
    clear(this.note);
    this.card.hidden = false;
    if (data.error || data.available === false) {
      const [sev, title, text] = data.error ? ["danger", "Could not read Docker", data.error] : REASONS[data.reason] || REASONS.error;
      this.note.append(h("div", { class: "banner", "data-sev": sev === "info" ? "na" : sev, role: sev === "danger" ? "alert" : null }, icon(sev === "danger" ? "octagon-alert" : sev === "warn" ? "triangle-alert" : "info"), h("div", null, h("strong", null, title), data.detail || text)));
      this.card.hidden = true;
      return;
    }
    const s = data.summary;
    const eng = data.engine || {};
    this.summary.append(
      summaryTile("Running", "circle-check", s.running, `of ${s.total} containers${eng.version ? ` · Docker ${eng.version}` : ""}`),
      summaryTile("Stopped", "circle-x", s.stopped + s.paused, s.paused ? `${s.paused} paused` : "Exited or never started"),
      summaryTile("Unhealthy", "octagon-alert", s.unhealthy, s.unhealthy ? "Failing health checks or restarting" : "All running containers are well", s.unhealthy ? "danger" : "ok"),
      summaryTile("Published ports", "plug", s.exposed_ports, s.exposed_ports ? "Containers reachable from the whole network" : "Nothing published on every interface", s.exposed_ports ? "warn" : "ok"),
    );
    this.#renderTable();
  }

  #rows() {
    const { state, text } = this.filter;
    const rows = (this.data?.containers || []).filter((c) => {
      const sev = describe(c)[1];
      if (state === "running" && c.state !== "running") return false;
      if (state === "stopped" && c.state === "running") return false;
      if (state === "problem" && sev !== "danger" && sev !== "warn") return false;
      if (!text) return true;
      return [c.name, c.image, c.project, c.service, c.id].some((v) => v && String(v).toLowerCase().includes(text));
    });
    const { key, dir } = this.sort;
    const val = (c) => (key === "state" ? STATE_RANK[describe(c)[1]] : key === "ports" ? c.ports.filter((p) => p.public_port).length : c[key]);
    return rows.sort((a, b) => {
      const x = val(a);
      const y = val(b);
      if (x == null) return 1;
      if (y == null) return -1;
      return (typeof x === "number" ? x - y : String(x).localeCompare(String(y))) * dir || a.name.localeCompare(b.name);
    });
  }

  #renderTable() {
    clear(this.tableHost);
    const rows = this.#rows();
    if (!rows.length) return this.tableHost.append(h("p", { class: "empty" }, this.data?.containers?.length ? "No containers match the filter" : "No containers on this device"));

    const head = h("tr");
    for (const [key, label] of COLUMNS) {
      const active = this.sort.key === key;
      head.append(
        h("th", { scope: "col", "aria-sort": active ? (this.sort.dir === 1 ? "ascending" : "descending") : "none" }, h("button", { type: "button", onClick: () => { this.sort = { key, dir: active ? -this.sort.dir : 1 }; this.#renderTable(); } }, label, active ? icon("chevron-down", this.sort.dir === 1 ? "flip" : "") : null)),
      );
    }
    this.tableHost.append(
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "tbl" },
          h("thead", null, head),
          h(
            "tbody",
            null,
            rows.map((c) => {
              const [label, sev, iconName] = describe(c);
              return h(
                "tr",
                null,
                h("td", null, h("strong", null, c.name), c.project ? h("div", { class: "part-sub" }, `${c.project} · ${c.service ?? ""}`) : h("div", { class: "part-sub" }, c.id)),
                h("td", null, c.image ?? "–"),
                h("td", null, h("span", { class: "chip", "data-sev": sev, title: c.status }, icon(iconName), label), h("div", { class: "part-sub" }, c.status)),
                h("td", null, portChips(c.ports)),
                h("td", { class: "num" }, c.cpu_percent == null ? "–" : `${c.cpu_percent.toFixed(1)}%`),
                h("td", { class: "num" }, c.memory_bytes == null ? "–" : bytes(c.memory_bytes)),
              );
            }),
          ),
        ),
      ),
    );
  }
}
