/* ═══════════════════════════════════════════════════════════════
   Backyard Bucket Trial — Trial Phases Tab
   ═══════════════════════════════════════════════════════════════
   Handles:
     • Start new trial phases (setup / crop / transition)
     • Phase timeline display with crop labelling
     • Current phase banner on status strip and header
     • Phase data visible in event log and charts
   ═══════════════════════════════════════════════════════════════ */

const PHASE_ICONS = {
  setup:       "🔧",
  crop:        "🌱",
  transition:  "🔄",
  other:       "📌",
};

const PHASE_COLORS = {
  setup:       "#64748b",
  crop:        "#22c55e",
  transition:  "#f59e0b",
  other:       "#8b5cf6",
};

// ── Init ────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  toggleCropField();
  loadCurrentPhaseBanner();
});

function initTrialTab() {
  loadCurrentPhaseBanner();
  loadTrialPhases();
}

// ── Toggle crop name field based on phase type ─────────────────
function toggleCropField() {
  const typeEl = document.getElementById("phase-type");
  const field  = document.getElementById("crop-name-field");
  if (!typeEl || !field) return;
  const show = typeEl.value === "crop";
  field.style.display = show ? "" : "none";
}

// ── Start new phase ────────────────────────────────────────────
async function startNewPhase() {
  const name  = document.getElementById("phase-name")?.value?.trim();
  const type  = document.getElementById("phase-type")?.value;
  const crop  = document.getElementById("phase-crop")?.value?.trim();
  const notes = document.getElementById("phase-notes")?.value?.trim();

  if (!name) {
    showPhaseResult("Phase name is required.", "err");
    return;
  }

  if (!confirm(`Start new phase "${name}" (${type})?\nThis will close the current phase.`)) return;

  const res  = await fetch("/api/trial/phases", {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({
      phase_name: name,
      phase_type: type,
      crop_name: type === "crop" ? crop : null,
      notes,
    }),
  });
  const data = await res.json();

  if (data.status === "ok") {
    showPhaseResult(
      `✓ Phase "${name}" started. All new data tagged with this phase.`,
      "ok"
    );
    toast(`Phase "${name}" started`, "success");
    // Clear form
    document.getElementById("phase-name").value  = "";
    document.getElementById("phase-crop").value  = "";
    document.getElementById("phase-notes").value = "";
    // Reload
    loadCurrentPhaseBanner();
    loadTrialPhases();
  } else {
    showPhaseResult(data.error || "Error starting phase.", "err");
  }
}

function showPhaseResult(msg, type = "ok") {
  const el = document.getElementById("phase-result");
  if (!el) return;
  el.textContent = msg;
  el.className = `irr-result ${type === "ok" ? "result-ok" : "result-err"}`;
  el.classList.remove("hidden");
  setTimeout(() => el.classList.add("hidden"), 5000);
}

