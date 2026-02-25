/* ── Charts tab — historical time-series ───────────────────── */

let mainChart = null;

const CHART_COLORS = {
  bucket1: { border: "#4ade80", bg: "rgba(74,222,128,0.15)" },
  bucket2: { border: "#60a5fa", bg: "rgba(96,165,250,0.15)" },
  bucket3: { border: "#fb923c", bg: "rgba(251,146,60,0.15)"  },
};

async function loadChart() {
  const sensor = document.getElementById("chart-sensor-select").value;
  const hours  = parseInt(document.getElementById("chart-hours-select").value);

  // Fetch data for all 3 buckets in parallel
  const [d1, d2, d3] = await Promise.all(
    BUCKET_IDS.map(bid =>
      fetch(`/api/readings?bucket=${bid}&sensor=${sensor}&hours=${hours}&limit=2000`)
        .then(r => r.json())
    )
  );

  const datasets = [d1, d2, d3].map((rows, i) => {
    const bid    = BUCKET_IDS[i];
    const colors = CHART_COLORS[bid];
    // rows are newest-first from DB, reverse for charting
    const points = [...rows].reverse().map(r => ({
      x: new Date(r.timestamp),
      y: r.error ? null : r.value,
    }));
    return {
      label:           BUCKET_LABELS[bid],
      data:            points,
      borderColor:     colors.border,
      backgroundColor: colors.bg,
      fill:            false,
      tension:         0.2,
      pointRadius:     points.length > 200 ? 0 : 2,
      spanGaps:        true,
    };
  });

  const meta  = SENSOR_META[sensor] || { label: sensor, unit: "" };
  const label = `${meta.label} (${meta.unit})`;

  if (mainChart) {
    mainChart.data.datasets = datasets;
    mainChart.options.scales.y.title.text = label;
    mainChart.update("none");
    return;
  }

  const ctx = document.getElementById("main-chart").getContext("2d");
  mainChart = new Chart(ctx, {
    type: "line",
    data: { datasets },
    options: {
      responsive: true,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: {
          labels: { color: "#d1d5db" },
        },
        tooltip: {
          backgroundColor: "#1f2937",
          borderColor: "#374151",
          borderWidth: 1,
          titleColor: "#f9fafb",
          bodyColor: "#d1d5db",
          callbacks: {
            label: ctx => {
              const v = ctx.parsed.y;
              if (v === null) return `${ctx.dataset.label}: no data`;
              const u = (SENSOR_META[sensor] || {}).unit || "";
              return `${ctx.dataset.label}: ${v.toFixed(2)} ${u}`;
            },
          },
        },
      },
      scales: {
        x: {
          type: "time",
          time: { tooltipFormat: "MMM d, HH:mm" },
          ticks:  { color: "#6b7280", maxTicksLimit: 10 },
          grid:   { color: "#1f2937" },
        },
        y: {
          ticks:  { color: "#6b7280" },
          grid:   { color: "#1f2937" },
          title:  { display: true, text: label, color: "#9ca3af" },
        },
      },
    },
  });
}
