/* ── Backyard Bucket Trial — Dashboard JS ──────────────────── */

const BUCKET_IDS    = ["bucket1", "bucket2", "bucket3"];
const BUCKET_LABELS = { bucket1: "Bucket 1", bucket2: "Bucket 2", bucket3: "Bucket 3" };
const BUCKET_COLORS = { bucket1: "#4ade80", bucket2: "#60a5fa", bucket3: "#fb923c" };

// Sensor display configuration: unit, normal range, label
const SENSOR_META = {
  co2:              { label: "CO₂",           unit: "ppm",  min: 300,  max: 2000, decimals: 0 },
  soil_moisture:    { label: "Soil Moisture",  unit: "%",    min: 0,    max: 100,  decimals: 1 },
  temperature:      { label: "Temperature",    unit: "°C",   min: -10,  max: 50,   decimals: 1 },
  humidity:         { label: "Humidity",       unit: "%",    min: 0,    max: 100,  decimals: 1 },
  water_quality_orp:{ label: "ORP (Chlorine)", unit: "mV",   min: 0,    max: 1000, decimals: 0 },
  ph:               { label: "pH",             unit: "pH",   min: 0,    max: 14,   decimals: 2 },
};

// State
const state = {
  piStatus: {},           // bucket_id → {online, node_name, sensors, ...}
  latestReadings: {},     // bucket_id → {sensor_type → reading}
  pumpRunning: false,
};

// ── Socket.IO ──────────────────────────────────────────────
const socket = io();

socket.on("connect", () => {
  document.getElementById("connection-badge").textContent = "Live";
  document.getElementById("connection-badge").className =
    "px-2 py-1 rounded bg-green-800 text-green-200";
  loadLatestReadings();
  loadSettings();
});

socket.on("disconnect", () => {
  document.getElementById("connection-badge").textContent = "Disconnected";
  document.getElementById("connection-badge").className =
    "px-2 py-1 rounded bg-red-800 text-red-200";
});

socket.on("sensor_reading", (data) => {
  const bid = data.bucket_id;
  const st  = data.sensor_type;
  if (!state.latestReadings[bid]) state.latestReadings[bid] = {};
  state.latestReadings[bid][st] = data;
  updateSensorCard(bid, st, data);
  document.getElementById("last-update-time").textContent =
    "Updated " + new Date().toLocaleTimeString();
});

socket.on("pi_status", (data) => {
  const bid = data.bucket_id;
  state.piStatus[bid] = data;
  updateBucketHeader(bid, data);
  if (!data.online) {
    toast(`${BUCKET_LABELS[bid] || bid} Pi is OFFLINE`, "warning");
  }
});

socket.on("pump_event", (data) => {
  const status = data.status || "";
  if (status === "all_started" || status === "running") {
    document.getElementById("pump-status").innerHTML =
      '<span class="pump-running">● Pumps running…</span>';
    state.pumpRunning = true;
  } else if (status === "stopped") {
    document.getElementById("pump-status").textContent = "Pumps idle";
    state.pumpRunning = false;
  }
});

// ── Build initial bucket grid ───────────────────────────────
function buildBucketGrid() {
  const grid = document.getElementById("bucket-grid");
  grid.innerHTML = "";
  BUCKET_IDS.forEach(bid => {
    const col = document.createElement("div");
    col.className = "bg-gray-900 border border-gray-700 rounded-xl overflow-hidden";
    col.innerHTML = `
      <div id="header-${bid}" class="p-3 border-b border-gray-700 flex items-center justify-between"
           style="border-left: 4px solid ${BUCKET_COLORS[bid]}">
        <span class="font-bold" style="color:${BUCKET_COLORS[bid]}">${BUCKET_LABELS[bid]}</span>
        <span id="status-${bid}" class="status-badge waiting">Waiting</span>
      </div>
      <div id="sensors-${bid}" class="p-3 grid grid-cols-2 gap-2">
        <p class="col-span-2 text-gray-600 text-sm text-center py-4">Waiting for data…</p>
      </div>
      <div id="pump-indicator-${bid}" class="px-3 pb-3 text-xs text-gray-600"></div>
    `;
    grid.appendChild(col);
  });
}

