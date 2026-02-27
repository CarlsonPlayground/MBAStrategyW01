/* ═══════════════════════════════════════════════════════════════
   Backyard Bucket Trial — Settings Tab Extras
   ═══════════════════════════════════════════════════════════════
   Handles:
     • pH probe calibration tracker
     • Sensor diagnostics board
     • Email config save / test
   ═══════════════════════════════════════════════════════════════ */

// ── Called when Settings tab opens ───────────────────────────
const _origLoadHealthCheck = typeof loadHealthCheck === "function"
  ? loadHealthCheck : () => {};

// Patch showTab to also load extras when settings tab opens
(function () {
  const _orig = typeof window.showTab === "function" ? window.showTab : null;
  if (_orig) {
    window.showTab = function (name) {
      _orig(name);
      if (name === "settings") {
        loadPhCalStatus();
        loadPhCalHistory();
        loadDiagnostics();
        loadEmailConfig();
      }
    };
  }
})();

/* ═══════════════════════════════════════════════════════════════
   pH Probe Calibration
   ═══════════════════════════════════════════════════════════════ */

async function loadPhCalStatus() {
  const el = document.getElementById("ph-cal-status");
  if (!el) return;
  el.innerHTML = "<p class='text-gray-500 text-xs text-center py-2'>Loading…</p>";
  let rows;
  try {
    const res = await fetch("/api/ph/calibrations/status");
    rows = await res.json();
  } catch {
    el.innerHTML = "<p class='text-red-400 text-xs text-center py-2'>Failed to load.</p>";
    return;
  }
  if (!rows.length) {
    el.innerHTML = "<p class='text-gray-600 text-xs text-center py-2'>No pH probes calibrated yet. Log one below.</p>";
    return;
  }
  el.innerHTML = rows.map(r => {
    const daysLeft = r.days_remaining != null ? Math.round(r.days_remaining) : null;
    const statusLabel = r.status === "ok" ? "OK"
      : r.status === "due_soon" ? "Due Soon"
      : "OVERDUE";
    const statusCls = r.status === "ok" ? "ph-status-ok"
      : r.status === "due_soon" ? "ph-status-soon"
      : "ph-status-overdue";
    const daysStr = daysLeft === null ? "—"
      : daysLeft < 0 ? `${Math.abs(daysLeft)}d overdue`
      : `${daysLeft}d remaining`;
    return `
      <div class="ph-cal-card ${statusCls}">
        <div class="ph-cal-card-label">${r.probe_label || r.probe_id}</div>
        <div class="ph-cal-card-status">${statusLabel}</div>
        <div class="ph-cal-card-date">${r.next_due_date || "—"}</div>
        <div class="ph-cal-card-days">${daysStr}</div>
        <div class="ph-cal-card-method text-xs text-gray-500">${r.calibration_method || "—"}</div>
      </div>`;
  }).join("");
}

async function submitPhCalibration() {
  const probeId = document.getElementById("ph-probe-id")?.value?.trim();
  const label   = document.getElementById("ph-probe-label")?.value?.trim();
  const method  = document.getElementById("ph-cal-method")?.value;
  const by      = document.getElementById("ph-cal-by")?.value?.trim();
  const weeks   = parseInt(document.getElementById("ph-due-weeks")?.value) || 7;
  const notes   = document.getElementById("ph-cal-notes")?.value?.trim();

  if (!probeId) { _showPhCalResult("Probe ID is required.", "err"); return; }

  const res  = await fetch("/api/ph/calibrations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      probe_id: probeId, probe_label: label || probeId,
      calibrated_by: by, calibration_method: method,
      notes, next_due_weeks: weeks,
    }),
  });
  const data = await res.json();
  if (data.status === "ok") {
    _showPhCalResult(`✓ Calibration logged. Next due: ${data.next_due_date}`, "ok");
    if (typeof toast === "function") toast("pH calibration logged", "success");
    loadPhCalStatus();
    loadPhCalHistory();
    // Clear form
    ["ph-probe-id","ph-probe-label","ph-cal-by","ph-cal-notes"].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = "";
    });
  } else {
    _showPhCalResult(data.error || "Failed.", "err");
  }
}

function _showPhCalResult(msg, type) {
  const el = document.getElementById("ph-cal-result");
  if (!el) return;
  el.textContent = msg;
  el.className = `irr-result ${type === "ok" ? "result-ok" : "result-err"}`;
  el.classList.remove("hidden");
  setTimeout(() => el.classList.add("hidden"), 5000);
}

async function loadPhCalHistory() {
  const el = document.getElementById("ph-cal-history-list");
  if (!el) return;
  el.setAttribute("data-loading", "1");
  let rows;
  try {
    const res = await fetch("/api/ph/calibrations");
    rows = await res.json();
  } catch {
    el.setAttribute("data-loading", "0");
    return;
  }
  el.setAttribute("data-loading", "0");
  if (!rows.length) {
    el.innerHTML = "<p class='text-gray-600 text-sm text-center py-3'>No calibrations yet.</p>";
    return;
  }
  const fmtDate = ts => ts ? new Date(ts).toLocaleString([], { month:"short", day:"numeric", hour:"2-digit", minute:"2-digit" }) : "—";
  el.innerHTML = `
    <table class="irr-table w-full text-xs">
      <thead><tr>
        <th>Date</th><th>Probe</th><th>Method</th>
        <th>By</th><th>Next Due</th><th>Notes</th>
      </tr></thead>
      <tbody>
        ${rows.map(r => `
          <tr>
            <td>${fmtDate(r.timestamp)}</td>
            <td>${r.probe_label || r.probe_id}</td>
            <td>${r.calibration_method || "—"}</td>
            <td>${r.calibrated_by || "—"}</td>
            <td class="font-semibold">${r.next_due_date || "—"}</td>
            <td class="text-gray-500">${r.notes || ""}</td>
          </tr>`).join("")}
      </tbody>
    </table>`;
}

