/* ═══════════════════════════════════════════════════════════════
   Backyard Bucket Trial — Historical Charts
   ═══════════════════════════════════════════════════════════════ */

Chart.register(ChartAnnotation);

const CHART_COLORS = {
  bucket1: { line: "#34d399", fill: "rgba(52,211,153,0.10)" },
  bucket2: { line: "#60a5fa", fill: "rgba(96,165,250,0.10)"  },
  bucket3: { line: "#f97316", fill: "rgba(249,115,22,0.10)"  },
};

const PHASE_LINE_COLORS = ["#a78bfa","#f472b6","#34d399","#fbbf24","#60a5fa","#fb923c"];

let _chartData = { sensor: null, datasets: [] };
let mainChart  = null;

// ── Load chart ───────────────────────────────────────────────────
async function loadChart() {
  const sensor  = document.getElementById("chart-sensor-select").value;
  const hours   = parseInt(document.getElementById("chart-hours-select").value);
  const phaseId = document.getElementById("chart-phase-filter")?.value || "";

  setChartLoading(true);

  // Fetch all 3 buckets + trial phases in parallel; failures per-bucket are isolated
  const phaseParam = phaseId ? `&phase_id=${phaseId}` : "";
  const fetches = BUCKET_IDS.map(bid =>
    fetch(`/api/readings?bucket=${bid}&sensor=${sensor}&hours=${hours}&limit=3000${phaseParam}`)
      .then(r => r.ok ? r.json() : [])
      .catch(() => [])
  );
  const phaseFetch = fetch("/api/trial/phases").then(r => r.ok ? r.json() : []).catch(() => []);

  const [allRows, phases] = await Promise.all([
    Promise.all(fetches),
    phaseFetch,
  ]);

  setChartLoading(false);

  const cfg   = SENSOR_CFG[sensor] || { label: sensor, unit: "", decimals: 2 };
  const label = `${cfg.label} (${cfg.unit})`;
  const a     = typeof state !== "undefined" ? (state?.alertSettings || {}) : {};
  const thresholdVal = sensor === "co2"           ? a.co2_high_ppm
                     : sensor === "soil_moisture" ? a.soil_moisture_low_percent
                     : sensor === "temperature"   ? a.temperature_high_c
                     : null;

  const datasets = allRows.map((rows, i) => {
    const bid    = BUCKET_IDS[i];
    const colors = CHART_COLORS[bid];
    const points = [...rows].reverse()
      .filter(r => !r.error && r.value != null)
      .map(r => ({ x: new Date(r.timestamp), y: parseFloat(r.value) }));
    return {
      label:               BUCKET_LABELS[bid],
      data:                points,
      borderColor:         colors.line,
      backgroundColor:     colors.fill,
      fill:                true,
      tension:             0.3,
      pointRadius:         points.length > 300 ? 0 : 2,
      pointHoverRadius:    5,
      pointBackgroundColor: colors.line,
      borderWidth:         2,
      spanGaps:            true,
    };
  });

  _chartData = { sensor, datasets, unit: cfg.unit };
  updateLegend(allRows);

  // ── Annotations: threshold line + phase boundaries ───────────
  const annotations = {};

  if (thresholdVal != null && thresholdVal !== 0) {
    annotations.threshold = {
      type:        "line",
      yMin:        thresholdVal,
      yMax:        thresholdVal,
      borderColor: sensor === "soil_moisture" ? "#f59e0b" : "#ef4444",
      borderWidth: 1.5,
      borderDash:  [6, 4],
      label: {
        display:         true,
        content:         `Alert: ${thresholdVal} ${cfg.unit}`,
        color:           "#9ca3af",
        font:            { size: 10, family: "monospace" },
        position:        "end",
        backgroundColor: "rgba(7,12,22,0.8)",
        padding:         4,
        borderRadius:    4,
      },
    };
  }

  // Phase boundary vertical lines
  const now = Date.now();
  const windowStart = now - hours * 3600000;
  phases.forEach((ph, idx) => {
    const ts = new Date(ph.start_time).getTime();
    if (ts < windowStart) return;   // outside chart window
    const color = PHASE_LINE_COLORS[idx % PHASE_LINE_COLORS.length];
    const label = `${ph.phase_name}${ph.crop_name ? ` (${ph.crop_name})` : ""}`;
    annotations[`phase_${ph.id}`] = {
      type:        "line",
      xMin:        new Date(ph.start_time),
      xMax:        new Date(ph.start_time),
      borderColor: color,
      borderWidth: 1.5,
      borderDash:  [4, 4],
      label: {
        display:         true,
        content:         label,
        color:           color,
        font:            { size: 9, family: "monospace" },
        position:        "start",
        backgroundColor: "rgba(7,12,22,0.85)",
        padding:         3,
        borderRadius:    3,
        yAdjust:         -10,
      },
    };
  });

  // ── Render ────────────────────────────────────────────────────
  if (mainChart) {
    mainChart.data.datasets = datasets;
    mainChart.options.scales.y.title.text = label;
    mainChart.options.plugins.annotation.annotations = annotations;
    mainChart.update("none");
    return;
  }

  const ctx = document.getElementById("main-chart").getContext("2d");
  mainChart = new Chart(ctx, {
    type: "line",
    data: { datasets },
    options: {
      responsive:          true,
      maintainAspectRatio: true,
      animation:           { duration: 200 },
      interaction:         { mode: "index", intersect: false },
      plugins: {
        legend:     { display: false },
        annotation: { annotations },
        tooltip: {
          backgroundColor:  "rgba(5,10,18,0.95)",
          borderColor:      "rgba(255,255,255,0.10)",
          borderWidth:      1,
          titleColor:       "#94a3b8",
          bodyColor:        "#e2e8f0",
          padding:          10,
          titleFont:        { family: "monospace", size: 11 },
          bodyFont:         { family: "monospace", size: 12 },
          callbacks: {
            title: items => {
              const d = new Date(items[0].parsed.x);
              return d.toLocaleString([], { month:"short", day:"numeric", hour:"2-digit", minute:"2-digit" });
            },
            label: ctx => {
              const v = ctx.parsed.y;
              if (v === null || v === undefined) return null;
              const u = _chartData.unit || "";
              const dec = (SENSOR_CFG[sensor]?.decimals ?? 2);
              return `  ${ctx.dataset.label}: ${parseFloat(v).toFixed(dec)} ${u}`;
            },
          },
        },
      },
      scales: {
        x: {
          type:     "time",
          adapters: { date: {} },
          time:     { tooltipFormat: "MMM d, HH:mm" },
          ticks:    { color: "#4b5563", maxTicksLimit: 8, font: { family: "monospace", size: 10 } },
          grid:     { color: "rgba(255,255,255,0.04)" },
          border:   { color: "rgba(255,255,255,0.08)" },
        },
        y: {
          ticks:  { color: "#4b5563", font: { family: "monospace", size: 10 } },
          grid:   { color: "rgba(255,255,255,0.04)" },
          border: { color: "rgba(255,255,255,0.08)" },
          title:  { display: true, text: label, color: "#6b7280", font: { family: "monospace", size: 11 } },
        },
      },
    },
  });
}

