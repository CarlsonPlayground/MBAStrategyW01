/* ═══════════════════════════════════════════════════════════════
   Backyard Bucket Trial — Dashboard
   ═══════════════════════════════════════════════════════════════ */

// ── Sensor configuration ────────────────────────────────────────
const SENSOR_CFG = {
  co2:              { label: "CO₂",         unit: "ppm",  icon: "💨", color: "#818cf8", decimals: 0,  min: 300,  max: 2000, hasFill: false, hasPhScale: false },
  soil_moisture:    { label: "Soil",         unit: "%",    icon: "🌱", color: "#86efac", decimals: 1,  min: 0,    max: 100,  hasFill: true,  hasPhScale: false },
  temperature:      { label: "Temperature",  unit: "°C",   icon: "🌡", color: "#fbbf24", decimals: 1,  min: 0,    max: 60,   hasFill: false, hasPhScale: false },
  humidity:         { label: "Humidity",     unit: "%",    icon: "💧", color: "#38bdf8", decimals: 1,  min: 0,    max: 100,  hasFill: true,  hasPhScale: false },
  water_quality_orp:{ label: "ORP/Chlorine", unit: "mV",   icon: "⚗",  color: "#e879f9", decimals: 0,  min: 0,    max: 1000, hasFill: false, hasPhScale: false },
  ph:               { label: "pH",           unit: "pH",   icon: "🧪", color: "#2dd4bf", decimals: 2,  min: 0,    max: 14,   hasFill: false, hasPhScale: true  },
};

const BUCKET_IDS    = ["bucket1", "bucket2", "bucket3"];
const BUCKET_LABELS = { bucket1: "Bucket 1", bucket2: "Bucket 2", bucket3: "Bucket 3" };
const BUCKET_COLORS = { bucket1: "#34d399",  bucket2: "#60a5fa",  bucket3: "#f97316"  };

// ── State ───────────────────────────────────────────────────────
const state = {
  piStatus:   {},   // bucket_id → {online, node_name, ...}
  latest:     {},   // bucket_id → {sensor_type → reading}
  sparkBufs:  {},   // bucket_id → {sensor_type → number[]}
  alertSettings: { co2_high_ppm: 2000, soil_moisture_low_percent: 20, temperature_high_c: 40 },
};

function pushSpark(bucketId, sensorType, value) {
  if (!state.sparkBufs[bucketId])              state.sparkBufs[bucketId] = {};
  if (!state.sparkBufs[bucketId][sensorType])  state.sparkBufs[bucketId][sensorType] = [];
  const buf = state.sparkBufs[bucketId][sensorType];
  buf.push(parseFloat(value));
  if (buf.length > 40) buf.shift();
}

// ── Socket.IO ───────────────────────────────────────────────────
const socket = io();

socket.on("connect", () => {
  document.getElementById("connection-badge").textContent = "● Live";
  document.getElementById("connection-badge").className = "conn-badge conn-live";
  loadLatestReadings();
  loadSettings();
});

socket.on("disconnect", () => {
  document.getElementById("connection-badge").textContent = "✕ Disconnected";
  document.getElementById("connection-badge").className = "conn-badge conn-lost";
});

socket.on("sensor_reading", (data) => {
  if (!data.bucket_id || !data.sensor_type) return;
  if (!state.latest[data.bucket_id]) state.latest[data.bucket_id] = {};
  state.latest[data.bucket_id][data.sensor_type] = data;

  if (!data.error && data.value != null) pushSpark(data.bucket_id, data.sensor_type, data.value);

  updateSensorCard(data.bucket_id, data.sensor_type);
  updateDeltaBadges(data.sensor_type);

  const now = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  document.getElementById("last-update-time").textContent = now;
});

socket.on("pi_status", (data) => {
  const bid = data.bucket_id;
  state.piStatus[bid] = data;
  updatePiStatusUI(bid, data.online, data.node_name, data.pump_running);
  if (!data.online) toast(`${BUCKET_LABELS[bid] || bid} Pi appears OFFLINE`, "warning");
});

