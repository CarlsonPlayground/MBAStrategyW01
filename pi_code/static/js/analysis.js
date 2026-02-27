/* ═══════════════════════════════════════════════════════════════
   Backyard Bucket Trial — Analysis Tab
   ═══════════════════════════════════════════════════════════════
   Sections:
     1. Phase stats pivot table (mean ± stdev per sensor per phase)
     2. Phase comparison overlay chart (days-into-phase x-axis)
     3. Irrigation-by-phase summary table
   ═══════════════════════════════════════════════════════════════ */

/* ── State ────────────────────────────────────────────────────── */
let _statsData    = [];   // raw rows from /api/stats/by-phase
let _compareChart = null; // Chart.js comparison chart
let _irrPhaseData = [];   // rows from /api/irrigation/by-phase

// ── Init (called when tab is activated) ───────────────────────
async function initAnalysisTab() {
  await Promise.all([
    loadPhaseStats(),
    loadIrrigationByPhase(),
  ]);
  initCompareSelectors();
}

/* ═══════════════════════════════════════════════════════════════
   1. Phase Stats Pivot Table
   ═══════════════════════════════════════════════════════════════ */

async function loadPhaseStats() {
  const el = document.getElementById("stats-pivot-table");
  if (!el) return;

  el.innerHTML = "<p class='text-gray-500 text-sm text-center py-4'>Loading…</p>";

  let rows;
  try {
    const res = await fetch("/api/stats/by-phase");
    rows = await res.json();
  } catch {
    el.innerHTML = "<p class='text-red-400 text-sm text-center py-4'>Failed to load stats.</p>";
    return;
  }
  _statsData = rows;

  if (!rows.length) {
    el.innerHTML = "<p class='text-gray-600 text-sm text-center py-4'>No phase data yet.</p>";
    return;
  }

  // Collect unique sensor types and phases
  const sensorTypes = [...new Set(rows.map(r => r.sensor_type))].sort();
  const phases      = [];
  const seen        = new Set();
  for (const r of rows) {
    if (!seen.has(r.phase_id)) {
      seen.add(r.phase_id);
      phases.push({
        id: r.phase_id, name: r.phase_name,
        type: r.phase_type, crop: r.crop_name,
        start: r.start_time, end: r.end_time,
      });
    }
  }

  // Build lookup: phase_id → sensor_type → stats
  const lookup = {};
  for (const r of rows) {
    if (!lookup[r.phase_id]) lookup[r.phase_id] = {};
    lookup[r.phase_id][r.sensor_type] = r;
  }

  // Sensor config for display
  const sensorLabel = s => (typeof SENSOR_CFG !== "undefined" && SENSOR_CFG[s])
    ? `${SENSOR_CFG[s].label} (${SENSOR_CFG[s].unit})`
    : s;

  const formatVal = (r, field) => {
    if (!r || r[field] == null) return "—";
    const cfg = (typeof SENSOR_CFG !== "undefined" && SENSOR_CFG[r.sensor_type]) || {};
    const dec = cfg.decimals ?? 2;
    return parseFloat(r[field]).toFixed(dec);
  };

  // Coefficient of variation for colour-coding
  const cv = r => r && r.mean && r.stdev ? (r.stdev / Math.abs(r.mean)) : null;
  const cvClass = r => {
    const c = cv(r);
    if (c === null) return "";
    if (c < 0.05) return "stats-cv-low";
    if (c < 0.15) return "stats-cv-mid";
    return "stats-cv-high";
  };

  let html = `
    <div class="stats-pivot-wrap">
      <table class="stats-pivot">
        <thead>
          <tr>
            <th class="stats-ph-col">Phase</th>
            <th class="stats-ph-col">Type / Crop</th>
            <th class="stats-ph-col">Duration</th>
            ${sensorTypes.map(s => `<th>${sensorLabel(s)}</th>`).join("")}
          </tr>
        </thead>
        <tbody>`;

  for (const ph of phases) {
    const dur = ph.end
      ? formatDuration(new Date(ph.start), new Date(ph.end))
      : formatDuration(new Date(ph.start), new Date());
    const typeColor = (typeof PHASE_COLORS !== "undefined" && PHASE_COLORS[ph.type]) || "#6b7280";
    html += `
          <tr class="stats-phase-row">
            <td class="stats-phase-name" style="border-left:3px solid ${typeColor}">
              ${ph.name}
            </td>
            <td>
              <span class="phase-type-badge" style="--phase-color:${typeColor}">${ph.type}</span>
              ${ph.crop ? `<span class="text-xs text-green-400 ml-1">${ph.crop}</span>` : ""}
            </td>
            <td class="text-xs text-gray-500">${dur}</td>
            ${sensorTypes.map(s => {
              const r = (lookup[ph.id] || {})[s];
              const cls = cvClass(r);
              return `
                <td class="stats-cell ${cls}">
                  ${r ? `
                    <span class="stats-mean">${formatVal(r, "mean")}</span>
                    <span class="stats-pm">±</span>
                    <span class="stats-sd">${formatVal(r, "stdev")}</span>
                    <div class="stats-range">${formatVal(r,"min_val")} – ${formatVal(r,"max_val")}</div>
                    <div class="stats-n">n=${r.n}</div>
                  ` : "<span class='text-gray-600'>—</span>"}
                </td>`;
            }).join("")}
          </tr>`;
  }

  html += `</tbody></table></div>
    <p class="text-xs text-gray-600 mt-2">
      Values shown as mean ± stdev. Background:
      <span class="stats-cv-low px-1 rounded">low variance</span>
      <span class="stats-cv-mid px-1 rounded ml-1">medium</span>
      <span class="stats-cv-high px-1 rounded ml-1">high variance</span>
    </p>`;
  el.innerHTML = html;
}