function updateBucketHeader(bid, data) {
  const badge = document.getElementById(`status-${bid}`);
  if (!badge) return;
  if (data.online) {
    badge.textContent = "Online";
    badge.className = "status-badge online";
  } else {
    badge.textContent = "Offline";
    badge.className = "status-badge offline";
  }
  const ind = document.getElementById(`pump-indicator-${bid}`);
  if (ind) {
    ind.textContent = data.pump_running ? "● Pump running" : "";
    ind.className = data.pump_running
      ? "px-3 pb-3 text-xs pump-running"
      : "px-3 pb-3 text-xs text-gray-600";
  }
}

function updateSensorCard(bid, sensorType, data) {
  const container = document.getElementById(`sensors-${bid}`);
  if (!container) return;

  // Remove "waiting" placeholder
  const placeholder = container.querySelector("p");
  if (placeholder) placeholder.remove();

  const cardId = `card-${bid}-${sensorType}`;
  let card = document.getElementById(cardId);
  if (!card) {
    card = document.createElement("div");
    card.id = cardId;
    card.className = "sensor-card";
    container.appendChild(card);
  }

  const meta = SENSOR_META[sensorType] || { label: sensorType, unit: "", decimals: 2 };
  const isError = !!data.error;
  const value   = isError ? "ERR" : formatValue(data.value, meta.decimals);
  const isAlert = !isError && isOutOfRange(data.value, sensorType);

  card.className = `sensor-card ${isError ? "error" : isAlert ? "alert" : ""}`;
  card.innerHTML = `
    <div class="label">${meta.label}</div>
    <div class="value" style="color:${isError ? '#ef4444' : isAlert ? '#f59e0b' : '#f9fafb'}">${value}</div>
    <div class="unit">${isError ? data.error : meta.unit}</div>
  `;
}

function formatValue(v, decimals) {
  if (v === null || v === undefined) return "—";
  return parseFloat(v).toFixed(decimals ?? 2);
}

function isOutOfRange(value, sensorType) {
  // Pulled from user-editable alert thresholds stored in settings
  const alertSettings = window._alertSettings || {};
  const v = parseFloat(value);
  if (sensorType === "co2")           return v > (alertSettings.co2_high_ppm ?? 2000);
  if (sensorType === "soil_moisture") return v < (alertSettings.soil_moisture_low_percent ?? 20);
  if (sensorType === "temperature")   return v > (alertSettings.temperature_high_c ?? 40);
  return false;
}

// ── Load latest readings from REST API ─────────────────────
async function loadLatestReadings() {
  const res  = await fetch("/api/latest");
  const rows = await res.json();
  rows.forEach(r => {
    if (!state.latestReadings[r.bucket_id]) state.latestReadings[r.bucket_id] = {};
    state.latestReadings[r.bucket_id][r.sensor_type] = r;
    updateSensorCard(r.bucket_id, r.sensor_type, r);
  });
  // Load Pi statuses too
  const sres = await fetch("/api/status");
  const statuses = await sres.json();
  Object.entries(statuses).forEach(([bid, s]) => {
    state.piStatus[bid] = s;
    updateBucketHeader(bid, { ...s, bucket_id: bid });
  });
}

// ── Pump control ────────────────────────────────────────────
async function triggerPumps() {
  const duration = parseInt(document.getElementById("pump-duration").value) || 30;
  if (!confirm(`Irrigate all 3 buckets for ${duration} seconds?`)) return;
  const res = await fetch("/api/pump/trigger", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ duration_seconds: duration }),
  });
  const data = await res.json();
  if (data.status === "ok") {
    toast(`Pumps started for ${duration}s`, "success");
  } else {
    toast("Pump command failed", "error");
  }
}

async function stopPumps() {
  await fetch("/api/pump/stop", { method: "POST" });
  toast("Emergency stop sent", "warning");
}

// ── Sampling interval ───────────────────────────────────────
async function setInterval_() {
  const seconds = parseInt(document.getElementById("interval-input").value) || 60;
  const res = await fetch("/api/interval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ interval_seconds: seconds }),
  });
  const data = await res.json();
  toast(`Sampling interval set to ${seconds}s`, data.status === "ok" ? "success" : "error");
}

// ── Google Sheets sync ──────────────────────────────────────
async function syncSheets() {
  toast("Syncing to Google Sheets…", "");
  const res  = await fetch("/api/sync", { method: "POST" });
  const data = await res.json();
  if (data.status === "ok") {
    toast("Synced to Google Sheets", "success");
  } else if (data.status === "disabled") {
    toast("Add your Sheets URL in Settings first", "warning");
  } else {
    toast("Sync failed: " + (data.message || ""), "error");
  }
}

