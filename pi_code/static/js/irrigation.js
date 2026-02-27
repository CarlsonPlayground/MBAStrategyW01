/* ═══════════════════════════════════════════════════════════════
   Backyard Bucket Trial — Irrigation Tab
   ═══════════════════════════════════════════════════════════════ */

const DAY_NAMES_ORD = ["mon","tue","wed","thu","fri","sat","sun"];
const DAY_LABELS    = { mon:"Mon", tue:"Tue", wed:"Wed", thu:"Thu", fri:"Fri", sat:"Sat", sun:"Sun" };
const DAYLIGHT_START = 6;   // 6 AM
const DAYLIGHT_END   = 20;  // 8 PM

// ── Shared helpers ───────────────────────────────────────────────
function fmtDate(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString([], {month:"short", day:"numeric", year:"numeric"});
}
function fmtDateTime(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString([], {month:"short", day:"numeric", hour:"2-digit", minute:"2-digit"});
}

// ── Loading state helpers ────────────────────────────────────────
function spin(id, on) {
  const el = document.getElementById(id);
  if (!el) return;
  el.setAttribute("data-loading", on ? "1" : "0");
}

function showResult(id, msg, type = "ok") {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg;
  el.className = `irr-result ${type === "ok" ? "result-ok" : "result-err"}`;
  el.classList.remove("hidden");
  setTimeout(() => el.classList.add("hidden"), 6000);
}

// ── Deviation class ──────────────────────────────────────────────
function deviationClass(pct) {
  if (pct === null || pct === undefined) return "";
  const abs = Math.abs(pct);
  if (abs < 5)  return "dev-ok";
  if (abs < 15) return "dev-warn";
  return "dev-alert";
}

// ── Next / this Monday ───────────────────────────────────────────
function nextMonday(from = new Date()) {
  const d = new Date(from);
  const day = d.getDay();
  const daysUntilMon = day === 0 ? 1 : 8 - day;
  d.setDate(d.getDate() + daysUntilMon);
  return d.toISOString().slice(0, 10);
}
function thisMonday(from = new Date()) {
  const d = new Date(from);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

// ── Spread N pulses across daylight window ───────────────────────
function spreadTimes(n, startH, endH, minGapMin) {
  if (n === 0) return [];
  if (n === 1) return [`${String(Math.floor((startH+endH)/2)).padStart(2,"0")}:00`];
  const windowMin = (endH - startH) * 60;
  const gap = Math.max(minGapMin, Math.floor(windowMin / (n - 1)));
  return Array.from({length: n}, (_, i) => {
    const total = startH * 60 + i * gap;
    return `${String(Math.floor(total/60)).padStart(2,"0")}:${String(total%60).padStart(2,"0")}`;
  });
}

// ── Client-side plan math (mirrors et_planner.py) ────────────────
function calcPlan(etc, flowRateInPerSec, pulseDurSec, pulseGapMin, days, efficiency) {
  const gross = etc / efficiency;
  const daily = gross / days.length;
  const inchesPerPulse = flowRateInPerSec * pulseDurSec;
  if (inchesPerPulse <= 0) return null;
  const pulses = Math.max(1, Math.ceil(daily / inchesPerPulse));
  const actualDaily = pulses * inchesPerPulse;
  const times = spreadTimes(pulses, DAYLIGHT_START, DAYLIGHT_END, pulseGapMin);

  const plan = {};
  DAY_NAMES_ORD.forEach(d => {
    if (days.includes(d)) {
      plan[d] = {
        irrigate: true,
        pulses,
        inches_per_pulse: inchesPerPulse,
        total_inches: actualDaily,
        times,
      };
    } else {
      plan[d] = { irrigate: false, pulses: 0, inches_per_pulse: 0, total_inches: 0, times: [] };
    }
  });

  return {
    plan,
    summary: {
      etc_inches: etc,
      gross_inches: gross,
      total_applied_inches: actualDaily * days.length,
      pulses_per_day: pulses,
      inches_per_pulse: inchesPerPulse,
      pulse_duration_sec: pulseDurSec,
      pulse_interval_min: pulseGapMin,
      flow_rate_in_per_sec: flowRateInPerSec,
      application_efficiency: efficiency,
    },
  };
}

// ── State ────────────────────────────────────────────────────────
let _activeFlowRate = null;  // best available flow rate (avg across calibrated buckets)
let _activeFlowRates = {};   // per-bucket

// ── Init ─────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  const nextMon = nextMonday();
  const thisWeek = thisMonday();
  const el1 = document.getElementById("et-week");
  const el2 = document.getElementById("plan-week");
  if (el1) el1.value = nextMon;
  if (el2) el2.value = nextMon;

  // Live ETc preview while typing
  ["et-inches","et-kc"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", updateETCPreview);
  });
  // Auto-sync crop and week from ET form to plan form
  document.getElementById("et-crop")?.addEventListener("input", () => {
    const p = document.getElementById("plan-crop");
    if (p && !p.value) p.value = document.getElementById("et-crop").value;
  });
  document.getElementById("et-week")?.addEventListener("change", () => {
    const p = document.getElementById("plan-week");
    if (p) p.value = document.getElementById("et-week").value;
  });

  // Bin diameter calculator
  document.getElementById("cal-bin-diameter")?.addEventListener("input", updateBinCalc);
  document.getElementById("cal-bin-depth")?.addEventListener("input", updateBinCalc);
  document.getElementById("cal-bucket-btn")?.addEventListener("click", () => {
    document.getElementById("cal-calculator").classList.toggle("hidden");
  });
});

