/* ═══════════════════════════════════════════════════════════════
   Backyard Bucket Trial — Historical Charts
   ═══════════════════════════════════════════════════════════════ */

Chart.register(ChartAnnotation);

const CHART_COLORS = {
  bucket1: { line: "#34d399", fill: "rgba(52,211,153,0.12)" },
  bucket2: { line: "#60a5fa", fill: "rgba(96,165,250,0.12)"  },
  bucket3: { line: "#f97316", fill: "rgba(249,115,22,0.12)"  },
};

// Alert threshold reference lines per sensor type
const THRESHOLD_LINES = {
  co2:           { value: null, label: "Alert threshold", color: "#ef4444" },
  soil_moisture: { value: null, label: "Low alert",       color: "#f59e0b" },
  temperature:   { value: null, label: "High alert",      color: "#ef4444" },
};

// Raw data cache for CSV export
let _chartData = { sensor: null, datasets: [] };
let mainChart  = null;

async function loadChart() {
  const sensor = document.getElementById("chart-sensor-select").value;
  const hours  = parseInt(document.getElementById("chart-hours-select").value);

  // Fetch all 3 buckets in parallel
  const fetches = BUCKET_IDS.map(bid =>
    fetch(`/api/readings?bucket=${bid}&sensor=${sensor}&hours=${hours}&limit=3000`)
      .then(r => r.json())
  );
  const [d1, d2, d3] = await Promise.all(fetches);

  const allRows = [d1, d2, d3];
  const cfg     = SENSOR_CFG[sensor] || { label: sensor, unit: "", decimals: 2 };
  const label   = `${cfg.label} (${cfg.unit})`;

  // Threshold annotation value
  const a = state?.alertSettings || {};
  const thresholdVal = sensor === "co2"           ? a.co2_high_ppm
                     : sensor === "soil_moisture" ? a.soil_moisture_low_percent
                     : sensor === "temperature"   ? a.temperature_high_c
                     : null;

  // Build datasets (rows come newest-first, reverse for time order)
  const datasets = allRows.map((rows, i) => {
    const bid    = BUCKET_IDS[i];
    const colors = CHART_COLORS[bid];
    const points = [...rows].reverse()
      .filter(r => !r.error)
      .map(r => ({ x: new Date(r.timestamp), y: r.value }));

    return {
      label:            BUCKET_LABELS[bid],
      data:             points,
      borderColor:      colors.line,
      backgroundColor:  colors.fill,
      fill:             true,
      tension:          0.3,
      pointRadius:      points.length > 300 ? 0 : 2.5,
      pointHoverRadius: 5,
      pointBackgroundColor: colors.line,
      borderWidth:      2,
      spanGaps:         true,
    };
  });

  _chartData = { sensor, datasets, unit: cfg.unit };

  // Build annotations
  const annotations = {};
  if (thresholdVal != null) {
    annotations.threshold = {
      type:        "line",
      yMin:        thresholdVal,
      yMax:        thresholdVal,
      borderColor: sensor === "soil_moisture" ? "#f59e0b" : "#ef4444",
      borderWidth: 1.5,
      borderDash:  [6, 4],
      label: {
        display:    true,
        content:    `Alert: ${thresholdVal} ${cfg.unit}`,
        color:      "#9ca3af",
        font:       { size: 10, family: "monospace" },
        position:   "end",
        backgroundColor: "rgba(7,12,22,0.8)",
        padding:    4,
        borderRadius: 4,
      },
    };
  }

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
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },   // using custom legend in HTML
        annotation: { annotations },
        tooltip: {
          backgroundColor:  "rgba(5,10,18,0.95)",
          borderColor:      "rgba(255,255,255,0.1)",
          borderWidth:      1,
          titleColor:       "#94a3b8",
          bodyColor:        "#e2e8f0",
          padding:          10,
          titleFont:        { family: "monospace", size: 11 },
          bodyFont:         { family: "monospace", size: 12 },
          callbacks: {
            title: items => {
              const d = new Date(items[0].parsed.x);
              return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
            },
            label: ctx => {
              const v = ctx.parsed.y;
              if (v === null) return null;
              const u = (_chartData.unit || "");
              return `  ${ctx.dataset.label}: ${parseFloat(v).toFixed(2)} ${u}`;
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

// ── Export CSV ──────────────────────────────────────────────────
function exportCSV() {
  if (!_chartData.sensor || !_chartData.datasets.length) {
    toast("Load a chart first", "warning");
    return;
  }
  const sensor = _chartData.sensor;
  const unit   = _chartData.unit;

  // Merge all points into one table, keyed by timestamp rounded to nearest second
  const rows = {};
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
    ...Object.values(rows).sort((a,b) => a.timestamp < b.timestamp ? -1 : 1).map(r =>
      headers.map(h => r[h] ?? "").join(",")
    ),
  ];
  const blob = new Blob([csvRows.join("\n")], { type: "text/csv" });
  const a    = document.createElement("a");
  a.href     = URL.createObjectURL(blob);
  a.download = `bucket-trial-${sensor}-${new Date().toISOString().slice(0,10)}.csv`;
  a.click();
  toast(`Exported ${Object.keys(rows).length} rows`, "success");
}
