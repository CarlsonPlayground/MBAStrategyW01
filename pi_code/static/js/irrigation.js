/* ═══════════════════════════════════════════════════════════════
   Backyard Bucket Trial — Irrigation Tab
   ═══════════════════════════════════════════════════════════════
   Handles:
     • Pump calibration input + history
     • Weekly ET input + history
     • Irrigation plan builder + preview + create
     • Active plan display + mid-week adjustment + verification
     • Manual pulse firing
     • Plan history with deviation summary
   ═══════════════════════════════════════════════════════════════ */

const DAY_LABELS = {
  mon:"Mon", tue:"Tue", wed:"Wed", thu:"Thu",
  fri:"Fri", sat:"Sat", sun:"Sun"
};

// ── Init ────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  // Pre-fill date fields with next Monday
  const nextMon = nextMonday();
  const el1 = document.getElementById("et-week");
  const el2 = document.getElementById("plan-week");
  if (el1) el1.value = nextMon;
  if (el2) el2.value = nextMon;

  // Live ETc preview
  ["et-inches", "et-kc"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", updateETCPreview);
  });

  // Sync crop name from ET form to plan form
  const etCrop = document.getElementById("et-crop");
  if (etCrop) etCrop.addEventListener("input", () => {
    const p = document.getElementById("plan-crop");
    if (p && !p.value) p.value = etCrop.value;
  });

  // Sync week from ET form to plan form
  if (el1) el1.addEventListener("change", () => {
    if (el2 && !el2.value) el2.value = el1.value;
  });
});

// Called when Irrigation tab is shown
function initIrrigationTab() {
  loadFlowRates();
  loadCalibrations();
  loadETHistory();
  loadActivePlan();
  loadPlanHistory();
}

// ── Utilities ────────────────────────────────────────────────────
function nextMonday(from = new Date()) {
  const d = new Date(from);
  const day = d.getDay(); // 0=Sun
  const daysUntilMon = day === 0 ? 1 : 8 - day;
  d.setDate(d.getDate() + daysUntilMon);
  return d.toISOString().slice(0, 10);
}

function fmtDate(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString([], {month:"short", day:"numeric", year:"numeric"});
}

function fmtDateTime(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString([], {month:"short", day:"numeric",
    hour:"2-digit", minute:"2-digit"});
}

function showResult(id, msg, type = "ok") {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg;
  el.className = `irr-result ${type === "ok" ? "result-ok" : "result-err"}`;
  el.classList.remove("hidden");
  setTimeout(() => el.classList.add("hidden"), 5000);
}

function deviationClass(pct) {
  if (pct === null || pct === undefined) return "";
  const abs = Math.abs(pct);
  if (abs < 5)  return "dev-ok";
  if (abs < 15) return "dev-warn";
  return "dev-alert";
}

// ── ETc preview ──────────────────────────────────────────────────
function updateETCPreview() {
  const et  = parseFloat(document.getElementById("et-inches")?.value) || 0;
  const kc  = parseFloat(document.getElementById("et-kc")?.value)    || 1.0;
  const etc = (et * kc).toFixed(4);
  const el  = document.getElementById("etc-preview");
  const val = document.getElementById("etc-value");
  if (el && val) {
    val.textContent = `${etc} inches/week`;
    el.classList.remove("hidden");
    // Also fill plan ETc field if empty
    const p = document.getElementById("plan-etc");
    if (p) p.value = etc;
  }
}

// ── Pump calibration ─────────────────────────────────────────────
async function submitCalibration() {
  const bucket   = document.getElementById("cal-bucket").value;
  const duration = parseFloat(document.getElementById("cal-duration").value);
  const volume   = parseFloat(document.getElementById("cal-volume").value);
  const notes    = document.getElementById("cal-notes").value;

  if (!duration || !volume) {
    showResult("cal-result", "Enter both duration and volume.", "err");
    return;
  }

  const res  = await fetch("/api/pump/calibrate", {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({bucket_id: bucket, duration_seconds: duration,
                          volume_inches: volume, notes}),
  });
  const data = await res.json();
  if (data.status === "ok") {
    const rate = data.flow_rate_in_per_sec;
    showResult("cal-result",
      `✓ Saved! Flow rate: ${rate.toFixed(6)} in/s (${(rate*60).toFixed(4)} in/min)`,
      "ok");
    toast(`Calibration saved for ${bucket}: ${rate.toFixed(5)} in/s`, "success");
    loadFlowRates();
    loadCalibrations();
  } else {
    showResult("cal-result", `✗ ${data.error || "Error"}`, "err");
  }
}