socket.on("health_status", (data) => {
  const badge = document.getElementById("health-badge");
  if (!badge) return;
  if (data.ok) {
    badge.textContent = "● Healthy";
    badge.className   = "conn-badge conn-live";
  } else {
    badge.textContent = `⚠ ${data.issues?.length || 1} issue${data.issues?.length !== 1 ? "s" : ""}`;
    badge.className   = "conn-badge conn-warn";
    if (data.issues?.length) toast(data.issues[0], "warning");
  }
});

socket.on("pump_event", (data) => {
  const running = data.status === "all_started" || data.status === "running";
  const stopped = data.status === "stopped";
  const el = document.getElementById("pump-status-bar");
  const dot = document.querySelector(".pump-dot");

  if (running) {
    el.innerHTML = '<span style="color:#4ade80;animation:pump-pulse 1s infinite">● Pumps running…</span>';
    if (dot) { dot.classList.add("running"); }
    document.getElementById("strip-pump-label").textContent = "Pumps running";
  } else if (stopped) {
    el.textContent = "";
    if (dot) dot.classList.remove("running");
    document.getElementById("strip-pump-label").textContent = "Pumps idle";
  }
  // Update all bucket pump indicators
  BUCKET_IDS.forEach(bid => {
    const ind = document.getElementById(`pump-ind-${bid}`);
    if (ind) {
      ind.textContent = running ? "● Pump running" : "";
      ind.className = `bucket-pump-indicator ${running ? "running" : ""}`;
    }
  });
});

// ── Build bucket grid ───────────────────────────────────────────
function buildBucketGrid() {
  const grid = document.getElementById("bucket-grid");
  grid.innerHTML = "";
  BUCKET_IDS.forEach(bid => {
    const col = document.createElement("div");
    col.className = "bucket-col";
    col.id = `col-${bid}`;
    col.style.setProperty("--accent", BUCKET_COLORS[bid]);
    col.innerHTML = `
      <div class="bucket-header" style="--accent:${BUCKET_COLORS[bid]}">
        <div class="bucket-header-left">
          <div class="bucket-name">${BUCKET_LABELS[bid]}</div>
          <div class="bucket-subname" id="subname-${bid}">Waiting for Pi…</div>
        </div>
        <div class="bucket-header-right">
          <span id="status-badge-${bid}" class="bucket-status-badge badge-waiting">Waiting</span>
          <span id="pump-ind-${bid}" class="bucket-pump-indicator"></span>
        </div>
      </div>
      <div class="sensor-cards-grid" id="cards-${bid}">
        <div style="color:#4b5563;font-size:0.78rem;text-align:center;padding:24px 0">
          Waiting for data from this Pi…
        </div>
      </div>
    `;
    grid.appendChild(col);
  });
}

// ── Pi status UI update ─────────────────────────────────────────
function updatePiStatusUI(bid, online, nodeName, pumpRunning) {
  const badge  = document.getElementById(`status-badge-${bid}`);
  const strip  = document.getElementById(`strip-${bid}`);
  const subname = document.getElementById(`subname-${bid}`);

  if (badge) {
    badge.textContent = online ? "Online" : "Offline";
    badge.className   = `bucket-status-badge ${online ? "badge-online" : "badge-offline"}`;
  }
  if (subname && nodeName) subname.textContent = nodeName;

  if (strip) {
    const dot = strip.querySelector(".dot");
    if (dot) {
      dot.className = `dot ${online ? "dot-online" : "dot-offline"}`;
    }
    strip.className = `pi-indicator ${online ? "online" : "offline"}`;
  }
}

