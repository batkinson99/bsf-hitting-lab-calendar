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
  loadOverview();
}

let overviewData = null;

async function loadOverview() {
  const res = await api("/api/admin/overview");
  if (!res.ok) return;
  overviewData = await res.json();
  renderCalls();
}

function renderCalls() {
  if (!overviewData) return;
  const calls = (overviewData.upcoming || []).filter((b) => b.kind === "call");
  $("call-list").innerHTML = calls.length
    ? calls.map((b) => `<div class="booking-row"><div class="binfo"><strong>${esc(b.firstName)} ${esc(b.lastName)}</strong> — ${esc(fmtDay(b.date))}, ${esc(fmtTime(b.start))} – ${esc(fmtTime(b.end))}<br><span class="muted">${esc(b.email)} · ${esc(b.phone)}</span></div></div>`).join("")
    : "<p class='muted'>No calls booked yet.</p>";
}

async function loadRoster() {
  const res = await api("/api/admin/roster");
  if (!res.ok) return;
  const data = await res.json();
  const rows = data.roster || [];
  $("roster-list").innerHTML = rows.length
    ? `<p class="muted">${rows.length} athletes on the roster.</p>` +
      `<table><tr><th>Name</th><th>Email</th><th>Born</th><th>Age now</th></tr>` +
      rows.map((r) => `<tr><td>${esc(r.firstName)} ${esc(r.lastName)}</td><td>${esc(r.email)}</td><td>${esc(r.dob)}</td><td>${esc(String(ageOn(r.dob)))}</td></tr>`).join("") +
      `</table>`
    : "<p class='muted'>Roster is empty — import it below. Session cards will show names without ages until then.</p>";
}

function ageOn(dobISO) {
  const dob = new Date(dobISO + "T12:00:00");
  const now = new Date();
  let age = now.getFullYear() - dob.getFullYear();
  if (now < new Date(dob.getFullYear() + age, dob.getMonth(), dob.getDate())) age -= 1;
  return age;
}

$("roster-import").addEventListener("click", async () => {
  const errEl = $("roster-error");
  const okEl = $("roster-success");
  errEl.classList.add("hidden");
  okEl.classList.add("hidden");
  const rows = $("roster-csv").value.split("\n").map((l) => l.trim()).filter(Boolean).map((line) => {
    const [firstName, lastName, email, dob] = line.split(",").map((x) => (x || "").trim());
    return { firstName, lastName, email, dob };
  }).filter((r) => r.firstName && r.email && r.dob);
  if (!rows.length) { errEl.textContent = "No valid rows — use: First name, Last name, email, YYYY-MM-DD"; errEl.classList.remove("hidden"); return; }
  const res = await api("/api/admin/roster/import", { method: "POST", body: JSON.stringify({ rows }) });
  const data = await res.json();
  if (!res.ok) { errEl.textContent = data.error || "Import failed."; errEl.classList.remove("hidden"); return; }
  okEl.textContent = `Imported ${data.imported} rows — ${data.total} athletes on the roster.`;
  okEl.classList.remove("hidden");
  $("roster-csv").value = "";
  loadRoster();
  loadCalendar();
});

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
    for (const t of ["calendar", "calls", "roster", "sessions", "blocked", "deliveries", "notifications", "export"]) {
      $("tab-" + t).classList.toggle("hidden", t !== btn.dataset.tab);
    }
    if (btn.dataset.tab === "sessions" || btn.dataset.tab === "blocked") loadSchedule();
    if (btn.dataset.tab === "deliveries") loadDeliveries();
    if (btn.dataset.tab === "notifications") loadPushStatus();
    if (btn.dataset.tab === "calls") { loadOverview(); }
    if (btn.dataset.tab === "roster") loadRoster();
    if (btn.dataset.tab === "calendar") loadCalendar();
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
      const typeBadge = s.sessionType === "skill" ? "Skill Dev" : s.sessionType === "ipitch" ? "iPitch" : s.sessionType === "college_pro" ? "College/Pro" : "Lab";
      row.innerHTML = `<div class="info"><div class="time">${esc(fmtTime(s.start))} – ${esc(fmtTime(s.end))}</div>` +
        `<div class="label-badge">${esc(typeBadge)}</div>` +
        (s.label ? `<div class="label-badge">${esc(s.label)}</div>` : "") +
        `<div class="spots">${s.filled} of ${s.capacity} spots filled</div>` +
        (s.roster.length ? `<div class="roster">${s.roster.map((x) => esc(x.firstName + " " + x.lastInitial + "." + (x.age != null ? " (Age " + x.age + ")" : "") + (x.combined ? " [Combined]" : ""))).join(", ")}</div>` : `<div class="roster">No bookings yet</div>`) +
        `</div>`;
      div.appendChild(row);
    }
    for (const s of (day.calls || [])) {
      const row = document.createElement("div");
      row.className = "session";
      row.innerHTML = `<div class="info"><div class="time">${esc(fmtTime(s.start))} – ${esc(fmtTime(s.end))}</div>` +
        `<div class="label-badge">Call</div>` +
        `<div class="spots">${s.filled >= s.capacity ? "Taken" : "Available"}</div>` +
        (s.roster.length ? `<div class="roster">${s.roster.map((x) => esc(x.firstName + " " + x.lastInitial + ".")).join(", ")}</div>` : `<div class="roster">No calls booked</div>`) +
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

// ---- Push notifications (admin only) ---------------------------------------
function pushSupported() {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}
function isIOS() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}
function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
}
function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
async function localSubscription() {
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    return reg ? await reg.pushManager.getSubscription() : null;
  } catch (_) {
    return null;
  }
}
async function loadPushStatus() {
  const statusEl = $("push-status");
  const errEl = $("push-error");
  errEl.classList.add("hidden");
  if (isIOS() && !isStandalone()) $("push-ios-hint").classList.remove("hidden");
  if (!pushSupported()) {
    statusEl.textContent = "This browser doesn't support push notifications.";
    $("push-enable").disabled = true;
    $("push-test").disabled = true;
    $("push-disable").disabled = true;
    return;
  }
  const res = await api("/api/admin/push-status");
  if (!res.ok) { statusEl.textContent = "Couldn't check notification status."; return; }
  const data = await res.json();
  const local = await localSubscription();
  if (!data.configured) {
    statusEl.textContent = "Push isn't set up on the server yet (VAPID keys missing) — notifications can't be enabled until then.";
    $("push-enable").disabled = true;
  } else if (data.count > 0 && local) {
    statusEl.textContent = `Subscribed — ${data.count} device${data.count === 1 ? "" : "s"} will get a notification when someone books, cancels, or reschedules.`;
  } else if (data.count > 0) {
    statusEl.textContent = `Subscribed on ${data.count} other device${data.count === 1 ? "" : "s"} — this browser isn't subscribed yet.`;
  } else {
    statusEl.textContent = "Not subscribed yet on any device.";
  }
  $("push-test").disabled = !(data.count > 0);
}