function initIrrigationTab() {
  loadFlowRates().then(() => {
    // Auto-preview plan once flow rate is loaded and ETc is pre-filled
    if (_activeFlowRate) updatePlanPreview();
  });
  loadCalibrations();
  loadETHistory();
  loadActivePlan();
  loadPlanHistory();
  loadWeekProgress();
}

// ── Bin area calculator ──────────────────────────────────────────
function updateBinCalc() {
  const diam  = parseFloat(document.getElementById("cal-bin-diameter")?.value) || 0;
  const vol   = parseFloat(document.getElementById("cal-bin-depth")?.value)    || 0;   // ml collected
  const area  = diam > 0 ? Math.PI * (diam / 2) * (diam / 2) : 0;   // sq inches
  const areaSqft = area / 144;
  const depthIn  = vol > 0 && area > 0 ? (vol / 29.574 / areaSqft / 12) : 0;  // ml→oz / area_sqft / 12 = feet, then ×12=inches

  const areaEl  = document.getElementById("calc-area");
  const depthEl = document.getElementById("calc-depth");
  const copyBtn = document.getElementById("calc-copy");
  if (areaEl)  areaEl.textContent  = areaSqft > 0 ? `${areaSqft.toFixed(3)} ft²` : "—";
  if (depthEl) depthEl.textContent = depthIn  > 0 ? `${depthIn.toFixed(5)} in`   : "—";
  if (copyBtn && depthIn > 0) {
    copyBtn.onclick = () => {
      const v = document.getElementById("cal-volume");
      if (v) { v.value = depthIn.toFixed(5); v.focus(); }
      document.getElementById("cal-calculator").classList.add("hidden");
    };
  }
}

// ── ETc preview while typing ─────────────────────────────────────
function updateETCPreview() {
  const et  = parseFloat(document.getElementById("et-inches")?.value) || 0;
  const kc  = parseFloat(document.getElementById("et-kc")?.value)     || 1.0;
  const etc = (et * kc).toFixed(4);
  const el  = document.getElementById("etc-preview");
  const val = document.getElementById("etc-value");
  if (el && val) {
    val.textContent = `${etc} in/week`;
    el.classList.remove("hidden");
    const p = document.getElementById("plan-etc");
    if (p) p.value = etc;
  }
}

// ── Week progress widget ─────────────────────────────────────────
async function loadWeekProgress() {
  const el = document.getElementById("week-progress");
  if (!el) return;
  el.setAttribute("data-loading", "1");
  try {
    const [planRes, eventsRes] = await Promise.all([
      fetch("/api/irrigation/plan/active"),
      fetch("/api/irrigation/events?plan_id="),
    ]);
    const plan   = await planRes.json();
    const events = planRes.ok && plan.id
      ? await (await fetch(`/api/irrigation/events?plan_id=${plan.id}`)).json()
      : [];

    el.setAttribute("data-loading", "0");
    if (!plan || !plan.id) {
      el.innerHTML = `<p class="text-gray-600 text-xs text-center py-2">No active plan this week.</p>`;
      return;
    }

    const planned = plan.total_planned_inches || 0;
    const actuals = events.filter(e => e.event_type === "actual");
    const applied = actuals.reduce((sum, e) => sum + (e.actual_inches || 0), 0);
    const pct     = planned > 0 ? Math.min(100, (applied / planned) * 100) : 0;
    const dev     = planned > 0 ? ((applied - planned) / planned * 100).toFixed(1) : null;
    const devClass = dev === null ? "" : Math.abs(dev) < 5 ? "dev-ok" : Math.abs(dev) < 15 ? "dev-warn" : "dev-alert";
    const fillColor = pct < 50 ? "#3b82f6" : pct < 90 ? "#22c55e" : "#f59e0b";

    // Daily breakdown mini-bars: per-day planned vs actual
    const pj = plan.plan_json || {};
    const maxDayIn = Math.max(...DAY_NAMES_ORD.map(d => pj[d]?.total_inches || 0), 0.001);
    const dailyActuals = {};   // day → applied inches
    actuals.forEach(e => {
      const note = (e.notes || "").toLowerCase();
      // notes field holds the day name from _log_planned_events
      const dayKey = DAY_NAMES_ORD.find(d => note.startsWith(d));
      if (dayKey) {
        dailyActuals[dayKey] = (dailyActuals[dayKey] || 0) + (e.actual_inches || 0);
      }
    });
    const miniBarHtml = DAY_NAMES_ORD.map(d => {
      const dayPlan = pj[d] || {};
      const plannedIn = dayPlan.total_inches || 0;
      const actualIn  = dailyActuals[d]     || 0;
      const planPct   = maxDayIn > 0 ? (plannedIn / maxDayIn) * 100 : 0;
      const actPct    = plannedIn > 0 ? Math.min(100, (actualIn / plannedIn) * 100) : 0;
      const active    = dayPlan.irrigate;
      return `
        <div class="wp-day-col ${active ? "" : "wp-day-rest"}" title="${DAY_LABELS[d]}: planned ${plannedIn.toFixed(4)}in, applied ${actualIn.toFixed(4)}in">
          <div class="wp-day-bar-outer" style="height:${planPct.toFixed(0)}%">
            <div class="wp-day-bar-inner" style="height:${actPct.toFixed(0)}%"></div>
          </div>
          <div class="wp-day-label">${DAY_LABELS[d].slice(0,1)}</div>
        </div>`;
    }).join("");

    el.innerHTML = `
      <div class="week-progress-inner">
        <div class="week-progress-labels">
          <span class="text-xs font-semibold text-gray-200">
            Week of ${fmtDate(plan.week_start_date)}
            ${plan.crop_name ? `<span class="text-green-400 ml-1">${plan.crop_name}</span>` : ""}
          </span>
          <div class="flex items-center gap-3">
            <span class="text-xs text-gray-400">
              Applied <b class="text-white">${applied.toFixed(3)}</b> /
              <b>${planned.toFixed(3)} in</b>
            </span>
            ${dev !== null ? `<span class="dev-badge ${devClass}">${parseFloat(dev)>0?"+":""}${dev}%</span>` : ""}
          </div>
        </div>
        <div class="week-progress-bar-track">
          <div class="week-progress-bar-fill" style="width:${pct.toFixed(1)}%;background:${fillColor}"></div>
        </div>
        <div class="wp-daily-bars">${miniBarHtml}</div>
        <div class="week-progress-sub">
          <span class="text-gray-600 text-xs">ETc target: ${plan.etc_inches} in</span>
          <span class="text-gray-600 text-xs">${actuals.length} pulses fired</span>
          <span class="text-gray-600 text-xs">${plan.pulses_per_day} pulses/day × ${plan.pulse_duration_seconds}s</span>
        </div>
      </div>
    `;
  } catch(e) {
    el.setAttribute("data-loading", "0");
    el.innerHTML = `<p class="text-gray-600 text-xs py-2">Could not load week progress.</p>`;
  }
}

