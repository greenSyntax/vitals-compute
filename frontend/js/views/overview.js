import { h, icon, clear, append } from "../dom.js";
import { ChartCard } from "../charts.js";
import { bytes, percent, severity, SEVERITY_LABEL, SEVERITY_ICON, SEVERITY_RANK } from "../format.js";

const RANGE_SECONDS = { "1h": 3600, "6h": 21600, "24h": 86400, "7d": 604800 };

const THROTTLE_NOW = {
  under_voltage: "Under-voltage: the power supply is too weak",
  freq_capped: "CPU frequency is capped",
  throttled: "CPU is being throttled",
  soft_temp_limit: "Soft temperature limit is active",
};
const THROTTLE_PAST = {
  under_voltage_occurred: "under-voltage",
  freq_capped_occurred: "frequency capping",
  throttled_occurred: "throttling",
  soft_temp_limit_occurred: "the soft temperature limit",
};

function rootPartition(live) {
  const parts = live?.storage?.partitions || [];
  return parts.find((p) => p.mountpoint === "/") || parts[0] || null;
}

/** Worst severity across the headline metrics, plus any live throttling. */
export function overallSeverity(live) {
  const t = live?.health?.throttling;
  let worst = t && (t.under_voltage || t.throttled || t.freq_capped || t.soft_temp_limit) ? "danger" : "na";
  const readings = [
    ["cpu", live?.system?.cpu?.percent],
    ["memory", live?.system?.memory?.percent],
    ["temperature", live?.health?.temperature_c],
    ["disk", rootPartition(live)?.percent],
  ];
  for (const [metric, value] of readings) {
    const sev = severity(metric, value);
    if (SEVERITY_RANK[sev] > SEVERITY_RANK[worst]) worst = sev;
  }
  return worst;
}

function status(sev) {
  return h("span", { class: "status", "data-sev": sev }, icon(SEVERITY_ICON[sev]), SEVERITY_LABEL[sev]);
}

export function makeTile({ label, iconName, metric, unit, meter: hasMeter = true }) {
  const value = h("div", { class: "tile-value" }, "–");
  const sub = h("p", { class: "tile-sub" }, " ");
  const fill = h("span");
  const meter = h("div", { class: "meter", role: "meter", "aria-label": label, "aria-valuemin": "0", "aria-valuemax": "100" }, fill);
  const top = h("div", { class: "tile-top" }, h("span", { class: "tile-label" }, icon(iconName), label));
  const foot = h("div", { class: "tile-foot" }, sub);
  const el = h("article", { class: "tile", "data-sev": "na" }, top, value, hasMeter ? meter : null, foot);

  return {
    el,
    set({ reading, text, subText, meterPct }) {
      const sev = metric ? severity(metric, reading) : "na";
      el.dataset.sev = sev;
      foot.querySelector(".status")?.remove();
      if (metric) foot.append(status(sev));
      append(clear(value), [text ?? "–", reading != null && unit ? h("span", { class: "unit" }, unit) : null]);
      sub.textContent = subText || " ";
      sub.title = subText || ""; // the footer truncates on narrow tiles
      const pct = meterPct ?? reading;
      fill.style.width = pct == null ? "0" : `${Math.min(100, Math.max(0, pct))}%`;
      if (pct == null) meter.removeAttribute("aria-valuenow");
      else meter.setAttribute("aria-valuenow", String(Math.round(pct)));
    },
  };
}