async function loadFlowRates() {
  const res  = await fetch("/api/pump/flow_rate");
  const data = await res.json();
  const el   = document.getElementById("flow-rate-cards");
  if (!el) return;
  el.innerHTML = Object.entries(data).map(([bid, info]) => `
    <div class="flow-card ${info.calibrated ? "" : "uncalibrated"}">
      <div class="flow-card-label">${bid.replace("bucket","Bucket ")}</div>
      <div class="flow-card-val">
        ${info.calibrated
          ? `${info.flow_rate_in_per_sec.toFixed(5)} <span class="flow-unit">in/s</span>`
          : `<span class="text-yellow-500">Not calibrated</span>`}
      </div>
      ${info.calibrated
        ? `<div class="flow-card-sub">${info.flow_rate_in_per_min?.toFixed(4)} in/min</div>`
        : `<div class="flow-card-sub text-gray-600">Run a calibration →</div>`}
    </div>
  `).join("");
}

async function loadCalibrations() {
  const res  = await fetch("/api/pump/calibrations");
  const rows = await res.json();
  const el   = document.getElementById("cal-history-list");
  if (!el) return;
  if (!rows.length) {
    el.innerHTML = "<p class='text-gray-600 text-sm text-center py-3'>No calibrations yet.</p>";
    return;
  }
  el.innerHTML = `
    <table class="irr-table w-full text-xs">
      <thead>
        <tr>
          <th>Date</th><th>Bucket</th><th>Duration (s)</th>
          <th>Volume (in)</th><th>Flow Rate (in/s)</th><th>Active</th><th>Notes</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map(r => `
          <tr>
            <td>${fmtDateTime(r.timestamp)}</td>
            <td>${r.bucket_id}</td>
            <td>${r.duration_seconds}</td>
            <td>${r.volume_inches}</td>
            <td>${parseFloat(r.flow_rate_in_per_sec).toFixed(6)}</td>
            <td>${r.is_active ? '<span class="badge-ok">✓</span>' : '<span class="badge-off">—</span>'}</td>
            <td>${r.notes || ""}</td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;
}

// ── ET input ─────────────────────────────────────────────────────
async function submitETEntry() {
  const week  = document.getElementById("et-week").value;
  const et    = parseFloat(document.getElementById("et-inches").value);
  const kc    = parseFloat(document.getElementById("et-kc").value) || 1.0;
  const crop  = document.getElementById("et-crop").value;
  const notes = document.getElementById("et-notes").value;

  if (!week || !et) {
    showResult("et-result", "Enter week date and ET inches.", "err");
    return;
  }

  const res  = await fetch("/api/et/weekly", {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({week_start_date: week, et_inches: et,
                          kc, crop_name: crop, notes}),
  });
  const data = await res.json();
  if (data.status === "ok") {
    showResult("et-result",
      `✓ Saved! ETc = ${data.etc_inches.toFixed(4)} in/week (ET=${et} × Kc=${kc})`,
      "ok");
    // Pre-fill plan fields
    const planEtc = document.getElementById("plan-etc");
    if (planEtc) planEtc.value = data.etc_inches;
    const planCrop = document.getElementById("plan-crop");
    if (planCrop && crop) planCrop.value = crop;
    toast(`ET entry saved: ETc = ${data.etc_inches.toFixed(4)} in/week`, "success");
    loadETHistory();
  } else {
    showResult("et-result", `✗ ${data.error || "Error"}`, "err");
  }
}

async function loadETHistory() {
  const res  = await fetch("/api/et/weekly");
  const rows = await res.json();
  const el   = document.getElementById("et-history-list");
  if (!el) return;
  if (!rows.length) {
    el.innerHTML = "<p class='text-gray-600 text-sm text-center py-3'>No ET entries yet.</p>";
    return;
  }
  el.innerHTML = `
    <table class="irr-table w-full text-xs">
      <thead>
        <tr>
          <th>Week of</th><th>ET (in/wk)</th><th>Crop</th>
          <th>Kc</th><th>ETc (in/wk)</th><th>Notes</th><th>Entered</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map(r => `
          <tr>
            <td>${fmtDate(r.week_start_date)}</td>
            <td>${parseFloat(r.et_inches).toFixed(3)}</td>
            <td>${r.crop_name || "—"}</td>
            <td>${parseFloat(r.kc).toFixed(2)}</td>
            <td class="font-semibold text-green-400">${parseFloat(r.etc_inches).toFixed(4)}</td>
            <td>${r.notes || ""}</td>
            <td>${fmtDateTime(r.created_at)}</td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;
}