// ── Settings ────────────────────────────────────────────────
async function loadSettings() {
  const res  = await fetch("/api/settings");
  const data = await res.json();

  if (data.sheets_webhook_url !== undefined)
    document.getElementById("setting-sheets-url").value = data.sheets_webhook_url || "";
  if (data.ntfy_topic !== undefined)
    document.getElementById("setting-ntfy-topic").value = data.ntfy_topic || "";

  const irr = data.irrigation || {};
  document.getElementById("setting-irrigation-enabled").checked  = !!irr.enabled;
  document.getElementById("setting-irrigation-schedule").value   = irr.schedule || "0 7,18 * * *";
  document.getElementById("setting-irrigation-duration").value   = irr.duration_seconds || 30;

  const alerts = data.alerts || {};
  document.getElementById("alert-co2-high").value  = alerts.co2_high_ppm ?? 2000;
  document.getElementById("alert-soil-low").value  = alerts.soil_moisture_low_percent ?? 20;
  document.getElementById("alert-temp-high").value = alerts.temperature_high_c ?? 40;

  // Cache alert thresholds for in-browser range checks
  window._alertSettings = alerts;
}

async function saveSettings() {
  const payload = {
    sheets_webhook_url: document.getElementById("setting-sheets-url").value,
    ntfy_topic:         document.getElementById("setting-ntfy-topic").value,
    irrigation: {
      enabled:          document.getElementById("setting-irrigation-enabled").checked,
      schedule:         document.getElementById("setting-irrigation-schedule").value,
      duration_seconds: parseInt(document.getElementById("setting-irrigation-duration").value) || 30,
    },
    alerts: {
      co2_high_ppm:               parseInt(document.getElementById("alert-co2-high").value) || 2000,
      soil_moisture_low_percent:  parseInt(document.getElementById("alert-soil-low").value) || 20,
      temperature_high_c:         parseInt(document.getElementById("alert-temp-high").value) || 40,
    },
  };
  window._alertSettings = payload.alerts;

  const res  = await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  const msg  = document.getElementById("settings-status");
  if (data.status === "ok") {
    msg.textContent = "Saved!";
    msg.className = "text-center text-sm text-green-400";
    toast("Settings saved", "success");
  } else {
    msg.textContent = "Save failed";
    msg.className = "text-center text-sm text-red-400";
  }
  setTimeout(() => { msg.textContent = ""; }, 3000);
}

// ── Events tab ──────────────────────────────────────────────
async function loadEvents() {
  const res  = await fetch("/api/events");
  const rows = await res.json();
  const container = document.getElementById("events-list");
  if (!rows.length) {
    container.innerHTML = "<p class='p-4 text-gray-500'>No events yet.</p>";
    return;
  }
  container.innerHTML = rows.map(e => `
    <div class="flex items-start gap-3 px-4 py-2 hover:bg-gray-800 transition">
      <span class="text-gray-500 shrink-0 w-40 text-xs pt-0.5">${new Date(e.timestamp).toLocaleString()}</span>
      <span class="px-2 py-0.5 text-xs rounded ${eventBadgeClass(e.event_type)}">${e.event_type}</span>
      <span class="text-gray-300 text-xs">${e.description || ""}</span>
      ${e.bucket_id ? `<span class="ml-auto text-xs text-gray-600 shrink-0">${e.bucket_id}</span>` : ""}
    </div>
  `).join("");
}

function eventBadgeClass(type) {
  if (type === "alert") return "bg-yellow-900 text-yellow-300";
  if (type === "pump")  return "bg-blue-900 text-blue-300";
  return "bg-gray-800 text-gray-400";
}

// ── Tab navigation ──────────────────────────────────────────
function showTab(name) {
  ["dashboard", "charts", "settings", "events"].forEach(t => {
    document.getElementById(`tab-${t}`).classList.toggle("hidden", t !== name);
    document.getElementById(`nav-${t}`).classList.toggle("active", t === name);
  });
  if (name === "events") loadEvents();
  if (name === "charts")  loadChart();
}

// ── Toast notifications ─────────────────────────────────────
function toast(msg, type = "") {
  let container = document.getElementById("toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "toast-container";
    document.body.appendChild(container);
  }
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

// ── Init ────────────────────────────────────────────────────
buildBucketGrid();