/* ═══════════════════════════════════════════════════════════════
   Sensor Diagnostics Board
   ═══════════════════════════════════════════════════════════════ */

async function loadDiagnostics() {
  const el = document.getElementById("diagnostics-board");
  if (!el) return;
  el.innerHTML = "<p class='text-gray-500 text-xs text-center py-2'>Loading…</p>";

  let rows;
  try {
    const res = await fetch("/api/latest");
    rows = await res.json();
  } catch {
    el.innerHTML = "<p class='text-red-400 text-xs text-center py-2'>Could not load sensor data.</p>";
    return;
  }

  if (!rows.length) {
    el.innerHTML = "<p class='text-gray-600 text-xs text-center py-4'>No sensor readings yet.</p>";
    return;
  }

  const now = Date.now();
  const getStaleClass = ts => {
    if (!ts) return "diag-stale-old";
    const mins = (now - new Date(ts).getTime()) / 60000;
    if (mins > 30) return "diag-stale-old";
    if (mins > 5)  return "diag-stale-warn";
    return "";
  };
  const getAgeStr = ts => {
    if (!ts) return "never";
    const secs = Math.floor((now - new Date(ts).getTime()) / 1000);
    if (secs < 60)   return `${secs}s`;
    if (secs < 3600) return `${Math.floor(secs/60)}m`;
    return `${Math.floor(secs/3600)}h`;
  };

  // Group by bucket
  const byBucket = {};
  rows.forEach(r => {
    if (!byBucket[r.bucket_id]) byBucket[r.bucket_id] = [];
    byBucket[r.bucket_id].push(r);
  });

  el.innerHTML = Object.entries(byBucket).map(([bid, sensors]) => {
    const color = (typeof BUCKET_COLORS !== "undefined" && BUCKET_COLORS[bid]) || "#6b7280";
    const sensorHtml = sensors.map(r => {
      const cfg = (typeof SENSOR_CFG !== "undefined" && SENSOR_CFG[r.sensor_type]) || {};
      const val = r.error
        ? `<span class="text-red-400">ERR: ${r.error.slice(0,24)}</span>`
        : `<span class="diag-val">${parseFloat(r.value).toFixed(cfg.decimals ?? 2)}</span>
           <span class="diag-unit">${cfg.unit || ""}</span>`;
      const stale = getStaleClass(r.timestamp);
      const age   = getAgeStr(r.timestamp);
      return `
        <div class="diag-sensor-row ${stale}">
          <span class="diag-sensor-icon">${cfg.icon || "📡"}</span>
          <span class="diag-sensor-label">${cfg.label || r.sensor_type}</span>
          <span class="diag-sensor-val">${val}</span>
          <span class="diag-age" title="${r.timestamp}">${age}</span>
          <span class="diag-status-dot ${stale ? "dot-warn" : "dot-ok"}"></span>
        </div>`;
    }).join("");
    return `
      <div class="diag-bucket-col" style="--accent:${color}">
        <div class="diag-bucket-header">${bid.replace("bucket","Bucket ")}</div>
        ${sensorHtml}
      </div>`;
  }).join("");
}

/* ═══════════════════════════════════════════════════════════════
   Email Config
   ═══════════════════════════════════════════════════════════════ */

async function loadEmailConfig() {
  try {
    const res = await fetch("/api/email/config");
    const cfg = await res.json();
    const el = id => document.getElementById(id);
    if (el("email-smtp-host"))  el("email-smtp-host").value  = cfg.smtp_host || "";
    if (el("email-smtp-port"))  el("email-smtp-port").value  = cfg.smtp_port || 587;
    if (el("email-username"))   el("email-username").value   = cfg.username  || cfg.from_email || "";
    if (el("email-to"))         el("email-to").value         = cfg.to_email  || "";
    if (el("email-enabled"))    el("email-enabled").checked  = !!cfg.enabled;
    // Don't pre-fill password
  } catch { /* ignore */ }
}

async function saveEmailConfig() {
  const body = {
    smtp_host:  document.getElementById("email-smtp-host")?.value || "smtp.gmail.com",
    smtp_port:  parseInt(document.getElementById("email-smtp-port")?.value) || 587,
    username:   document.getElementById("email-username")?.value  || "",
    from_email: document.getElementById("email-username")?.value  || "",
    to_email:   document.getElementById("email-to")?.value        || "",
    enabled:    document.getElementById("email-enabled")?.checked ?? false,
  };
  const pw = document.getElementById("email-password")?.value;
  if (pw && pw !== "***") body.password = pw;

  const res  = await fetch("/api/email/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  _showEmailResult(
    data.status === "ok" ? "✓ Email config saved." : `✗ ${data.error || "Error"}`,
    data.status === "ok" ? "ok" : "err"
  );
}

async function testEmail() {
  _showEmailResult("Sending test email…", "ok");
  const res  = await fetch("/api/email/test", { method: "POST" });
  const data = await res.json();
  _showEmailResult(
    data.status === "ok" ? "✓ Test email sent!" : `✗ ${data.error || "Failed"}`,
    data.status === "ok" ? "ok" : "err"
  );
}

function _showEmailResult(msg, type) {
  const el = document.getElementById("email-result");
  if (!el) return;
  el.textContent = msg;
  el.className = `irr-result ${type === "ok" ? "result-ok" : "result-err"}`;
  el.classList.remove("hidden");
  setTimeout(() => el.classList.add("hidden"), 6000);
}