// ── Update legend with last values + range ────────────────────────
function updateLegend(allRows) {
  const sensor  = document.getElementById("chart-sensor-select")?.value;
  const cfg     = SENSOR_CFG[sensor] || { decimals: 2, unit: "" };
  const legendEl = document.getElementById("chart-legend-dynamic");
  if (!legendEl) return;

  legendEl.innerHTML = BUCKET_IDS.map((bid, i) => {
    const rows   = allRows[i] || [];
    const latest = rows[0];   // rows come newest-first
    const color  = CHART_COLORS[bid].line;
    const validVals = rows.filter(r => !r.error && r.value != null).map(r => parseFloat(r.value));
    const val    = latest && !latest.error && latest.value != null
      ? `${parseFloat(latest.value).toFixed(cfg.decimals)} ${cfg.unit}`
      : "—";
    const ts = latest?.timestamp
      ? new Date(latest.timestamp).toLocaleTimeString([], {hour:"2-digit", minute:"2-digit"})
      : "";
    const minV = validVals.length ? Math.min(...validVals).toFixed(cfg.decimals) : null;
    const maxV = validVals.length ? Math.max(...validVals).toFixed(cfg.decimals) : null;
    const rangeHtml = (minV !== null && maxV !== null)
      ? `<span class="legend-range">▼${minV} ▲${maxV}</span>`
      : "";
    return `
      <div class="chart-legend-item" style="--c:${color}">
        <span class="legend-dot"></span>
        <span>${BUCKET_LABELS[bid]}</span>
        <span class="legend-val">${val}</span>
        ${ts ? `<span class="legend-ts">${ts}</span>` : ""}
        ${rangeHtml}
      </div>`;
  }).join("");
}

// ── Populate phase filter dropdown ────────────────────────────────
async function populatePhaseFilter() {
  const sel = document.getElementById("chart-phase-filter");
  if (!sel) return;
  try {
    const phases = await fetch("/api/trial/phases").then(r => r.json());
    const existing = sel.innerHTML;
    sel.innerHTML = `<option value="">All phases</option>` +
      phases.map(p =>
        `<option value="${p.id}">${p.phase_name}${p.crop_name ? ` (${p.crop_name})` : ""}</option>`
      ).join("");
  } catch { /* silent */ }
}

document.addEventListener("DOMContentLoaded", () => {
  populatePhaseFilter();
});

// ── Chart loading state ───────────────────────────────────────────
function setChartLoading(on) {
  const wrap = document.getElementById("chart-wrap");
  if (wrap) wrap.setAttribute("data-loading", on ? "1" : "0");
}

// ── Export CSV ───────────────────────────────────────────────────
function exportCSV() {
  if (!_chartData.sensor || !_chartData.datasets.length) {
    toast("Load a chart first", "warning");
    return;
  }
  const sensor = _chartData.sensor;
  const unit   = _chartData.unit;
  const rows   = {};
  _chartData.datasets.forEach((ds, i) => {
    const bid = BUCKET_IDS[i];
    (ds.data || []).forEach(pt => {
      const ts = new Date(pt.x).toISOString();
      if (!rows[ts]) rows[ts] = { timestamp: ts };
      rows[ts][BUCKET_LABELS[bid]] = pt.y;
    });
  });
  const headers = ["timestamp", ...BUCKET_IDS.map(b => BUCKET_LABELS[b])];
  const csvRows = [
    headers.join(","),
    ...Object.values(rows)
      .sort((a,b) => a.timestamp < b.timestamp ? -1 : 1)
      .map(r => headers.map(h => r[h] ?? "").join(",")),
  ];
  const n    = Object.keys(rows).length;
  const blob = new Blob([csvRows.join("\n")], { type: "text/csv" });
  const a    = document.createElement("a");
  a.href     = URL.createObjectURL(blob);
  a.download = `bucket-${sensor}-${new Date().toISOString().slice(0,10)}.csv`;
  a.click();
  toast(`Exported ${n} rows`, "success");
}