// ── Sensor card ─────────────────────────────────────────────────
function updateSensorCard(bucketId, sensorType) {
  const reading = state.latest[bucketId]?.[sensorType];
  if (!reading) return;

  const cardId  = `card-${bucketId}-${sensorType}`;
  let card = document.getElementById(cardId);

  // First time: clear the placeholder and create card
  const container = document.getElementById(`cards-${bucketId}`);
  if (!container) return;
  const placeholder = container.querySelector("div:not(.sensor-card)");
  if (placeholder) placeholder.remove();

  if (!card) {
    card = document.createElement("div");
    card.id = cardId;
    card.dataset.bucket = bucketId;
    card.dataset.sensor = sensorType;
    container.appendChild(card);
  }

  const cfg     = SENSOR_CFG[sensorType] || { label: sensorType, unit: "", icon: "📡", color: "#6b7280", decimals: 2, hasFill: false, hasPhScale: false };
  const isError = !!reading.error;
  let value     = isError ? null : parseFloat(reading.value);
  // Clamp pH to physical range
  if (!isError && sensorType === "ph" && value !== null)
    value = Math.max(0, Math.min(14, value));
  const status  = isError ? "error" : getStatus(value, sensorType);
  const trend   = getTrend(state.sparkBufs[bucketId]?.[sensorType] || []);
  const age     = getAge(reading.timestamp);
  const stale   = getStaleness(reading.timestamp);
  const tsTitle = reading.timestamp ? new Date(reading.timestamp).toLocaleString() : "No data";
  const spark   = buildSparkline(state.sparkBufs[bucketId]?.[sensorType] || [], cfg.color);

  let visualEl = "";
  if (!isError && value != null) {
    if (cfg.hasPhScale) {
      const pct = (value / 14) * 100;
      visualEl = `<div class="ph-scale-wrap"><div class="ph-cursor" style="left:${pct.toFixed(1)}%"></div></div>`;
    } else if (cfg.hasFill) {
      const pct = Math.max(0, Math.min(100, ((value - cfg.min) / (cfg.max - cfg.min)) * 100));
      const fillColor = getFillColor(value, sensorType);
      visualEl = `<div class="fill-bar-wrap"><div class="fill-bar-track" style="width:${pct.toFixed(1)}%;--fill-color:${fillColor};--fill-color2:${fillColor}cc"></div></div>`;
    }
  }

  const buf24h    = state.sparkBufs[bucketId]?.[sensorType] || [];
  const minVal    = buf24h.length ? Math.min(...buf24h) : null;
  const maxVal    = buf24h.length ? Math.max(...buf24h) : null;
  const minMaxHtml = (!isError && minVal !== null && maxVal !== null)
    ? `<div class="card-minmax">
         <span class="minmax-low">▼ ${minVal.toFixed(cfg.decimals)}</span>
         <span class="minmax-high">▲ ${maxVal.toFixed(cfg.decimals)} ${cfg.unit}</span>
       </div>`
    : "";

  const valueDisplay = isError
    ? `<span class="value-number value-error">ERR</span><span class="value-unit">${reading.error?.slice(0,28) || "sensor error"}</span>`
    : `<span class="value-number" style="color:${getValueColor(value, sensorType)}">${value.toFixed(cfg.decimals)}</span><span class="value-unit">${cfg.unit}</span>`;

  const trendBadge = trend === "up"
    ? `<span class="trend-badge trend-up">↑</span>`
    : trend === "down"
    ? `<span class="trend-badge trend-down">↓</span>`
    : `<span class="trend-badge trend-stable">—</span>`;

  card.className = `sensor-card ${status === "warn" ? "warn" : status === "alert" ? "alert" : ""} ${stale}`;
  card.style.setProperty("--accent", cfg.color);
  card.innerHTML = `
    <div class="card-top-row">
      <span class="sensor-icon">${cfg.icon}</span>
      <span class="sensor-label">${cfg.label}</span>
      ${trendBadge}
      <span class="age-badge ${stale}" title="${tsTitle}">${age}</span>
    </div>
    <div class="card-value-row">${valueDisplay}</div>
    <div class="delta-badge" id="delta-${bucketId}-${sensorType}"></div>
    ${visualEl}
    <div class="sparkline-wrap">${spark}</div>
    ${minMaxHtml}
  `;

  // Flash animation on update
  card.classList.add("flash");
  setTimeout(() => card.classList.remove("flash"), 400);
}

// ── Delta badges (vs average of all 3 buckets) ─────────────────
function updateDeltaBadges(sensorType) {
  // Collect the current value for each bucket
  const vals = BUCKET_IDS.map(bid => {
    const r = state.latest[bid]?.[sensorType];
    return r && !r.error ? parseFloat(r.value) : null;
  }).filter(v => v !== null);

  if (vals.length < 2) return;
  const avg = vals.reduce((a,b) => a+b, 0) / vals.length;
  const cfg = SENSOR_CFG[sensorType];

  BUCKET_IDS.forEach(bid => {
    const el = document.getElementById(`delta-${bid}-${sensorType}`);
    if (!el) return;
    const r = state.latest[bid]?.[sensorType];
    if (!r || r.error) return;
    const v    = parseFloat(r.value);
    const diff = v - avg;
    const pct  = avg !== 0 ? (Math.abs(diff) / Math.abs(avg)) * 100 : 0;

    if (pct < 1) {
      el.textContent = "≈ avg";
      el.className = "delta-badge";
    } else {
      const sign  = diff > 0 ? "+" : "";
      const unit  = cfg?.unit ?? "";
      el.textContent = `${sign}${diff.toFixed(cfg?.decimals ?? 1)}${unit} vs avg`;
      el.className   = `delta-badge ${diff > 0 ? "delta-above" : "delta-below"}`;
    }
  });
}