// ── Pump calibration ─────────────────────────────────────────────
async function submitCalibration() {
  const bucket   = document.getElementById("cal-bucket").value;
  const duration = parseFloat(document.getElementById("cal-duration").value);
  const volume   = parseFloat(document.getElementById("cal-volume").value);
  const notes    = document.getElementById("cal-notes").value;

  if (!duration || duration <= 0) { showResult("cal-result","Duration must be > 0","err"); return; }
  if (!volume   || volume   <= 0) { showResult("cal-result","Volume must be > 0","err"); return; }

  spin("cal-submit-btn", true);
  const res  = await fetch("/api/pump/calibrate", {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({bucket_id:bucket, duration_seconds:duration, volume_inches:volume, notes}),
  });
  spin("cal-submit-btn", false);
  const data = await res.json();
  if (data.status === "ok") {
    const rate = data.flow_rate_in_per_sec;
    showResult("cal-result",
      `✓ Flow rate: ${rate.toFixed(6)} in/s (${(rate*60).toFixed(4)} in/min)`, "ok");
    toast(`Calibration saved: ${rate.toFixed(5)} in/s`, "success");
    document.getElementById("cal-volume").value = "";
    document.getElementById("cal-notes").value  = "";
    loadFlowRates();
    loadCalibrations();
    loadWeekProgress();
  } else {
    showResult("cal-result", `✗ ${data.error || "Error"}`, "err");
  }
}

async function loadFlowRates() {
  const res  = await fetch("/api/pump/flow_rate").catch(() => null);
  if (!res) return;
  const data = await res.json();
  _activeFlowRates = {};
  let totalRate = 0, count = 0;
  Object.entries(data).forEach(([bid, info]) => {
    if (info.calibrated && info.flow_rate_in_per_sec) {
      _activeFlowRates[bid] = info.flow_rate_in_per_sec;
      totalRate += info.flow_rate_in_per_sec;
      count++;
    }
  });
  _activeFlowRate = count > 0 ? totalRate / count : null;

  const el = document.getElementById("flow-rate-cards");
  if (!el) return;
  el.innerHTML = Object.entries(data).map(([bid, info]) => `
    <div class="flow-card ${info.calibrated ? "" : "uncalibrated"}">
      <div class="flow-card-label">${bid.replace("bucket","Bucket ")}</div>
      <div class="flow-card-val">
        ${info.calibrated
          ? `${info.flow_rate_in_per_sec.toFixed(5)}<span class="flow-unit"> in/s</span>`
          : `<span class="text-yellow-500 text-sm">Not calibrated</span>`}
      </div>
      <div class="flow-card-sub">
        ${info.calibrated
          ? `${info.flow_rate_in_per_min?.toFixed(4)} in/min`
          : `Run a calibration →`}
      </div>
    </div>
  `).join("");

  // Update plan builder flow rate indicator
  const flowEl = document.getElementById("plan-flow-rate-display");
  if (flowEl) {
    flowEl.textContent = _activeFlowRate
      ? `Using avg flow rate: ${_activeFlowRate.toFixed(6)} in/s`
      : "⚠ No calibrations yet — calibrate at least one bucket first";
    flowEl.className = _activeFlowRate ? "flow-rate-using ok" : "flow-rate-using warn";
  }
}