// ── Plan builder ─────────────────────────────────────────────────
function getSelectedDays() {
  return Array.from(
    document.querySelectorAll("#plan-days input:checked")
  ).map(cb => cb.value);
}

async function previewPlan() {
  const week    = document.getElementById("plan-week").value;
  const etc     = parseFloat(document.getElementById("plan-etc").value);
  const dur     = parseInt(document.getElementById("plan-pulse-dur").value) || 30;
  const gap     = parseInt(document.getElementById("plan-pulse-gap").value) || 60;
  const eff     = parseFloat(document.getElementById("plan-eff").value) || 0.9;
  const days    = getSelectedDays();

  if (!week || !etc) {
    toast("Enter week start date and ETc first.", "warning");
    return;
  }

  // Call the API — it validates calibration and builds the plan JSON
  const res  = await fetch("/api/irrigation/plan", {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({
      week_start_date: week,
      et_inches: etc,   // sending as ETc (kc=1)
      kc: 1.0,
      crop_name: document.getElementById("plan-crop").value,
      pulse_duration_seconds: dur,
      pulse_interval_minutes: gap,
      irrigation_days: days,
      application_efficiency: eff,
      notes: "__preview_only__",
    }),
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    toast(`Preview failed: ${data.error}`, "error");
    return;
  }

  renderPlanPreview(data.plan, data.summary);

  // Mark as draft immediately (we just created an active plan via preview — need to handle this)
  // Actually: the API creates the plan. Let's auto-reload.
  loadActivePlan();
  loadPlanHistory();
}

async function submitPlan() {
  const week  = document.getElementById("plan-week").value;
  const etc   = parseFloat(document.getElementById("plan-etc").value);
  const crop  = document.getElementById("plan-crop").value;
  const dur   = parseInt(document.getElementById("plan-pulse-dur").value)  || 30;
  const gap   = parseInt(document.getElementById("plan-pulse-gap").value)  || 60;
  const eff   = parseFloat(document.getElementById("plan-eff").value)      || 0.9;
  const days  = getSelectedDays();
  const notes = document.getElementById("plan-notes").value;

  if (!week || !etc) {
    showResult("plan-result", "Enter week start date and ETc first.", "err");
    return;
  }
  if (!days.length) {
    showResult("plan-result", "Select at least one irrigation day.", "err");
    return;
  }

  const res  = await fetch("/api/irrigation/plan", {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({
      week_start_date:        week,
      et_inches:              etc,
      kc:                     1.0,
      crop_name:              crop,
      pulse_duration_seconds: dur,
      pulse_interval_minutes: gap,
      irrigation_days:        days,
      application_efficiency: eff,
      notes,
    }),
  });
  const data = await res.json();
  if (data.status === "ok") {
    showResult("plan-result",
      `✓ Plan #${data.plan.id} created for week of ${week}. ` +
      `${data.summary.pulses_per_day} pulses/day × ${dur}s = ` +
      `${data.summary.total_applied_inches?.toFixed(3)} in total.`,
      "ok");
    renderPlanPreview(data.plan, data.summary);
    toast(`Irrigation plan created for week of ${week}`, "success");
    loadActivePlan();
    loadPlanHistory();
  } else {
    showResult("plan-result", `✗ ${data.error || "Error"}`, "err");
    toast(`Plan failed: ${data.error}`, "error");
  }
}

function renderPlanPreview(plan, summary = {}) {
  const el = document.getElementById("plan-preview");
  if (!el) return;

  const days = ["mon","tue","wed","thu","fri","sat","sun"];
  const rows = days.map(d => {
    const day = plan.plan_json?.[d] || plan[d] || {};
    if (!day.irrigate) return `
      <div class="plan-day-cell plan-day-off">
        <div class="plan-day-name">${DAY_LABELS[d]}</div>
        <div class="plan-day-val text-gray-600">—</div>
      </div>`;
    const times = (day.times || []).join(", ");
    return `
      <div class="plan-day-cell">
        <div class="plan-day-name">${DAY_LABELS[d]}</div>
        <div class="plan-day-val">${day.pulses} pulses</div>
        <div class="plan-day-sub">${(day.total_inches*100).toFixed(2)} / 100 in</div>
        <div class="plan-day-sub text-gray-500">${times}</div>
      </div>`;
  }).join("");

  // Handle both plan.plan_json (from API response) and direct plan object
  const pj = plan.plan_json || plan;

  el.innerHTML = `
    <div class="plan-preview-header">
      <div>
        <span class="text-xs text-gray-500">ETc</span>
        <span class="font-semibold text-green-400 ml-2">
          ${summary.etc_inches?.toFixed(3) || plan.etc_inches?.toFixed(3) || "—"} in/week
        </span>
      </div>
      <div>
        <span class="text-xs text-gray-500">Pulses/day</span>
        <span class="font-semibold text-blue-400 ml-2">
          ${summary.pulses_per_day || plan.pulses_per_day || "—"}
        </span>
      </div>
      <div>
        <span class="text-xs text-gray-500">Per pulse</span>
        <span class="font-semibold text-sky-400 ml-2">
          ${summary.inches_per_pulse?.toFixed(5) || "—"} in
        </span>
      </div>
      <div>
        <span class="text-xs text-gray-500">Pulse duration</span>
        <span class="font-semibold text-gray-200 ml-2">
          ${summary.pulse_duration_sec || plan.pulse_duration_seconds || "—"}s
        </span>
      </div>
      <div>
        <span class="text-xs text-gray-500">Total applied</span>
        <span class="font-semibold text-emerald-400 ml-2">
          ${summary.total_applied_inches?.toFixed(3) || plan.total_planned_inches?.toFixed(3) || "—"} in
        </span>
      </div>
    </div>
    <div class="plan-days-row">${rows}</div>
  `;
  el.classList.remove("hidden");
}

// ── Active plan ───────────────────────────────────────────────────
async function loadActivePlan() {
  const res  = await fetch("/api/irrigation/plan/active");
  const plan = await res.json();
  const sec  = document.getElementById("active-plan-section");
  const card = document.getElementById("active-plan-card");
  if (!sec || !card) return;

  if (!plan || !plan.id) {
    sec.classList.add("hidden");
    return;
  }

  sec.classList.remove("hidden");
  renderActivePlanCard(plan, card);
}

function renderActivePlanCard(plan, container) {
  const pj   = plan.plan_json || {};
  const days = ["mon","tue","wed","thu","fri","sat","sun"];

  const dayRows = days.map(d => {
    const day = pj[d] || {};
    if (!day.irrigate) return `
      <div class="plan-day-cell plan-day-off">
        <div class="plan-day-name">${DAY_LABELS[d]}</div>
        <div class="plan-day-val text-gray-600">Rest</div>
      </div>`;
    return `
      <div class="plan-day-cell">
        <div class="plan-day-name">${DAY_LABELS[d]}</div>
        <div class="plan-day-val">${day.pulses} × ${plan.pulse_duration_seconds}s</div>
        <div class="plan-day-sub">${day.total_inches?.toFixed(4)} in</div>
        <div class="plan-day-sub text-gray-500">${(day.times||[]).join(" · ")}</div>
        <div class="plan-day-actions mt-1">
          ${Array.from({length: day.pulses}, (_, i) => `
            <button class="btn-mini-skip"
              onclick="skipPulse(${plan.id},'${d}',${i+1})">
              skip p${i+1}
            </button>`).join("")}
        </div>
      </div>`;
  }).join("");

  container.innerHTML = `
    <div class="flex items-center justify-between mb-3">
      <div>
        <span class="text-sm font-semibold text-white">Plan #${plan.id}</span>
        <span class="text-xs text-gray-500 ml-2">week of ${fmtDate(plan.week_start_date)}</span>
        ${plan.crop_name ? `<span class="ml-2 text-xs text-green-400">${plan.crop_name}</span>` : ""}
      </div>
      <span class="plan-status-badge status-${plan.status}">${plan.status}</span>
    </div>
    <div class="flex gap-4 text-xs mb-4">
      <span>ETc: <b class="text-green-400">${plan.etc_inches} in/week</b></span>
      <span>Planned: <b class="text-blue-400">${plan.total_planned_inches} in</b></span>
      <span>Pulses/day: <b class="text-sky-400">${plan.pulses_per_day}</b></span>
      <span>Pulse dur: <b>${plan.pulse_duration_seconds}s</b></span>
    </div>
    <div class="plan-days-row">${dayRows}</div>
    <div class="flex gap-2 mt-4">
      <button onclick="showPlanEditModal(${plan.id})" class="btn-secondary text-xs">✏️ Adjust Plan</button>
      <button onclick="verifyPlan(${plan.id})" class="btn-secondary text-xs text-green-400">✓ Verify</button>
    </div>
    <div id="verify-result-${plan.id}" class="hidden mt-3"></div>
  `;
}

async function verifyActivePlan() {
  const res  = await fetch("/api/irrigation/plan/active");
  const plan = await res.json();
  if (!plan || !plan.id) { toast("No active plan.", "warning"); return; }
  verifyPlan(plan.id);
}

async function verifyPlan(planId) {
  const res  = await fetch(`/api/irrigation/plan/${planId}/verify`);
  const data = await res.json();
  if (data.error) { toast(data.error, "error"); return; }

  const container = document.getElementById(`verify-result-${planId}`);
  const devClass  = deviationClass(data.deviation_pct);

  const dailyRows = Object.entries(data.daily || {}).map(([day, d]) => `
    <tr>
      <td>${DAY_LABELS[day] || day}</td>
      <td>${d.planned_inches?.toFixed(4) || "—"}</td>
      <td>${d.actual_inches?.toFixed(4)  || "—"}</td>
      <td>${d.pulses_planned || 0}</td>
      <td>${d.pulses_actual  || 0}</td>
    </tr>
  `).join("");

  const html = `
    <div class="verify-card">
      <div class="verify-header">
        <span class="text-sm font-semibold">Verification — Plan #${planId}</span>
        <span class="dev-badge ${devClass}">
          ${data.deviation_pct !== undefined
            ? `${data.deviation_pct > 0 ? "+" : ""}${data.deviation_pct}% deviation`
            : "No actuals yet"}
        </span>
      </div>
      <div class="flex gap-6 text-xs mt-2 mb-3">
        <span>Planned: <b class="text-blue-400">${data.total_planned_inches} in</b></span>
        <span>Actual: <b class="text-green-400">${data.total_actual_inches} in</b></span>
        <span>ETc: <b>${data.etc_inches} in</b></span>
      </div>
      <table class="irr-table w-full text-xs">
        <thead><tr>
          <th>Day</th><th>Planned (in)</th><th>Actual (in)</th>
          <th>Pulses Pl.</th><th>Pulses Act.</th>
        </tr></thead>
        <tbody>${dailyRows}</tbody>
      </table>
    </div>
  `;

  if (container) {
    container.innerHTML = html;
    container.classList.remove("hidden");
  } else {
    toast("Verification loaded — check plan history.", "success");
  }
}

// ── Mid-plan adjustment modal ─────────────────────────────────────
function showPlanEditModal(planId) {
  const existing = document.getElementById("plan-edit-modal");
  if (existing) existing.remove();

  const modal = document.createElement("div");
  modal.id = "plan-edit-modal";
  modal.className = "modal-overlay";
  modal.innerHTML = `
    <div class="modal-box">
      <div class="modal-header">
        <span class="font-semibold text-white">✏️ Adjust Plan #${planId}</span>
        <button onclick="closePlanEditModal()" class="modal-close">✕</button>
      </div>
      <div class="irr-form-row mt-3">
        <div class="irr-field">
          <label class="field-label">Pulse Duration (sec)</label>
          <input id="edit-pulse-dur" type="number" class="field-input w-24" />
        </div>
        <div class="irr-field">
          <label class="field-label">Pulses Per Day</label>
          <input id="edit-pulses-per-day" type="number" class="field-input w-20" />
        </div>
        <div class="irr-field">
          <label class="field-label">Status</label>
          <select id="edit-status" class="ctrl-select">
            <option value="active">Active</option>
            <option value="completed">Completed</option>
          </select>
        </div>
        <div class="irr-field">
          <label class="field-label">Notes</label>
          <input id="edit-notes" type="text" class="field-input" />
        </div>
      </div>
      <div class="flex gap-3 mt-4">
        <button onclick="savePlanEdit(${planId})" class="btn-primary">Save Changes</button>
        <button onclick="closePlanEditModal()" class="btn-secondary">Cancel</button>
      </div>
      <div id="edit-result" class="irr-result hidden mt-3"></div>
    </div>
  `;
  document.body.appendChild(modal);

  // Pre-fill with current plan values
  fetch(`/api/irrigation/plan/${planId}`)
    .then(r => r.json())
    .then(p => {
      const d = document.getElementById("edit-pulse-dur");
      const n = document.getElementById("edit-pulses-per-day");
      const s = document.getElementById("edit-status");
      if (d) d.value = p.pulse_duration_seconds;
      if (n) n.value = p.pulses_per_day;
      if (s) s.value = p.status;
    });
}

function closePlanEditModal() {
  const modal = document.getElementById("plan-edit-modal");
  if (modal) modal.remove();
}

async function savePlanEdit(planId) {
  const dur    = document.getElementById("edit-pulse-dur")?.value;
  const ppd    = document.getElementById("edit-pulses-per-day")?.value;
  const status = document.getElementById("edit-status")?.value;
  const notes  = document.getElementById("edit-notes")?.value;

  const body = {};
  if (dur)    body.pulse_duration_seconds = parseInt(dur);
  if (ppd)    body.pulses_per_day         = parseInt(ppd);
  if (status) body.status                 = status;
  if (notes)  body.notes                  = notes;

  const res  = await fetch(`/api/irrigation/plan/${planId}`, {
    method: "PUT",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (data.status === "ok") {
    toast(`Plan #${planId} updated`, "success");
    closePlanEditModal();
    loadActivePlan();
    loadPlanHistory();
  } else {
    showResult("edit-result", data.error || "Update failed", "err");
  }
}

// ── Skip pulse ────────────────────────────────────────────────────
async function skipPulse(planId, day, pulseNumber) {
  const reason = prompt(`Skip pulse ${pulseNumber} on ${DAY_LABELS[day]}? Enter reason (or OK to skip):`, "");
  if (reason === null) return; // user cancelled
  const res  = await fetch(`/api/irrigation/plan/${planId}/skip`, {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({day, pulse_number: pulseNumber, reason}),
  });
  const data = await res.json();
  if (data.status === "ok") {
    toast(`Pulse ${pulseNumber} on ${DAY_LABELS[day]} marked skipped`, "success");
  } else {
    toast(data.error || "Skip failed", "error");
  }
}

// ── Manual pulse ──────────────────────────────────────────────────
async function fireManualPulse() {
  const bucket   = document.getElementById("pulse-bucket").value;
  const duration = parseInt(document.getElementById("pulse-duration").value) || 30;

  const targets = bucket === "all" ? ["bucket1","bucket2","bucket3"] : [bucket];
  for (const bid of targets) {
    const res  = await fetch("/api/irrigation/pulse", {
      method: "POST",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({bucket_id: bid, duration_seconds: duration}),
    });
    const data = await res.json();
    if (data.status === "ok") {
      const ev = data.event;
      showResult("pulse-result",
        `✓ Pulse fired on ${bid}: ${duration}s → ` +
        `${ev.actual_inches?.toFixed(5) || "?"} in`, "ok");
      toast(`Pulse sent to ${bid}`, "success");
    } else {
      toast(data.error || "Pulse failed", "error");
    }
  }
}

// ── Plan history ──────────────────────────────────────────────────
async function loadPlanHistory() {
  const res   = await fetch("/api/irrigation/plan");
  const plans = await res.json();
  const el    = document.getElementById("plan-history-list");
  if (!el) return;

  if (!plans.length) {
    el.innerHTML = "<p class='text-gray-600 text-sm text-center py-4'>No plans yet.</p>";
    return;
  }

  el.innerHTML = plans.map(p => `
    <div class="irr-card plan-history-card">
      <div class="flex items-center justify-between mb-2">
        <div>
          <span class="text-sm font-semibold text-white">Plan #${p.id}</span>
          <span class="text-xs text-gray-500 ml-2">week of ${fmtDate(p.week_start_date)}</span>
          ${p.crop_name ? `<span class="ml-2 text-xs text-green-400">${p.crop_name}</span>` : ""}
        </div>
        <div class="flex items-center gap-2">
          <span class="plan-status-badge status-${p.status}">${p.status}</span>
          <button onclick="verifyPlan(${p.id})" class="btn-secondary text-xs">✓ Verify</button>
          ${p.status === "active"
            ? `<button onclick="showPlanEditModal(${p.id})" class="btn-secondary text-xs">✏️ Adjust</button>`
            : ""}
        </div>
      </div>
      <div class="flex gap-4 text-xs text-gray-400">
        <span>ETc: <b class="text-green-400">${p.etc_inches} in</b></span>
        <span>Planned: <b class="text-blue-400">${p.total_planned_inches} in</b></span>
        <span>${p.pulses_per_day} pulses/day × ${p.pulse_duration_seconds}s</span>
        <span>Created: ${fmtDateTime(p.created_at)}</span>
      </div>
      <div id="verify-result-${p.id}" class="hidden mt-3"></div>
    </div>
  `).join("");
}

// ── Health check ──────────────────────────────────────────────────
async function loadHealthCheck() {
  const res  = await fetch("/api/health");
  const data = await res.json();
  const el   = document.getElementById("health-detail");
  if (!el) return;

  const okDot   = data.ok ? "🟢" : "🔴";
  const mqttDot = data.mqtt_connected ? "🟢" : "🔴";

  const sensorRows = Object.entries(data.sensors || {}).map(([bid, s]) => {
    const dot = s.status === "online" ? "🟢" : s.status === "offline" ? "🔴" : "⚪";
    return `<div class="health-row">
      ${dot} <b>${bid}</b>: ${s.status}
      ${s.last_seen_ago !== undefined ? `(${s.last_seen_ago}s ago)` : ""}
    </div>`;
  }).join("");

  const calRows = Object.entries(data.calibrations || {}).map(([bid, c]) => {
    const dot = c.calibrated ? "🟢" : "🟡";
    return `<div class="health-row">
      ${dot} <b>${bid}</b>:
      ${c.calibrated
        ? `${parseFloat(c.flow_rate_in_per_sec).toFixed(6)} in/s`
        : "Not calibrated"}
    </div>`;
  }).join("");

  const issues = data.issues?.length
    ? `<div class="health-issues">${data.issues.map(i => `<div>⚠️ ${i}</div>`).join("")}</div>`
    : `<div class="text-green-400 text-sm">✓ All systems OK</div>`;

  el.innerHTML = `
    <div class="health-grid">
      <div>
        <div class="health-section-label">System</div>
        <div class="health-row">${okDot} Overall: ${data.ok ? "OK" : "Issues detected"}</div>
        <div class="health-row">${mqttDot} MQTT: ${data.mqtt_connected ? "Connected" : "Disconnected"}</div>
        ${data.active_plan ? `<div class="health-row">📋 Active plan: #${data.active_plan.id} (${data.active_plan.week_start_date})</div>` : `<div class="health-row">⚪ No active plan</div>`}
        ${data.current_phase ? `<div class="health-row">🌿 Phase: ${data.current_phase.phase_name}</div>` : ""}
      </div>
      <div>
        <div class="health-section-label">Sensor Nodes</div>
        ${sensorRows || "<div class='text-gray-600 text-xs'>No heartbeats received yet</div>"}
      </div>
      <div>
        <div class="health-section-label">Pump Calibration</div>
        ${calRows || "<div class='text-gray-600 text-xs'>No calibrations</div>"}
      </div>
      <div>
        <div class="health-section-label">Issues</div>
        ${issues}
      </div>
    </div>
    <div class="text-xs text-gray-600 mt-2">Checked: ${fmtDateTime(data.timestamp)}</div>
  `;

  // Update status strip
  const dot   = document.getElementById("health-dot");
  const label = document.getElementById("health-label");
  if (dot)   dot.className   = `dot ${data.ok ? "dot-online" : "dot-offline"}`;
  if (label) label.textContent = data.ok ? "Health OK" : `Health: ${data.issues.length} issues`;
}

// ── Socket.IO handlers (Irrigation tab) ──────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  if (typeof socket !== "undefined") {
    socket.on("pump_event", (data) => {
      // Update pulse result if fired manually
      const running = data.status === "started" || data.status === "all_started";
      const el = document.getElementById("pump-status-bar");
      if (el) {
        el.innerHTML = running
          ? `<span style="color:#4ade80;animation:pump-pulse 1s infinite">● Pumps running…</span>`
          : "";
      }
    });
  }
});