// ── Helpers ─────────────────────────────────────────────────────
function getStatus(value, sensorType) {
  if (value === null) return "error";
  const a = state.alertSettings;
  if (sensorType === "co2"           && value > a.co2_high_ppm)               return "alert";
  if (sensorType === "soil_moisture" && value < a.soil_moisture_low_percent)   return "warn";
  if (sensorType === "soil_moisture" && value > 90)                            return "warn";   // waterlogged
  if (sensorType === "temperature"   && value > a.temperature_high_c)          return "alert";
  if (sensorType === "ph"            && (value < 4.5 || value > 8.5))          return "alert";
  if (sensorType === "ph"            && (value < 5.5 || value > 7.5))          return "warn";
  return "ok";
}

function getValueColor(value, sensorType) {
  const s = getStatus(value, sensorType);
  return s === "alert" ? "#f87171" : s === "warn" ? "#fbbf24" : "#f8fafc";
}

function getFillColor(value, sensorType) {
  const s = getStatus(value, sensorType);
  if (s === "alert") return "#ef4444";
  if (s === "warn")  return "#f59e0b";
  // For soil moisture: blue → green based on how wet
  if (sensorType === "soil_moisture") {
    const pct = Math.max(0, Math.min(100, value));
    return pct > 60 ? "#38bdf8" : pct > 30 ? "#86efac" : "#f59e0b";
  }
  return "#22c55e";
}

function getTrend(values) {
  if (!values || values.length < 4) return "stable";
  const recent = values.slice(-3);
  const older  = values.slice(-6, -3);
  if (older.length < 2) return "stable";
  const recentAvg = recent.reduce((a,b) => a+b, 0) / recent.length;
  const olderAvg  = older.reduce((a,b) => a+b, 0) / older.length;
  const pctChange = Math.abs(recentAvg - olderAvg) / (Math.abs(olderAvg) || 1);
  if (pctChange < 0.015) return "stable";
  return recentAvg > olderAvg ? "up" : "down";
}

function getAge(ts) {
  if (!ts) return "never";
  const secs = Math.floor((Date.now() - new Date(ts).getTime()) / 1000);
  if (secs < 10)   return "just now";
  if (secs < 60)   return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs/60)}m ago`;
  return `${Math.floor(secs/3600)}h ago`;
}

function getStaleness(ts) {
  // Returns: "" | "stale-warn" | "stale-old"
  if (!ts) return "stale-old";
  const mins = (Date.now() - new Date(ts).getTime()) / 60000;
  if (mins > 30) return "stale-old";
  if (mins > 5)  return "stale-warn";
  return "";
}

// ── SVG Sparkline ───────────────────────────────────────────────
function buildSparkline(values, color) {
  const clean = (values || []).filter(v => v != null && !isNaN(v));
  if (clean.length < 3) {
    return `<svg width="100%" height="28"><line x1="0" y1="14" x2="100%" y2="14" stroke="${color}" stroke-width="1" stroke-dasharray="3,3" stroke-opacity="0.3"/></svg>`;
  }
  const W = 200, H = 28, PAD = 3;
  const min = Math.min(...clean);
  const max = Math.max(...clean);
  const range = max - min || 1;
  const uw = W - PAD * 2, uh = H - PAD * 2;

  const pts = clean.map((v, i) => {
    const x = (i / (clean.length - 1)) * uw + PAD;
    const y = uh - ((v - min) / range) * uh + PAD;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const [lx, ly] = pts[pts.length - 1].split(",");
  const areaClose = `${(PAD + uw).toFixed(1)},${(PAD + uh).toFixed(1)} ${PAD},${(PAD + uh).toFixed(1)}`;

  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <polygon points="${pts.join(" ")} ${areaClose}" fill="${color}" fill-opacity="0.1"/>
    <polyline points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${lx}" cy="${ly}" r="2.5" fill="${color}"/>
  </svg>`;
}