async function loadCalibrations() {
  const el = document.getElementById("cal-history-list");
  if (!el) return;
  el.setAttribute("data-loading", "1");
  const res  = await fetch("/api/pump/calibrations");
  const rows = await res.json();
  el.setAttribute("data-loading", "0");
  if (!rows.length) {
    el.innerHTML = "<p class='text-gray-600 text-sm text-center py-3'>No calibrations yet.</p>";
    return;
  }
  el.innerHTML = `
    <table class="irr-table w-full text-xs">
      <thead><tr>
        <th>Date</th><th>Bucket</th><th>Duration</th>
        <th>Volume (in)</th><th>Flow Rate</th><th>Active</th><th>Notes</th>
      </tr></thead>
      <tbody>
        ${rows.map(r => `
          <tr>
            <td>${fmtDateTime(r.timestamp)}</td>
            <td>${r.bucket_id}</td>
            <td>${r.duration_seconds}s</td>
            <td>${parseFloat(r.volume_inches).toFixed(5)}</td>
            <td class="font-mono">${parseFloat(r.flow_rate_in_per_sec).toFixed(6)} in/s</td>
            <td>${r.is_active ? '<span class="badge-ok">✓ active</span>' : '<span class="text-gray-600">—</span>'}</td>
            <td class="text-gray-500">${r.notes || ""}</td>
          </tr>`).join("")}
      </tbody>
    </table>`;
}

// ── ET input ─────────────────────────────────────────────────────
async function submitETEntry() {
  const week  = document.getElementById("et-week").value;
  const et    = parseFloat(document.getElementById("et-inches").value);
  const kc    = parseFloat(document.getElementById("et-kc").value) || 1.0;
  const crop  = document.getElementById("et-crop").value;
  const notes = document.getElementById("et-notes").value;

  if (!week)       { showResult("et-result","Week start date is required.","err"); return; }
  if (!et || et<=0){ showResult("et-result","ET inches must be > 0.","err");       return; }

  spin("et-submit-btn", true);
  const res  = await fetch("/api/et/weekly", {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({week_start_date:week, et_inches:et, kc, crop_name:crop, notes}),
  });
  spin("et-submit-btn", false);
  const data = await res.json();
  if (data.status === "ok") {
    showResult("et-result",
      `✓ ETc = ${data.etc_inches.toFixed(4)} in/week (ET ${et} × Kc ${kc})`, "ok");
    const planEtc  = document.getElementById("plan-etc");
    const planCrop = document.getElementById("plan-crop");
    if (planEtc)  planEtc.value  = data.etc_inches;
    if (planCrop && crop) planCrop.value = crop;
    toast(`ET entry saved — ETc = ${data.etc_inches.toFixed(4)} in/week`, "success");
    loadETHistory();
    // Refresh preview if etc is set
    if (_activeFlowRate) updatePlanPreview();
  } else {
    showResult("et-result", `✗ ${data.error || "Error"}`, "err");
  }
}

async function loadETHistory() {
  const el = document.getElementById("et-history-list");
  if (!el) return;
  el.setAttribute("data-loading", "1");
  const res  = await fetch("/api/et/weekly");
  const rows = await res.json();
  el.setAttribute("data-loading", "0");
  if (!rows.length) {
    el.innerHTML = "<p class='text-gray-600 text-sm text-center py-3'>No ET entries yet.</p>";
    return;
  }
  el.innerHTML = `
    <table class="irr-table w-full text-xs">
      <thead><tr>
        <th>Week of</th><th>ET (in/wk)</th><th>Crop</th>
        <th>Kc</th><th>ETc (in/wk)</th><th>Notes</th><th>Entered</th>
      </tr></thead>
      <tbody>
        ${rows.map(r => `
          <tr>
            <td>${fmtDate(r.week_start_date)}</td>
            <td>${parseFloat(r.et_inches).toFixed(3)}</td>
            <td>${r.crop_name || "—"}</td>
            <td>${parseFloat(r.kc).toFixed(2)}</td>
            <td class="font-semibold text-green-400">${parseFloat(r.etc_inches).toFixed(4)}</td>
            <td class="text-gray-500">${r.notes || ""}</td>
            <td>${fmtDateTime(r.created_at)}</td>
          </tr>`).join("")}
      </tbody>
    </table>`;
}

// ── Plan builder ─────────────────────────────────────────────────
function getSelectedDays() {
  return Array.from(document.querySelectorAll("#plan-days input:checked")).map(cb => cb.value);
}

// Live preview: client-side only, no API call
function updatePlanPreview() {
  const etc  = parseFloat(document.getElementById("plan-etc")?.value);
  const dur  = parseInt(document.getElementById("plan-pulse-dur")?.value)  || 30;
  const gap  = parseInt(document.getElementById("plan-pulse-gap")?.value)  || 60;
  const eff  = parseFloat(document.getElementById("plan-eff")?.value)      || 0.9;
  const days = getSelectedDays();

  if (!etc || etc <= 0 || !_activeFlowRate || !days.length) return;

  const result = calcPlan(etc, _activeFlowRate, dur, gap, days, eff);
  if (result) renderPlanPreview(result.plan, result.summary);
}

// Wire up live preview
document.addEventListener("DOMContentLoaded", () => {
  ["plan-etc","plan-pulse-dur","plan-pulse-gap","plan-eff"].forEach(id => {
    document.getElementById(id)?.addEventListener("input", updatePlanPreview);
  });
  document.getElementById("plan-days")?.addEventListener("change", updatePlanPreview);
});