/* ═══════════════════════════════════════════════════════════════
   2. Phase Comparison Overlay Chart
   ═══════════════════════════════════════════════════════════════ */

function initCompareSelectors() {
  // Populate phase selectors from _statsData
  const phases = [];
  const seen   = new Set();
  for (const r of _statsData) {
    if (!seen.has(r.phase_id)) {
      seen.add(r.phase_id);
      phases.push({ id: r.phase_id, name: r.phase_name, type: r.phase_type });
    }
  }

  ["compare-phase-a", "compare-phase-b"].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.innerHTML = `<option value="">— select —</option>` +
      phases.map(p => `<option value="${p.id}">${p.name} (${p.type})</option>`).join("");
  });
}

async function loadCompareChart() {
  const phaseA   = parseInt(document.getElementById("compare-phase-a")?.value);
  const phaseB   = parseInt(document.getElementById("compare-phase-b")?.value);
  const sensor   = document.getElementById("compare-sensor")?.value;
  const bucket   = document.getElementById("compare-bucket")?.value || "";
  const errorEl  = document.getElementById("compare-error");

  if (!phaseA || !phaseB || !sensor) {
    if (errorEl) errorEl.textContent = "Select both phases and a sensor.";
    return;
  }
  if (phaseA === phaseB) {
    if (errorEl) errorEl.textContent = "Select two different phases.";
    return;
  }
  if (errorEl) errorEl.textContent = "";

  const params = `sensor=${sensor}${bucket ? `&bucket=${bucket}` : ""}&limit=5000`;
  const [rowsA, rowsB] = await Promise.all([
    fetch(`/api/phases/${phaseA}/readings?${params}`).then(r => r.json()).catch(() => []),
    fetch(`/api/phases/${phaseB}/readings?${params}`).then(r => r.json()).catch(() => []),
  ]);

  // Decimate if many points
  const decimate = (rows, maxPts = 500) => {
    if (rows.length <= maxPts) return rows;
    const step = Math.ceil(rows.length / maxPts);
    return rows.filter((_, i) => i % step === 0);
  };

  const phaseALabel = _statsData.find(r => r.phase_id === phaseA)?.phase_name || `Phase ${phaseA}`;
  const phaseBLabel = _statsData.find(r => r.phase_id === phaseB)?.phase_name || `Phase ${phaseB}`;
  const cfg         = (typeof SENSOR_CFG !== "undefined" && SENSOR_CFG[sensor]) || { label: sensor, unit: "", decimals: 2 };

  const makeDataset = (rows, label, color) =>
    decimate(rows).map(r => ({
      x: parseFloat(r.hours_into_phase),
      y: parseFloat(r.value),
    }));

  const datasetsChart = [
    {
      label: phaseALabel,
      data: makeDataset(rowsA),
      borderColor: "#60a5fa",
      backgroundColor: "rgba(96,165,250,0.1)",
      pointRadius: rowsA.length > 200 ? 0 : 2,
      pointHoverRadius: 4,
      tension: 0.3,
      fill: true,
    },
    {
      label: phaseBLabel,
      data: makeDataset(rowsB),
      borderColor: "#34d399",
      backgroundColor: "rgba(52,211,153,0.1)",
      pointRadius: rowsB.length > 200 ? 0 : 2,
      pointHoverRadius: 4,
      tension: 0.3,
      fill: true,
    },
  ];

  const ctx = document.getElementById("compare-chart")?.getContext("2d");
  if (!ctx) return;

  if (_compareChart) {
    _compareChart.data.datasets = datasetsChart;
    _compareChart.options.scales.y.title.text = `${cfg.label} (${cfg.unit})`;
    _compareChart.update("none");
    return;
  }

  _compareChart = new Chart(ctx, {
    type: "line",
    data: { datasets: datasetsChart },
    options: {
      responsive:          true,
      maintainAspectRatio: true,
      animation:           { duration: 150 },
      interaction:         { mode: "index", intersect: false },
      plugins: {
        legend: {
          display: true,
          labels: { color: "#94a3b8", font: { family: "monospace", size: 11 } },
        },
        tooltip: {
          backgroundColor: "rgba(5,10,18,0.95)",
          borderColor:     "rgba(255,255,255,0.10)",
          borderWidth:     1,
          titleColor:      "#94a3b8",
          bodyColor:       "#e2e8f0",
          padding:         10,
          callbacks: {
            title: items => `${parseFloat(items[0].parsed.x).toFixed(1)}h into phase`,
            label: ctx  => {
              const v   = ctx.parsed.y;
              const dec = cfg.decimals ?? 2;
              return `  ${ctx.dataset.label}: ${parseFloat(v).toFixed(dec)} ${cfg.unit}`;
            },
          },
        },
      },
      scales: {
        x: {
          type: "linear",
          title: {
            display: true,
            text:    "Hours into phase",
            color:   "#6b7280",
            font:    { family: "monospace", size: 10 },
          },
          ticks: { color: "#4b5563", font: { family: "monospace", size: 10 } },
          grid:  { color: "rgba(255,255,255,0.04)" },
        },
        y: {
          title: {
            display: true,
            text:    `${cfg.label} (${cfg.unit})`,
            color:   "#6b7280",
            font:    { family: "monospace", size: 10 },
          },
          ticks: { color: "#4b5563", font: { family: "monospace", size: 10 } },
          grid:  { color: "rgba(255,255,255,0.04)" },
        },
      },
    },
  });
}