// ── Load latest from REST API ───────────────────────────────────
async function loadLatestReadings() {
  try {
    const [latestRes, statusRes] = await Promise.all([
      fetch("/api/latest"),
      fetch("/api/status"),
    ]);
    const rows     = await latestRes.json();
    const statuses = await statusRes.json();

    rows.forEach(r => {
      if (!state.latest[r.bucket_id]) state.latest[r.bucket_id] = {};
      state.latest[r.bucket_id][r.sensor_type] = r;
      if (!r.error && r.value != null) pushSpark(r.bucket_id, r.sensor_type, r.value);
      updateSensorCard(r.bucket_id, r.sensor_type);
    });

    // Load sparkline history (last 2h)
    for (const bid of BUCKET_IDS) {
      const res = await fetch(`/api/readings?bucket=${bid}&hours=2&limit=500`);
      const history = await res.json();
      // Process in chronological order (API returns newest first)
      [...history].reverse().forEach(r => {
        if (!r.error && r.value != null) pushSpark(r.bucket_id, r.sensor_type, r.value);
      });
      // Re-render all cards for this bucket after loading history
      Object.keys(state.latest[bid] || {}).forEach(st => updateSensorCard(bid, st));
    }

    Object.entries(statuses).forEach(([bid, s]) => {
      state.piStatus[bid] = s;
      updatePiStatusUI(bid, s.online, null, false);
    });

    // Update delta badges for each known sensor type
    const allSensors = new Set(rows.map(r => r.sensor_type));
    allSensors.forEach(st => updateDeltaBadges(st));

  } catch (e) {
    console.error("Failed to load initial data:", e);
    toast("Could not load sensor data — is the server running?", "error");
  }
}

// ── Pump control ────────────────────────────────────────────────
async function triggerPumps() {
  const duration = parseInt(document.getElementById("pump-duration").value) || 30;
  if (!confirm(`Irrigate all 3 buckets for ${duration} seconds?`)) return;
  const res  = await fetch("/api/pump/trigger", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ duration_seconds: duration }),
  });
  const data = await res.json();
  toast(data.status === "ok" ? `▶ Pumps started for ${duration}s` : "Pump command failed", data.status === "ok" ? "success" : "error");
}

async function stopPumps() {
  if (!confirm("Stop all pumps immediately?")) return;
  await fetch("/api/pump/stop", { method: "POST" });
  toast("■ Emergency stop sent", "warning");
}

// ── Interval control ────────────────────────────────────────────
async function setInterval_() {
  const seconds = parseInt(document.getElementById("interval-input").value) || 60;
  const res  = await fetch("/api/interval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ interval_seconds: seconds }),
  });
  const data = await res.json();
  toast(`Sampling interval → ${seconds}s`, data.status === "ok" ? "success" : "error");
}

// ── Sheets sync ─────────────────────────────────────────────────
async function syncSheets() {
  toast("Syncing to Google Sheets…");
  const res  = await fetch("/api/sync", { method: "POST" });
  const data = await res.json();
  if (data.status === "ok") {
    toast("Synced to Google Sheets ✓", "success");
    const el = document.getElementById("strip-sync");
    const te = document.getElementById("strip-sync-time");
    if (el && te) { el.classList.remove("hidden"); te.textContent = new Date().toLocaleTimeString(); }
  } else if (data.status === "disabled") {
    toast("Add your Sheets URL in Settings first", "warning");
  } else {
    toast("Sync failed: " + (data.message || ""), "error");
  }
}

// ── Settings ────────────────────────────────────────────────────
async function loadSettings() {
  try {
    const res  = await fetch("/api/settings");
    const data = await res.json();
    if (data.sheets_webhook_url !== undefined) document.getElementById("setting-sheets-url").value = data.sheets_webhook_url || "";
    if (data.ntfy_topic !== undefined)         document.getElementById("setting-ntfy-topic").value  = data.ntfy_topic || "";
    const irr = data.irrigation || {};
    document.getElementById("setting-irrigation-enabled").checked = !!irr.enabled;
    document.getElementById("setting-irrigation-schedule").value  = irr.schedule || "0 7,18 * * *";
    document.getElementById("setting-irrigation-duration").value  = irr.duration_seconds || 30;
    const al = data.alerts || {};
    document.getElementById("alert-co2-high").value  = al.co2_high_ppm ?? 2000;
    document.getElementById("alert-soil-low").value  = al.soil_moisture_low_percent ?? 20;
    document.getElementById("alert-temp-high").value = al.temperature_high_c ?? 40;
    Object.assign(state.alertSettings, al);
  } catch(e) { /* ignore on first load if DB empty */ }
}