function previewPlan() {
  const etc  = parseFloat(document.getElementById("plan-etc")?.value);
  const dur  = parseInt(document.getElementById("plan-pulse-dur")?.value)  || 30;
  const gap  = parseInt(document.getElementById("plan-pulse-gap")?.value)  || 60;
  const eff  = parseFloat(document.getElementById("plan-eff")?.value)      || 0.9;
  const days = getSelectedDays();

  if (!etc || etc <= 0) { toast("Enter ETc inches first.", "warning"); return; }
  if (!_activeFlowRate)  { toast("Calibrate a pump first — no flow rate available.", "warning"); return; }
  if (!days.length)      { toast("Select at least one irrigation day.", "warning"); return; }

  const result = calcPlan(etc, _activeFlowRate, dur, gap, days, eff);
  if (!result) { toast("Could not calculate plan — check inputs.", "error"); return; }
  renderPlanPreview(result.plan, result.summary);
  toast("Preview calculated — click Create Plan to save.", "success");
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

  if (!week)        { showResult("plan-result","Enter a week start date.","err"); return; }
  if (!etc || etc<=0){ showResult("plan-result","ETc must be > 0.","err");        return; }
  if (!days.length) { showResult("plan-result","Select at least one day.","err"); return; }

  spin("plan-submit-btn", true);
  const res  = await fetch("/api/irrigation/plan", {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({
      week_start_date: week, et_inches: etc, kc: 1.0,
      crop_name: crop, pulse_duration_seconds: dur,
      pulse_interval_minutes: gap, irrigation_days: days,
      application_efficiency: eff, notes,
    }),
  });
  spin("plan-submit-btn", false);
  const data = await res.json();
  if (data.status === "ok") {
    const s = data.summary;
    showResult("plan-result",
      `✓ Plan #${data.plan.id} created. ` +
      `${s.pulses_per_day} pulses/day × ${dur}s = ` +
      `${s.total_applied_inches?.toFixed(3)} in total applied.`, "ok");
    renderPlanPreview(data.plan.plan_json, s);
    toast(`Irrigation plan created for week of ${week}`, "success");
    loadActivePlan();
    loadPlanHistory();
    loadWeekProgress();
  } else {
    showResult("plan-result", `✗ ${data.error || "Error creating plan"}`, "err");
    toast(`Plan failed: ${data.error}`, "error");
  }
}

// ── Plan preview renderer ─────────────────────────────────────────
function renderPlanPreview(planJson, summary = {}) {
  const el = document.getElementById("plan-preview");
  if (!el) return;

  const maxInches = Math.max(...DAY_NAMES_ORD.map(d => planJson[d]?.total_inches || 0), 0.001);

  const dayCells = DAY_NAMES_ORD.map(d => {
    const day = planJson[d] || {};
    if (!day.irrigate) return `
      <div class="plan-day-cell plan-day-off">
        <div class="plan-day-name">${DAY_LABELS[d]}</div>
        <div class="text-gray-600 text-xs mt-1">Rest</div>
      </div>`;
    const fillPct = maxInches > 0 ? (day.total_inches / maxInches) * 100 : 0;
    const timeStr = day.times?.length > 1
      ? `${day.times[0]} – ${day.times[day.times.length-1]}`
      : (day.times?.[0] || "");
    return `
      <div class="plan-day-cell">
        <div class="plan-day-name">${DAY_LABELS[d]}</div>
        <div class="plan-day-bar-wrap">
          <div class="plan-day-bar-fill" style="width:${fillPct.toFixed(0)}%"></div>
        </div>
        <div class="plan-day-val">${day.pulses} pulse${day.pulses!==1?"s":""}</div>
        <div class="plan-day-sub">${(day.total_inches).toFixed(4)} in/day</div>
        <div class="plan-day-sub text-gray-500 text-xs">${timeStr}</div>
      </div>`;
  }).join("");

  const total = summary.total_applied_inches ?? 0;
  const etc   = summary.etc_inches ?? 0;
  const pct   = etc > 0 ? (total / etc * 100).toFixed(0) : 0;

  el.innerHTML = `
    <div class="plan-preview-header">
      <div class="plan-stat">
        <span class="plan-stat-label">ETc target</span>
        <span class="plan-stat-val text-green-400">${etc.toFixed(3)} in</span>
      </div>
      <div class="plan-stat">
        <span class="plan-stat-label">Total applied</span>
        <span class="plan-stat-val text-blue-400">${total.toFixed(3)} in</span>
        <span class="plan-stat-sub">${pct}% of ETc</span>
      </div>
      <div class="plan-stat">
        <span class="plan-stat-label">Pulses / day</span>
        <span class="plan-stat-val">${summary.pulses_per_day ?? "—"}</span>
      </div>
      <div class="plan-stat">
        <span class="plan-stat-label">Per pulse</span>
        <span class="plan-stat-val text-sky-400">${summary.inches_per_pulse?.toFixed(5) ?? "—"} in</span>
      </div>
      <div class="plan-stat">
        <span class="plan-stat-label">Pulse duration</span>
        <span class="plan-stat-val">${summary.pulse_duration_sec ?? summary.pulse_duration_seconds ?? "—"}s</span>
      </div>
      <div class="plan-stat">
        <span class="plan-stat-label">App. efficiency</span>
        <span class="plan-stat-val">${((summary.application_efficiency ?? 0.9)*100).toFixed(0)}%</span>
      </div>
    </div>
    <div class="plan-days-row">${dayCells}</div>
  `;
  el.classList.remove("hidden");
}