// ── Current phase banner ───────────────────────────────────────
async function loadCurrentPhaseBanner() {
  const res   = await fetch("/api/trial/phases/current");
  const phase = await res.json();

  // Update status strip badge
  const strip = document.getElementById("phase-strip");
  if (strip) {
    if (phase && phase.id) {
      const icon  = PHASE_ICONS[phase.phase_type] || "📌";
      const color = PHASE_COLORS[phase.phase_type] || "#6b7280";
      strip.textContent = `${icon} ${phase.phase_name}${phase.crop_name ? ` — ${phase.crop_name}` : ""}`;
      strip.style.color = color;
      strip.title = `Phase started: ${new Date(phase.start_time).toLocaleString()}`;
    } else {
      strip.textContent = "";
    }
  }

  // Update Trial tab banner
  const banner = document.getElementById("current-phase-banner");
  if (!banner) return;

  if (!phase || !phase.id) {
    banner.innerHTML = `
      <div class="phase-banner-inner phase-banner-empty">
        <span class="text-gray-500 text-sm">No active phase — start one below.</span>
      </div>
    `;
    return;
  }

  const icon  = PHASE_ICONS[phase.phase_type] || "📌";
  const color = PHASE_COLORS[phase.phase_type] || "#6b7280";
  const started = new Date(phase.start_time).toLocaleString([], {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
  });

  banner.innerHTML = `
    <div class="phase-banner-inner" style="border-color:${color}30;background:${color}10">
      <div class="flex items-center gap-3">
        <span style="font-size:1.5rem">${icon}</span>
        <div>
          <div class="text-white font-semibold text-sm">${phase.phase_name}</div>
          <div class="text-xs text-gray-400">
            <span class="phase-type-badge" style="--phase-color:${color}">
              ${phase.phase_type}
            </span>
            ${phase.crop_name ? `<span class="ml-2 text-green-400">${phase.crop_name}</span>` : ""}
            <span class="ml-3">Started: ${started}</span>
          </div>
          ${phase.notes ? `<div class="text-xs text-gray-500 mt-1">${phase.notes}</div>` : ""}
        </div>
      </div>
      <div class="flex gap-2 ml-auto">
        <button onclick="editCurrentPhase(${phase.id})"
          class="btn-secondary text-xs">✏️ Edit</button>
        <button onclick="closeCurrentPhase(${phase.id})"
          class="btn-secondary text-xs text-yellow-400">□ Close Phase</button>
      </div>
    </div>
  `;
}

async function closeCurrentPhase(phaseId) {
  if (!confirm("Close the current phase? A new data-labelling phase can be started immediately after.")) return;
  const res  = await fetch(`/api/trial/phases/${phaseId}/close`, {method: "POST"});
  const data = await res.json();
  if (data.status === "ok") {
    toast("Phase closed.", "success");
    loadCurrentPhaseBanner();
    loadTrialPhases();
  }
}

