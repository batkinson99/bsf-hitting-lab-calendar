// Admin page logic.
const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem("bsf-admin-token") || "";
let calStart = mondayOf(chicagoToday());

function chicagoToday() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
}
function isoDate(d) { return d.toISOString().slice(0, 10); }
function mondayOf(iso) {
  const d = new Date(iso + "T12:00:00");
  const dow = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - dow);
  return isoDate(d);
}
function addDays(iso, n) {
  const d = new Date(iso + "T12:00:00");
  d.setDate(d.getDate() + n);
  return isoDate(d);
}
function fmtDay(iso) {
  return new Date(iso + "T12:00:00").toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });
}
function fmtTime(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(2000, 0, 1, h, m).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}), ...(opts.headers || {}) },
  });
  return res;
}

async function checkStatus() {
  const res = await fetch("/api/admin/status");
  const data = await res.json();
  if (data.authed) {
    showAdmin();
  } else if (data.needsSetup) {
    $("setup-box").classList.remove("hidden");
    $("login-box").classList.add("hidden");
  }
}

function showAdmin() {
  $("login-card").classList.add("hidden");
  $("admin-main").classList.remove("hidden");
  loadCalendar();
  loadSchedule();
  loadDeliveries();
}

$("setup-btn").addEventListener("click", async () => {
  const password = $("setup-password").value;
  const res = await api("/api/admin/setup", { method: "POST", body: JSON.stringify({ password }) });
  const data = await res.json();
  if (!res.ok) { alert(data.error || "Setup failed."); return; }
  alert("Admin password set — now sign in.");
  location.reload();
});

$("login-btn").addEventListener("click", async () => {
  const password = $("admin-password").value;
  const err = $("login-error");
  err.classList.add("hidden");
  const res = await api("/api/admin/login", { method: "POST", body: JSON.stringify({ password }) });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || "Sign-in failed."; err.classList.remove("hidden"); return; }
  token = data.token;
  sessionStorage.setItem("bsf-admin-token", token);
  showAdmin();
});

$("logout-btn").addEventListener("click", async () => {
  await api("/api/admin/logout", { method: "POST" });
  token = "";
  sessionStorage.removeItem("bsf-admin-token");
  location.reload();
});

document.querySelectorAll(".tabs [data-tab]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tabs [data-tab]").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    for (const t of ["calendar", "sessions", "blocked", "deliveries", "export"]) {
      $("tab-" + t).classList.toggle("hidden", t !== btn.dataset.tab);
    }
    if (btn.dataset.tab === "sessions" || btn.dataset.tab === "blocked") loadSchedule();
    if (btn.dataset.tab === "deliveries") loadDeliveries();
  });
});

async function loadCalendar() {
  const res = await api("/api/week?start=" + calStart);
  if (!res.ok) return;
  const week = await res.json();
  const today = chicagoToday();
  $("cal-label").textContent = "Week of " + fmtDay(week.weekStart);
  $("cal-prev").disabled = week.weekStart <= mondayOf(today);
  const box = $("cal-week");
  box.innerHTML = "";
  for (const day of week.days) {
    if (day.date < today) continue; // admin calendar starts at the current day too
    const div = document.createElement("div");
    div.className = "day";
    div.innerHTML = `<h2>${esc(fmtDay(day.date))}${day.date === today ? " — Today" : ""}</h2>` +
      (day.blockedReason !== null ? `<p class="closed">Closed — ${esc(day.blockedReason || "lab closed")}</p>` : "") +
      (!day.sessions.length && day.blockedReason === null ? `<p class="closed">No sessions — lab closed</p>` : "");
    for (const s of day.sessions) {
      const row = document.createElement("div");
      row.className = "session";
      row.innerHTML = `<div class="info"><div class="time">${esc(fmtTime(s.start))} – ${esc(fmtTime(s.end))}</div>` +
        `<div class="spots">${s.filled} of ${s.capacity} spots filled</div>` +
        (s.roster.length ? `<div class="roster">${s.roster.map((x) => esc(x.firstName + " " + x.lastInitial + ".")).join(", ")}</div>` : `<div class="roster">No bookings yet</div>`) +
        `</div>`;
      div.appendChild(row);
    }
    box.appendChild(div);
  }
}