// ── Active plan ───────────────────────────────────────────────────
async function loadActivePlan() {
  const sec  = document.getElementById("active-plan-section");
  const card = document.getElementById("active-plan-card");
  if (!sec || !card) return;

  card.setAttribute("data-loading", "1");
  const res  = await fetch("/api/irrigation/plan/active");
  const plan = await res.json();
  card.setAttribute("data-loading", "0");

  if (!plan || !plan.id) {
    sec.classList.add("hidden");
    return;
  }
  sec.classList.remove("hidden");
  renderActivePlanCard(plan, card);
}

function renderActivePlanCard(plan, container) {
  const pj       = plan.plan_json || {};
  const maxInches = Math.max(...DAY_NAMES_ORD.map(d => pj[d]?.total_inches || 0), 0.001);

  const dayCells = DAY_NAMES_ORD.map(d => {
    const day = pj[d] || {};
    if (!day.irrigate) return `
      <div class="plan-day-cell plan-day-off">
        <div class="plan-day-name">${DAY_LABELS[d]}</div>
        <div class="text-gray-600 text-xs mt-1">Rest</div>
      </div>`;
    const fillPct = maxInches > 0 ? (day.total_inches / maxInches) * 100 : 0;
    const skipBtns = Array.from({length: day.pulses}, (_,i) => `
      <button class="btn-mini-skip" onclick="skipPulse(${plan.id},'${d}',${i+1})"
        title="Skip pulse ${i+1} on ${DAY_LABELS[d]}">skip p${i+1}</button>
    `).join("");
    return `
      <div class="plan-day-cell">
        <div class="plan-day-name">${DAY_LABELS[d]}</div>
        <div class="plan-day-bar-wrap">
          <div class="plan-day-bar-fill" style="width:${fillPct.toFixed(0)}%"></div>
        </div>
        <div class="plan-day-val">${day.pulses} × ${plan.pulse_duration_seconds}s</div>
        <div class="plan-day-sub">${day.total_inches?.toFixed(4)} in</div>
        <div class="plan-day-sub text-gray-500 text-xs">${(day.times||[]).join(" · ")}</div>
        <div class="plan-day-actions mt-1">${skipBtns}</div>
      </div>`;
  }).join("");

  container.innerHTML = `
    <div class="flex items-center flex-wrap gap-3 mb-3">
      <div>
        <span class="text-sm font-semibold text-white">Plan #${plan.id}</span>
        <span class="text-xs text-gray-500 ml-2">week of ${fmtDate(plan.week_start_date)}</span>
        ${plan.crop_name ? `<span class="ml-2 text-xs text-green-400">🌱 ${plan.crop_name}</span>` : ""}
      </div>
      <span class="plan-status-badge status-${plan.status} ml-auto">${plan.status}</span>
    </div>
    <div class="plan-preview-header mb-3">
      <div class="plan-stat">
        <span class="plan-stat-label">ETc</span>
        <span class="plan-stat-val text-green-400">${plan.etc_inches} in/wk</span>
      </div>
      <div class="plan-stat">
        <span class="plan-stat-label">Planned total</span>
        <span class="plan-stat-val text-blue-400">${plan.total_planned_inches} in</span>
      </div>
      <div class="plan-stat">
        <span class="plan-stat-label">Pulses/day</span>
        <span class="plan-stat-val">${plan.pulses_per_day}</span>
      </div>
      <div class="plan-stat">
        <span class="plan-stat-label">Pulse dur.</span>
        <span class="plan-stat-val">${plan.pulse_duration_seconds}s</span>
      </div>
    </div>
    <div class="plan-days-row">${dayCells}</div>
    <div class="flex gap-2 mt-4 flex-wrap">
      <button onclick="showPlanEditModal(${plan.id})" class="btn-secondary text-xs">✏️ Adjust Plan</button>
      <button onclick="verifyPlan(${plan.id})" class="btn-secondary text-xs text-green-400">✓ Verify vs Actual</button>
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

  const devClass  = deviationClass(data.deviation_pct);
  const dailyRows = Object.entries(data.daily || {}).map(([day, d]) => {
    const dayDev = d.planned_inches > 0
      ? ((d.actual_inches - d.planned_inches) / d.planned_inches * 100).toFixed(1)
      : null;
    const dc = deviationClass(dayDev ? parseFloat(dayDev) : null);
    return `
      <tr>
        <td>${DAY_LABELS[day] || day}</td>
        <td>${d.planned_inches?.toFixed(4) || "—"}</td>
        <td>${d.actual_inches?.toFixed(4)  || "—"}</td>
        <td><span class="dev-badge ${dc}">${dayDev !== null ? `${parseFloat(dayDev)>0?"+":""}${dayDev}%` : "—"}</span></td>
        <td>${d.pulses_planned || 0}</td>
        <td>${d.pulses_actual  || 0}</td>
      </tr>`;
  }).join("");

  const html = `
    <div class="verify-card">
      <div class="verify-header">
        <span class="text-sm font-semibold">Verification — Plan #${planId}</span>
        <span class="dev-badge ${devClass}">
          ${data.deviation_pct !== undefined
            ? `${data.deviation_pct > 0 ? "+" : ""}${data.deviation_pct}% overall`
            : "No actuals yet"}
        </span>
      </div>
      <div class="flex gap-6 text-xs mt-2 mb-3 flex-wrap">
        <span>ETc: <b>${data.etc_inches} in</b></span>
        <span>Planned: <b class="text-blue-400">${data.total_planned_inches} in</b></span>
        <span>Actual: <b class="text-green-400">${data.total_actual_inches} in</b></span>
      </div>
      <table class="irr-table w-full text-xs">
        <thead><tr>
          <th>Day</th><th>Planned (in)</th><th>Actual (in)</th>
          <th>Deviation</th><th>Pulses Pl.</th><th>Pulses Act.</th>
        </tr></thead>
        <tbody>${dailyRows}</tbody>
      </table>
    </div>`;

  const container = document.getElementById(`verify-result-${planId}`);
  if (container) {
    container.innerHTML = html;
    container.classList.remove("hidden");
  }
}

// ── Mid-plan adjustment modal ─────────────────────────────────────
function showPlanEditModal(planId) {
  document.getElementById("plan-edit-modal")?.remove();
  const modal = document.createElement("div");
  modal.id = "plan-edit-modal";
  modal.className = "modal-overlay";
  modal.innerHTML = `
    <div class="modal-box">
      <div class="modal-header">
        <span class="font-semibold text-white">✏️ Adjust Plan #${planId}</span>
        <button onclick="document.getElementById('plan-edit-modal').remove()" class="modal-close">✕</button>
      </div>
      <p class="text-xs text-gray-500 mb-4">Changes take effect immediately — pulse scheduler reloads.</p>
      <div class="irr-form-row">
        <div class="irr-field">
          <label class="field-label">Pulse Duration (sec)</label>
          <input id="edit-pulse-dur" type="number" min="5" class="field-input w-24" />
        </div>
        <div class="irr-field">
          <label class="field-label">Pulses Per Day</label>
          <input id="edit-pulses-per-day" type="number" min="1" class="field-input w-20" />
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
          <input id="edit-notes" type="text" placeholder="reason for change…" class="field-input" />
        </div>
      </div>
      <div class="flex gap-3 mt-4">
        <button id="save-edit-btn" onclick="savePlanEdit(${planId})" class="btn-primary">Save Changes</button>
        <button onclick="document.getElementById('plan-edit-modal').remove()" class="btn-secondary">Cancel</button>
      </div>
      <div id="edit-result" class="irr-result hidden mt-3"></div>
    </div>`;
  document.body.appendChild(modal);

  fetch(`/api/irrigation/plan/${planId}`)
    .then(r => r.json())
    .then(p => {
      document.getElementById("edit-pulse-dur").value     = p.pulse_duration_seconds || 30;
      document.getElementById("edit-pulses-per-day").value = p.pulses_per_day || 1;
      document.getElementById("edit-status").value         = p.status || "active";
    })
    .catch(() => {});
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

  spin("save-edit-btn", true);
  const res  = await fetch(`/api/irrigation/plan/${planId}`, {
    method: "PUT",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify(body),
  });
  spin("save-edit-btn", false);
  const data = await res.json();
  if (data.status === "ok") {
    toast(`Plan #${planId} updated`, "success");
    document.getElementById("plan-edit-modal")?.remove();
    loadActivePlan();
    loadPlanHistory();
    loadWeekProgress();
  } else {
    showResult("edit-result", data.error || "Update failed", "err");
  }
}

