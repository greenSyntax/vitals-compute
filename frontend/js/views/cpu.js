import { h, icon, clear } from "../dom.js";
import { ChartCard } from "../charts.js";
import { makeTile } from "./overview.js";
import { percent, uptime, bytes } from "../format.js";

const RANGE_SECONDS = { "1h": 3600, "6h": 21600, "24h": 86400, "7d": 604800 };

function kvRow(dt, dd) {
  return [h("dt", null, dt), h("dd", null, dd)];
}

export class CpuView {
  constructor() {
    this.tiles = {
      cpu: makeTile({ label: "Usage", iconName: "cpu", metric: "cpu", unit: "%" }),
      load: makeTile({ label: "Load (1 min)", iconName: "gauge", meter: false }),
      freq: makeTile({ label: "Frequency", iconName: "zap", unit: "MHz", meter: false }),
      cores: makeTile({ label: "Cores", iconName: "layers", meter: false }),
    };
    this.charts = {
      cpu: new ChartCard({ title: "CPU usage", iconName: "activity", unit: "%", scale: "percent" }),
      load: new ChartCard({ title: "Load average (1 min)", iconName: "gauge", decimals: 2, axisDecimals: 1, scale: "load", noun: "Load average" }),
    };
    this.cores = h("div", { class: "bars" });
    this.system = h("dl", { class: "kv" });

    this.el = h(
      "div",
      { style: "display:contents" },
      h("section", { class: "grid-tiles", "aria-label": "CPU readings" }, ...Object.values(this.tiles).map((t) => t.el)),
      h("section", { class: "grid-charts", "aria-label": "History" }, ...Object.values(this.charts).map((c) => c.el)),
      h(
        "section",
        { class: "grid-3", "aria-label": "Details" },
        h("article", { class: "card" }, h("div", { class: "card-head" }, h("h2", null, icon("cpu"), "Per-core usage")), this.cores),
        h("article", { class: "card" }, h("div", { class: "card-head" }, h("h2", null, icon("server"), "System")), this.system),
      ),
    );
  }

  update(live) {
    const sys = live.system || {};
    const cpu = sys.cpu || {};
    const load = cpu.load_avg;
    this.tiles.cpu.set({
      reading: cpu.percent ?? null,
      text: cpu.percent == null ? null : cpu.percent.toFixed(0),
      subText: cpu.percent == null ? sys.error || "Measuring…" : "Average across all cores",
    });
    this.tiles.load.set({
      text: load ? load["1m"].toFixed(2) : null,
      subText: load ? `5 min ${load["5m"]} · 15 min ${load["15m"]}` : "Not available on this device",
    });
    this.tiles.freq.set({
      reading: cpu.freq ? cpu.freq.current_mhz : null,
      text: cpu.freq ? String(Math.round(cpu.freq.current_mhz)) : null,
      subText: cpu.freq?.max_mhz ? `max ${Math.round(cpu.freq.max_mhz)} MHz` : "Current clock speed",
    });
    this.tiles.cores.set({
      text: cpu.cores ? String(cpu.cores) : null,
      subText: "Logical cores",
    });
    this.#renderCores(cpu.per_core_percent || []);
    this.#renderSystem(sys);
  }

  #renderCores(cores) {
    clear(this.cores);
    if (!cores.length) return this.cores.append(h("p", { class: "muted" }, "No data"));
    cores.forEach((pct, i) => {
      this.cores.append(
        h(
          "div",
          { class: "bar-row" },
          h("span", { class: "label" }, `Core ${i}`),
          h("div", { class: "meter", role: "meter", "aria-label": `Core ${i}`, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(pct)) }, h("span", { style: `width:${Math.min(100, pct)}%` })),
          h("span", { class: "val" }, percent(pct)),
        ),
      );
    });
  }

  #renderSystem(sys) {
    clear(this.system);
    const cpu = sys.cpu || {};
    const swap = sys.swap || {};
    const rows = [
      ["Hostname", sys.hostname ?? "–"],
      ["Uptime", uptime(sys.uptime_seconds)],
      ["Load (1 / 5 / 15 min)", cpu.load_avg ? `${cpu.load_avg["1m"]} / ${cpu.load_avg["5m"]} / ${cpu.load_avg["15m"]}` : "–"],
      ["CPU frequency", cpu.freq ? `${Math.round(cpu.freq.current_mhz)} MHz` : "–"],
      ["Swap", swap.total ? `${bytes(swap.used)} of ${bytes(swap.total)} (${percent(swap.percent)})` : "None"],
    ];
    for (const [dt, dd] of rows) this.system.append(...kvRow(dt, dd));
  }

  setHistory(res) {
    const seconds = RANGE_SECONDS[res.range];
    for (const [key, chart] of Object.entries(this.charts)) {
      chart.setData({ points: res.series[key] || [], bucket: res.bucket_seconds, since: res.since, until: res.since + seconds });
    }
  }

  setMode(mode) {
    Object.values(this.charts).forEach((c) => c.setMode(mode));
  }

  setLoading(on) {
    Object.values(this.charts).forEach((c) => c.setLoading(on));
  }

  rebuildCharts() {
    Object.values(this.charts).forEach((c) => c.rebuild());
  }
}