$("cal-prev").addEventListener("click", () => {
  const prev = addDays(calStart, -7);
  if (prev < mondayOf(chicagoToday())) return;
  calStart = prev;
  loadCalendar();
});
$("cal-next").addEventListener("click", () => {
  calStart = addDays(calStart, 7);
  loadCalendar();
});

async function loadSchedule() {
  const res = await api("/api/admin/schedule");
  if (!res.ok) return;
  const data = await res.json();
  $("ov-list").innerHTML = data.overrides.length
    ? data.overrides.map((o) => `<div class="booking-row"><div class="binfo">${esc(o.date)} ${esc(o.start_time)}–${esc(o.end_time)} — cap ${o.capacity} ${o.added ? "(added)" : ""} ${o.removed ? "(removed)" : ""}</div><button class="link" data-ov-del="${esc(o.date)}|${esc(o.start_time)}">Remove</button></div>`).join("")
    : "<p class='muted'>No one-off sessions or overrides.</p>";
  $("ov-list").querySelectorAll("[data-ov-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const [date, start] = btn.dataset.ovDel.split("|");
      await api("/api/admin/session-override/delete", { method: "POST", body: JSON.stringify({ date, start }) });
      loadSchedule();
      loadCalendar();
    });
  });
  $("block-list").innerHTML = data.blocked.length
    ? data.blocked.map((b) => `<div class="booking-row"><div class="binfo">${esc(b.date)} — ${esc(b.reason || "closed")}</div><button class="link" data-unblock="${esc(b.date)}">Reopen</button></div>`).join("")
    : "<p class='muted'>No blocked days.</p>";
  $("block-list").querySelectorAll("[data-unblock]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api("/api/admin/unblock-day", { method: "POST", body: JSON.stringify({ date: btn.dataset.unblock }) });
      loadSchedule();
      loadCalendar();
    });
  });
}

$("ov-add").addEventListener("click", async () => {
  const err = $("ov-error");
  err.classList.add("hidden");
  const date = $("ov-date").value;
  const start = $("ov-start").value.trim();
  const end = $("ov-end").value.trim();
  const capacity = Number($("ov-cap").value) || 4;
  if (!date || !start || !end) { err.textContent = "Date, start and end are required."; err.classList.remove("hidden"); return; }
  const res = await api("/api/admin/session-override", { method: "POST", body: JSON.stringify({ date, start, end, capacity, added: true }) });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || "Failed."; err.classList.remove("hidden"); return; }
  loadSchedule();
  loadCalendar();
});

$("block-add").addEventListener("click", async () => {
  const date = $("block-date").value;
  const reason = $("block-reason").value.trim();
  if (!date) return;
  await api("/api/admin/block-day", { method: "POST", body: JSON.stringify({ date, reason }) });
  loadSchedule();
  loadCalendar();
});

async function loadDeliveries() {
  const res = await api("/api/admin/deliveries");
  if (!res.ok) return;
  const data = await res.json();
  const counts = { queued: 0, sent: 0, failed: 0 };
  for (const d of data.deliveries) counts[d.status] = (counts[d.status] || 0) + 1;
  let html = `<p>Sent: <strong>${counts.sent || 0}</strong> · Queued: <strong>${counts.queued || 0}</strong> · Failed: <strong>${counts.failed || 0}</strong></p>`;
  html += `<table><tr><th>To</th><th>Subject</th><th>Status</th><th>When</th><th></th></tr>`;
  for (const d of data.deliveries.slice(0, 50)) {
    html += `<tr><td>${esc(d.to_email)}</td><td>${esc(d.subject)}</td><td>${esc(d.status)}${d.error ? ` — ${esc(d.error)}` : ""}</td><td>${esc(new Date(d.created_at).toLocaleString())}</td><td>${d.status === "failed" ? `<button class="link" data-retry="${d.id}">Retry</button>` : ""}</td></tr>`;
  }
  html += `</table>`;
  $("delivery-list").innerHTML = html;
  $("delivery-list").querySelectorAll("[data-retry]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api(`/api/admin/deliveries/${btn.dataset.retry}/retry`, { method: "POST" });
      loadDeliveries();
    });
  });
}

checkStatus();