// ── Skip pulse ────────────────────────────────────────────────────
function skipPulse(planId, day, pulseNumber) {
  // Use a small modal instead of prompt()
  const existing = document.getElementById("skip-modal");
  if (existing) existing.remove();
  const m = document.createElement("div");
  m.id = "skip-modal";
  m.className = "modal-overlay";
  m.innerHTML = `
    <div class="modal-box" style="max-width:380px">
      <div class="modal-header">
        <span class="font-semibold text-white">Skip Pulse ${pulseNumber} — ${DAY_LABELS[day]}</span>
        <button onclick="document.getElementById('skip-modal').remove()" class="modal-close">✕</button>
      </div>
      <div class="irr-field mt-3">
        <label class="field-label">Reason (optional)</label>
        <input id="skip-reason" type="text" placeholder="e.g. rain, soil saturated…" class="field-input" autofocus />
      </div>
      <div class="flex gap-3 mt-4">
        <button onclick="confirmSkipPulse(${planId},'${day}',${pulseNumber})" class="btn-primary bg-yellow-700 hover:bg-yellow-600">Skip This Pulse</button>
        <button onclick="document.getElementById('skip-modal').remove()" class="btn-secondary">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(m);
  m.querySelector("#skip-reason").focus();
}

async function confirmSkipPulse(planId, day, pulseNumber) {
  const reason = document.getElementById("skip-reason")?.value || "";
  document.getElementById("skip-modal")?.remove();
  const res  = await fetch(`/api/irrigation/plan/${planId}/skip`, {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({day, pulse_number: pulseNumber, reason}),
  });
  const data = await res.json();
  toast(data.status === "ok"
    ? `Pulse ${pulseNumber} on ${DAY_LABELS[day]} marked skipped`
    : (data.error || "Skip failed"),
    data.status === "ok" ? "success" : "error");
}

// ── Manual pulse ──────────────────────────────────────────────────
async function fireManualPulse() {
  const bucket   = document.getElementById("pulse-bucket").value;
  const duration = parseInt(document.getElementById("pulse-duration").value) || 30;
  const targets  = bucket === "all" ? ["bucket1","bucket2","bucket3"] : [bucket];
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
        `✓ ${bid}: ${duration}s → ${ev.actual_inches?.toFixed(5) || "?"} in applied`, "ok");
      toast(`Pulse fired on ${bid}`, "success");
      loadWeekProgress();
    } else {
      toast(data.error || "Pulse failed", "error");
    }
  }
}

// ── Plan history ──────────────────────────────────────────────────
async function loadPlanHistory() {
  const el = document.getElementById("plan-history-list");
  if (!el) return;
  el.setAttribute("data-loading", "1");
  const res   = await fetch("/api/irrigation/plan");
  const plans = await res.json();
  el.setAttribute("data-loading", "0");
  if (!plans.length) {
    el.innerHTML = "<p class='text-gray-600 text-sm text-center py-4'>No plans yet.</p>";
    return;
  }
  el.innerHTML = plans.map(p => `
    <div class="irr-card plan-history-card">
      <div class="flex items-center flex-wrap gap-2 mb-2">
        <span class="text-sm font-semibold text-white">Plan #${p.id}</span>
        <span class="text-xs text-gray-500">week of ${fmtDate(p.week_start_date)}</span>
        ${p.crop_name ? `<span class="text-xs text-green-400">🌱 ${p.crop_name}</span>` : ""}
        <span class="plan-status-badge status-${p.status} ml-auto">${p.status}</span>
      </div>
      <div class="flex gap-4 text-xs text-gray-400 flex-wrap mb-2">
        <span>ETc: <b class="text-green-400">${p.etc_inches} in</b></span>
        <span>Planned: <b class="text-blue-400">${p.total_planned_inches} in</b></span>
        <span>${p.pulses_per_day} × ${p.pulse_duration_seconds}s</span>
        <span>Created: ${fmtDateTime(p.created_at)}</span>
      </div>
      <div class="flex gap-2 flex-wrap">
        <button onclick="verifyPlan(${p.id})" class="btn-secondary text-xs">✓ Verify</button>
        ${p.status === "active" ? `<button onclick="showPlanEditModal(${p.id})" class="btn-secondary text-xs">✏️ Adjust</button>` : ""}
      </div>
      <div id="verify-result-${p.id}" class="hidden mt-3"></div>
    </div>`).join("");
}

// ── Health check (also called from Settings tab) ──────────────────
async function loadHealthCheck() {
  const res  = await fetch("/api/health");
  const data = await res.json();
  const el   = document.getElementById("health-detail");
  if (!el) return;

  const dot   = document.getElementById("health-dot");
  const label = document.getElementById("health-label");
  if (dot)   dot.className   = `dot ${data.ok ? "dot-online" : "dot-offline"}`;
  if (label) label.textContent = data.ok ? "Health OK" : `Health: ${data.issues?.length} issue${data.issues?.length!==1?"s":""}`;

  const sensorRows = Object.entries(data.sensors || {}).map(([bid, s]) => {
    const icon = s.status === "online" ? "🟢" : s.status === "offline" ? "🔴" : "⚪";
    return `<div class="health-row">${icon} <b>${bid}</b>: ${s.status}
      ${s.last_seen_ago !== undefined ? `<span class="text-gray-600">(${s.last_seen_ago}s ago)</span>` : ""}</div>`;
  }).join("") || "<div class='text-gray-600 text-xs'>No heartbeats yet</div>";

  const calRows = Object.entries(data.calibrations || {}).map(([bid, c]) => {
    const icon = c.calibrated ? "🟢" : "🟡";
    return `<div class="health-row">${icon} <b>${bid}</b>: ${
      c.calibrated ? `${parseFloat(c.flow_rate_in_per_sec).toFixed(6)} in/s` : "Not calibrated"
    }</div>`;
  }).join("") || "<div class='text-gray-600 text-xs'>No calibrations</div>";

  const issues = data.issues?.length
    ? `<div class="health-issues">${data.issues.map(i=>`<div>⚠️ ${i}</div>`).join("")}</div>`
    : `<div class="text-green-400 text-sm">✓ All systems OK</div>`;

  el.innerHTML = `
    <div class="health-grid">
      <div>
        <div class="health-section-label">System</div>
        <div class="health-row">${data.ok ? "🟢" : "🔴"} Overall: ${data.ok ? "OK" : "Issues"}</div>
        <div class="health-row">${data.mqtt_connected ? "🟢" : "🔴"} MQTT: ${data.mqtt_connected ? "Connected" : "Disconnected"}</div>
        ${data.active_plan
          ? `<div class="health-row">📋 Plan #${data.active_plan.id} (${data.active_plan.week_start_date})</div>`
          : `<div class="health-row text-gray-600">No active plan</div>`}
        ${data.current_phase
          ? `<div class="health-row">🌿 ${data.current_phase.phase_name}</div>` : ""}
      </div>
      <div><div class="health-section-label">Sensor Nodes</div>${sensorRows}</div>
      <div><div class="health-section-label">Pump Calibration</div>${calRows}</div>
      <div><div class="health-section-label">Issues</div>${issues}</div>
    </div>
    <div class="text-xs text-gray-600 mt-2">Checked: ${fmtDateTime(data.timestamp)}</div>`;
}

// ── Socket.IO ─────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  if (typeof socket !== "undefined") {
    socket.on("pump_event", () => loadWeekProgress());
  }
});