/* ═══════════════════════════════════════════════════════════════
   3. Irrigation by Phase
   ═══════════════════════════════════════════════════════════════ */

async function loadIrrigationByPhase() {
  const el = document.getElementById("irr-by-phase-table");
  if (!el) return;

  el.innerHTML = "<p class='text-gray-500 text-sm text-center py-4'>Loading…</p>";
  let rows;
  try {
    const res = await fetch("/api/irrigation/by-phase");
    rows = await res.json();
  } catch {
    el.innerHTML = "<p class='text-red-400 text-sm text-center py-4'>Failed to load.</p>";
    return;
  }
  _irrPhaseData = rows;

  if (!rows.length) {
    el.innerHTML = "<p class='text-gray-600 text-sm text-center py-4'>No irrigation data by phase yet.</p>";
    return;
  }

  const fmt = v => v == null ? "—" : parseFloat(v).toFixed(3);
  const fmtPct = v => v == null ? "—" : `${parseFloat(v).toFixed(1)}%`;
  const devClass = v => {
    if (v == null) return "";
    const a = Math.abs(v);
    if (a < 5)  return "text-green-400";
    if (a < 15) return "text-yellow-400";
    return "text-red-400";
  };

  let html = `
    <table class="irr-phase-table">
      <thead>
        <tr>
          <th>Phase</th>
          <th>Type / Crop</th>
          <th>Planned (in)</th>
          <th>Applied (in)</th>
          <th>Events</th>
          <th>Avg Deviation</th>
        </tr>
      </thead>
      <tbody>`;

  for (const r of rows) {
    const typeColor = (typeof PHASE_COLORS !== "undefined" && PHASE_COLORS[r.phase_type]) || "#6b7280";
    html += `
        <tr>
          <td style="border-left:3px solid ${typeColor};padding-left:8px">${r.phase_name}</td>
          <td>
            <span class="phase-type-badge" style="--phase-color:${typeColor}">${r.phase_type}</span>
            ${r.crop_name ? `<span class="text-xs text-green-400 ml-1">${r.crop_name}</span>` : ""}
          </td>
          <td class="font-mono text-right">${fmt(r.total_planned_inches)}</td>
          <td class="font-mono text-right">${fmt(r.total_actual_inches)}</td>
          <td class="font-mono text-right text-gray-400">${r.actual_count ?? 0}</td>
          <td class="font-mono text-right ${devClass(r.avg_deviation_pct)}">${fmtPct(r.avg_deviation_pct)}</td>
        </tr>`;
  }

  html += `</tbody></table>`;
  el.innerHTML = html;
}

// ── Helper (reuse from trial.js if available) ─────────────────
if (typeof formatDuration === "undefined") {
  function formatDuration(start, end) {
    const ms    = end - start;
    const hours = Math.floor(ms / 3600000);
    const days  = Math.floor(hours / 24);
    const remH  = hours % 24;
    if (days > 0) return `${days}d ${remH}h`;
    if (hours > 0) return `${hours}h`;
    return `${Math.floor(ms / 60000)}m`;
  }
}