export class Overview {
  constructor() {
    this.banner = h("div", { "aria-live": "polite" });
    this.tiles = {
      cpu: makeTile({ label: "CPU", iconName: "cpu", metric: "cpu", unit: "%" }),
      memory: makeTile({ label: "Memory", iconName: "memory-stick", metric: "memory", unit: "%" }),
      temperature: makeTile({ label: "Temperature", iconName: "thermometer", metric: "temperature", unit: "°C" }),
      disk: makeTile({ label: "Storage", iconName: "hard-drive", metric: "disk", unit: "%" }),
    };
    this.charts = {
      cpu: new ChartCard({ title: "CPU usage", iconName: "activity", unit: "%", scale: "percent" }),
      memory: new ChartCard({ title: "Memory usage", iconName: "memory-stick", unit: "%", scale: "percent" }),
      temperature: new ChartCard({ title: "Temperature", iconName: "thermometer", unit: "°C", decimals: 1, scale: "temperature" }),
    };
    this.storage = h("div");

    this.el = h(
      "div",
      { style: "display:contents" },
      this.banner,
      h("section", { class: "grid-tiles", "aria-label": "Current readings" }, ...Object.values(this.tiles).map((t) => t.el)),
      h("section", { class: "grid-charts", "aria-label": "History" }, ...Object.values(this.charts).map((c) => c.el)),
      h("article", { class: "card" }, h("div", { class: "card-head" }, h("h2", null, icon("hard-drive"), "Storage")), this.storage),
    );
  }

  update(live) {
    const sys = live.system || {};
    const cpu = sys.cpu || {};
    const mem = sys.memory || {};
    const temp = live.health?.temperature_c ?? null;
    const root = rootPartition(live);

    this.tiles.cpu.set({
      reading: cpu.percent ?? null,
      text: cpu.percent == null ? null : cpu.percent.toFixed(0),
      subText: cpu.cores ? `${cpu.cores} cores${cpu.load_avg ? ` · load ${cpu.load_avg["1m"]}` : ""}` : sys.error,
    });
    this.tiles.memory.set({
      reading: mem.percent ?? null,
      text: mem.percent == null ? null : mem.percent.toFixed(0),
      subText: mem.total ? `${bytes(mem.used)} of ${bytes(mem.total)}` : sys.error,
    });
    this.tiles.temperature.set({
      reading: temp,
      text: temp == null ? null : temp.toFixed(1),
      subText: temp == null ? "Sensor not available on this device" : "CPU core",
      meterPct: temp, // on a 0-100 °C scale
    });
    this.tiles.disk.set({
      reading: root?.percent ?? null,
      text: root ? root.percent.toFixed(0) : null,
      subText: root ? `${bytes(root.used)} of ${bytes(root.total)}` : live.storage?.error,
    });

    this.#renderBanner(live.health?.throttling);
    this.#renderStorage(live.storage?.partitions || [], live.storage?.error);
  }

  #renderBanner(t) {
    clear(this.banner);
    if (!t) return;
    const now = Object.keys(THROTTLE_NOW).filter((k) => t[k]);
    const past = Object.keys(THROTTLE_PAST).filter((k) => t[k]);
    if (now.length) {
      this.banner.append(
        h("div", { class: "banner", "data-sev": "danger", role: "alert" }, icon("octagon-alert"), h("div", null, h("strong", null, "Power or thermal problem right now"), now.map((k) => THROTTLE_NOW[k]).join(" · "))),
      );
    } else if (past.length) {
      this.banner.append(
        h("div", { class: "banner", "data-sev": "warn" }, icon("triangle-alert"), h("div", null, h("strong", null, "Problems since boot"), `The Pi has seen ${past.map((k) => THROTTLE_PAST[k]).join(", ")}. Check the power supply and cooling.`)),
      );
    }
  }

  #renderStorage(parts, error) {
    clear(this.storage);
    if (!parts.length) return this.storage.append(h("p", { class: "muted" }, error || "No mounted volumes found"));
    for (const p of parts) {
      const sev = severity("disk", p.percent);
      this.storage.append(
        h(
          "div",
          { class: "part", "data-sev": sev },
          h("div", { class: "part-head" }, h("strong", null, p.mountpoint), h("span", { class: "part-sub" }, `${bytes(p.used)} of ${bytes(p.total)} · ${percent(p.percent)}`)),
          h("div", { class: "meter", role: "meter", "aria-label": `${p.mountpoint} usage`, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(p.percent)) }, h("span", { style: `width:${Math.min(100, p.percent)}%` })),
          h("span", { class: "part-sub" }, `${p.device} · ${p.fstype}`),
        ),
      );
    }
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