$("push-enable").addEventListener("click", async () => {
  const errEl = $("push-error");
  errEl.classList.add("hidden");
  try {
    if (!pushSupported()) throw new Error("This browser doesn't support push notifications.");
    const reg = await navigator.serviceWorker.register("/sw.js");
    const permission = await Notification.requestPermission();
    if (permission !== "granted") throw new Error("Notification permission was not granted.");
    const keyRes = await fetch("/api/push-public-key");
    const keyData = await keyRes.json();
    if (!keyData.publicKey) throw new Error("Push isn't set up on the server yet (VAPID keys missing).");
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
    });
    const res = await api("/api/admin/push-subscribe", { method: "POST", body: JSON.stringify({ subscription: sub.toJSON() }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Subscribe failed.");
    await loadPushStatus();
  } catch (err) {
    errEl.textContent = err && err.message ? err.message : String(err);
    errEl.classList.remove("hidden");
  }
});

$("push-test").addEventListener("click", async () => {
  const errEl = $("push-error");
  errEl.classList.add("hidden");
  const res = await api("/api/admin/push-test", { method: "POST" });
  const data = await res.json();
  if (!res.ok) { errEl.textContent = data.error || "Test failed."; errEl.classList.remove("hidden"); return; }
  $("push-status").textContent = `Test sent to ${data.sent} device${data.sent === 1 ? "" : "s"}${data.failed ? ` (${data.failed} failed)` : ""}.`;
});

$("push-disable").addEventListener("click", async () => {
  const errEl = $("push-error");
  errEl.classList.add("hidden");
  try {
    const sub = await localSubscription();
    if (sub) {
      await api("/api/admin/push-unsubscribe", { method: "POST", body: JSON.stringify({ endpoint: sub.endpoint }) });
      await sub.unsubscribe();
    }
    await loadPushStatus();
  } catch (err) {
    errEl.textContent = err && err.message ? err.message : String(err);
    errEl.classList.remove("hidden");
  }
});

// ---- Change admin password ---------------------------------------------------
$("pw-change").addEventListener("click", async () => {
  const errEl = $("pw-error");
  const okEl = $("pw-success");
  errEl.classList.add("hidden");
  okEl.classList.add("hidden");
  const np = $("new-password").value;
  const cp = $("confirm-password").value;
  if (np !== cp) { errEl.textContent = "New passwords do not match."; errEl.classList.remove("hidden"); return; }
  const res = await api("/api/admin/change-password", { method: "POST", body: JSON.stringify({ newPassword: np }) });
  const data = await res.json();
  if (!res.ok) { errEl.textContent = data.error || "Failed to change password."; errEl.classList.remove("hidden"); return; }
  okEl.textContent = "Password changed.";
  okEl.classList.remove("hidden");
  $("new-password").value = "";
  $("confirm-password").value = "";
});

checkStatus();