async function editCurrentPhase(phaseId) {
  const res   = await fetch("/api/trial/phases/current");
  const phase = await res.json();
  if (!phase) return;

  const existing = document.getElementById("phase-edit-modal");
  if (existing) existing.remove();

  const modal = document.createElement("div");
  modal.id = "phase-edit-modal";
  modal.className = "modal-overlay";
  modal.innerHTML = `
    <div class="modal-box">
      <div class="modal-header">
        <span class="font-semibold text-white">✏️ Edit Phase #${phaseId}</span>
        <button onclick="document.getElementById('phase-edit-modal').remove()" class="modal-close">✕</button>
      </div>
      <div class="irr-form-row mt-3">
        <div class="irr-field">
          <label class="field-label">Phase Name</label>
          <input id="pe-name" type="text" value="${phase.phase_name || ""}" class="field-input" />
        </div>
        <div class="irr-field">
          <label class="field-label">Type</label>
          <select id="pe-type" class="ctrl-select">
            <option value="setup"      ${phase.phase_type==="setup"?"selected":""}>Setup / Test</option>
            <option value="crop"       ${phase.phase_type==="crop"?"selected":""}>Crop Trial</option>
            <option value="transition" ${phase.phase_type==="transition"?"selected":""}>Transition</option>
            <option value="other"      ${phase.phase_type==="other"?"selected":""}>Other</option>
          </select>
        </div>
        <div class="irr-field">
          <label class="field-label">Crop Name</label>
          <input id="pe-crop" type="text" value="${phase.crop_name || ""}" class="field-input w-32" />
        </div>
        <div class="irr-field">
          <label class="field-label">Notes</label>
          <input id="pe-notes" type="text" value="${phase.notes || ""}" class="field-input" />
        </div>
      </div>
      <div class="flex gap-3 mt-4">
        <button onclick="savePhaseEdit(${phaseId})" class="btn-primary">Save</button>
        <button onclick="document.getElementById('phase-edit-modal').remove()" class="btn-secondary">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
}

async function savePhaseEdit(phaseId) {
  const body = {
    phase_name: document.getElementById("pe-name")?.value,
    phase_type: document.getElementById("pe-type")?.value,
    crop_name:  document.getElementById("pe-crop")?.value || null,
    notes:      document.getElementById("pe-notes")?.value,
  };
  const res  = await fetch(`/api/trial/phases/${phaseId}`, {
    method: "PUT",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (data.status === "ok") {
    toast("Phase updated", "success");
    document.getElementById("phase-edit-modal")?.remove();
    loadCurrentPhaseBanner();
    loadTrialPhases();
  }
}

// ── Phase timeline ─────────────────────────────────────────────
async function loadTrialPhases() {
  const res    = await fetch("/api/trial/phases");
  const phases = await res.json();
  const el     = document.getElementById("phase-timeline");
  if (!el) return;

  if (!phases.length) {
    el.innerHTML = "<p class='text-gray-600 text-sm text-center py-4'>No phases recorded yet.</p>";
    return;
  }

  el.innerHTML = phases.map((p, idx) => {
    const icon  = PHASE_ICONS[p.phase_type] || "📌";
    const color = PHASE_COLORS[p.phase_type] || "#6b7280";
    const start = new Date(p.start_time).toLocaleString([], {
      month:"short", day:"numeric", hour:"2-digit", minute:"2-digit"
    });
    const end = p.end_time
      ? new Date(p.end_time).toLocaleString([], {
          month:"short", day:"numeric", hour:"2-digit", minute:"2-digit"
        })
      : "Now →";
    const duration = p.end_time
      ? formatDuration(new Date(p.start_time), new Date(p.end_time))
      : formatDuration(new Date(p.start_time), new Date());
    const isActive = !p.end_time;

    return `
      <div class="phase-entry ${isActive ? "phase-active" : ""}"
           style="--phase-color:${color}">
        <div class="phase-timeline-dot" style="background:${color}">
          ${icon}
        </div>
        <div class="phase-entry-body">
          <div class="flex items-center gap-2 mb-1">
            <span class="font-semibold text-sm text-white">${p.phase_name}</span>
            <span class="phase-type-badge" style="--phase-color:${color}">${p.phase_type}</span>
            ${p.crop_name ? `<span class="text-xs text-green-400">${p.crop_name}</span>` : ""}
            ${isActive ? `<span class="text-xs text-yellow-400 animate-pulse">● Active</span>` : ""}
          </div>
          <div class="flex gap-4 text-xs text-gray-400">
            <span>Start: ${start}</span>
            <span>End: ${end}</span>
            <span>Duration: ${duration}</span>
          </div>
          ${p.notes ? `<div class="text-xs text-gray-500 mt-1">${p.notes}</div>` : ""}
          <div class="flex gap-2 mt-2">
            ${isActive
              ? `<button onclick="editCurrentPhase(${p.id})" class="btn-secondary text-xs">✏️ Edit</button>
                 <button onclick="closeCurrentPhase(${p.id})" class="btn-secondary text-xs text-yellow-400">□ Close</button>`
              : `<button onclick="editCurrentPhase(${p.id})" class="btn-secondary text-xs">✏️ Edit</button>`}
          </div>
        </div>
        ${idx < phases.length - 1 ? `<div class="phase-connector" style="background:${color}40"></div>` : ""}
      </div>
    `;
  }).join("");
}

// ── Duration formatting ────────────────────────────────────────
function formatDuration(start, end) {
  const ms      = end - start;
  const hours   = Math.floor(ms / 3600000);
  const days    = Math.floor(hours / 24);
  const remHrs  = hours % 24;
  if (days > 0) return `${days}d ${remHrs}h`;
  if (hours > 0) return `${hours}h`;
  return `${Math.floor(ms / 60000)}m`;
}

// ── Socket.IO: live phase_change ───────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  if (typeof socket !== "undefined") {
    socket.on("phase_change", (phase) => {
      loadCurrentPhaseBanner();
      const icon = PHASE_ICONS[phase.phase_type] || "📌";
      toast(`${icon} New phase: ${phase.phase_name}`, "success");
    });
  }
});
