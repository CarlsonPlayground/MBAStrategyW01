/* ═══════════════════════════════════════════════════════════════
   Backyard Bucket Trial — Notification Center
   ═══════════════════════════════════════════════════════════════
   Bell icon in header, unread count badge, slide-down panel.
   ═══════════════════════════════════════════════════════════════ */

let _notifPanelOpen = false;

// ── Init ──────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  refreshUnreadCount();

  // Live push from Socket.IO
  if (typeof socket !== "undefined") {
    socket.on("notification", () => {
      refreshUnreadCount();
      // If panel is open, refresh list too
      if (_notifPanelOpen) loadNotificationPanel();
    });
  }

  // Close panel on outside click
  document.addEventListener("click", e => {
    const panel = document.getElementById("notif-panel");
    const bell  = document.getElementById("notif-bell-btn");
    if (panel && _notifPanelOpen &&
        !panel.contains(e.target) && !bell.contains(e.target)) {
      closeNotifPanel();
    }
  });
});

// ── Unread badge ──────────────────────────────────────────────
async function refreshUnreadCount() {
  try {
    const res  = await fetch("/api/notifications/unread-count");
    const data = await res.json();
    const badge = document.getElementById("notif-badge");
    if (!badge) return;
    const n = data.count || 0;
    badge.textContent = n > 99 ? "99+" : n;
    badge.style.display = n > 0 ? "" : "none";
  } catch { /* silent */ }
}

// ── Toggle panel ──────────────────────────────────────────────
function toggleNotifPanel() {
  const panel = document.getElementById("notif-panel");
  if (!panel) return;
  if (_notifPanelOpen) {
    closeNotifPanel();
  } else {
    openNotifPanel();
  }
}

function openNotifPanel() {
  const panel = document.getElementById("notif-panel");
  if (!panel) return;
  _notifPanelOpen = true;
  panel.classList.add("open");
  loadNotificationPanel();
}

function closeNotifPanel() {
  const panel = document.getElementById("notif-panel");
  if (!panel) return;
  _notifPanelOpen = false;
  panel.classList.remove("open");
}

// ── Load notifications into panel ─────────────────────────────
async function loadNotificationPanel() {
  const list = document.getElementById("notif-list");
  if (!list) return;
  list.innerHTML = "<p class='notif-loading'>Loading…</p>";

  let rows;
  try {
    const res = await fetch("/api/notifications?limit=30");
    rows = await res.json();
  } catch {
    list.innerHTML = "<p class='notif-loading text-red-400'>Failed to load.</p>";
    return;
  }

  if (!rows.length) {
    list.innerHTML = "<p class='notif-empty'>No notifications yet.</p>";
    return;
  }

  list.innerHTML = rows.map(n => {
    const ago = _timeAgo(n.timestamp);
    const unread = !n.read;
    const icon = _notifIcon(n.category, n.priority);
    return `
      <div class="notif-item ${unread ? "notif-unread" : ""} notif-cat-${n.category}"
           data-id="${n.id}">
        <div class="notif-item-icon">${icon}</div>
        <div class="notif-item-body">
          <div class="notif-title">${_esc(n.title)}</div>
          <div class="notif-message">${_esc(n.message)}</div>
          <div class="notif-meta">
            <span class="notif-ago">${ago}</span>
            ${n.bucket_id ? `<span class="notif-bucket">${n.bucket_id}</span>` : ""}
          </div>
        </div>
        <div class="notif-actions">
          ${unread ? `<button onclick="markRead(${n.id})" class="notif-btn" title="Mark read">✓</button>` : ""}
          <button onclick="deleteNotif(${n.id})" class="notif-btn notif-btn-del" title="Dismiss">✕</button>
        </div>
      </div>`;
  }).join("");
}

// ── Actions ───────────────────────────────────────────────────
async function markRead(id) {
  await fetch(`/api/notifications/${id}/read`, { method: "POST" });
  const el = document.querySelector(`.notif-item[data-id="${id}"]`);
  if (el) {
    el.classList.remove("notif-unread");
    el.querySelector(".notif-btn")?.remove();
  }
  refreshUnreadCount();
}

async function markAllRead() {
  await fetch("/api/notifications/read-all", { method: "POST" });
  document.querySelectorAll(".notif-item.notif-unread").forEach(el => {
    el.classList.remove("notif-unread");
    el.querySelector(".notif-btn:not(.notif-btn-del)")?.remove();
  });
  refreshUnreadCount();
}

async function deleteNotif(id) {
  await fetch(`/api/notifications/${id}`, { method: "DELETE" });
  document.querySelector(`.notif-item[data-id="${id}"]`)?.remove();
  refreshUnreadCount();
  // Show empty state if no items left
  const list = document.getElementById("notif-list");
  if (list && !list.querySelector(".notif-item")) {
    list.innerHTML = "<p class='notif-empty'>No notifications yet.</p>";
  }
}

// ── Helpers ───────────────────────────────────────────────────
function _notifIcon(category, priority) {
  if (priority === "high") return "🔔";
  if (category === "alert")    return "⚠️";
  if (category === "reminder") return "📅";
  if (category === "warning")  return "⚡";
  return "ℹ️";
}

function _timeAgo(ts) {
  if (!ts) return "";
  const ms  = Date.now() - new Date(ts).getTime();
  const min = Math.floor(ms / 60000);
  if (min < 1)   return "just now";
  if (min < 60)  return `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24)  return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function _esc(s) {
  return (s || "")
    .replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}