async function saveSettings() {
  const alerts = {
    co2_high_ppm:              parseInt(document.getElementById("alert-co2-high").value)  || 2000,
    soil_moisture_low_percent: parseInt(document.getElementById("alert-soil-low").value)  || 20,
    temperature_high_c:        parseInt(document.getElementById("alert-temp-high").value) || 40,
  };
  Object.assign(state.alertSettings, alerts);
  const payload = {
    sheets_webhook_url: document.getElementById("setting-sheets-url").value,
    ntfy_topic:         document.getElementById("setting-ntfy-topic").value,
    irrigation: {
      enabled:          document.getElementById("setting-irrigation-enabled").checked,
      schedule:         document.getElementById("setting-irrigation-schedule").value,
      duration_seconds: parseInt(document.getElementById("setting-irrigation-duration").value) || 30,
    },
    alerts,
  };
  const res  = await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  const msg  = document.getElementById("settings-status");
  msg.textContent = data.status === "ok" ? "✓ Saved!" : "✗ Save failed";
  msg.style.color = data.status === "ok" ? "#4ade80" : "#f87171";
  toast(data.status === "ok" ? "Settings saved" : "Save failed", data.status === "ok" ? "success" : "error");
  setTimeout(() => { msg.textContent = ""; }, 3000);
}

// ── Events ──────────────────────────────────────────────────────
const EVENT_BADGE_MAP = {
  alert:       "event-badge-alert",
  pump:        "event-badge-pump",
  plan:        "event-badge-plan",
  calibration: "event-badge-cal",
  phase:       "event-badge-phase",
  health:      "event-badge-health",
};

async function loadEvents() {
  const filter = document.getElementById("events-filter")?.value || "";
  const res  = await fetch("/api/events");
  const allRows = await res.json();
  const rows = filter ? allRows.filter(e => e.event_type === filter) : allRows;
  const el   = document.getElementById("events-list");
  if (!rows.length) {
    el.innerHTML = "<p class='text-center text-gray-600 py-8'>No events recorded yet.</p>";
    return;
  }
  el.innerHTML = rows.map(e => `
    <div class="event-row">
      <span class="event-time">${new Date(e.timestamp).toLocaleString([], { month:"short", day:"numeric", hour:"2-digit", minute:"2-digit", second:"2-digit" })}</span>
      <span class="event-badge ${EVENT_BADGE_MAP[e.event_type] || "event-badge-other"}">${e.event_type}</span>
      <span class="event-desc">${e.description || ""}</span>
      ${e.bucket_id ? `<span class="event-bucket">${e.bucket_id}</span>` : ""}
    </div>
  `).join("");
}

// ── Tab navigation ───────────────────────────────────────────────
const ALL_TABS = ["dashboard", "irrigation", "trial", "charts", "analysis", "settings", "events"];

function showTab(name) {
  ALL_TABS.forEach(t => {
    const sec = document.getElementById(`tab-${t}`);
    const nav = document.getElementById(`nav-${t}`);
    if (sec) sec.classList.toggle("hidden", t !== name);
    if (nav) nav.classList.toggle("active", t === name);
  });
  if (name === "events")     loadEvents();
  if (name === "charts")     loadChart();
  if (name === "irrigation") initIrrigationTab();
  if (name === "trial")      initTrialTab();
  if (name === "analysis")   initAnalysisTab();
  if (name === "settings")   loadHealthCheck();
}

// ── Toast ────────────────────────────────────────────────────────
function toast(msg, type = "") {
  const c = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  c.appendChild(el);
  setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity 0.3s"; setTimeout(() => el.remove(), 300); }, 3500);
}

// ── Init ─────────────────────────────────────────────────────────
buildBucketGrid();
