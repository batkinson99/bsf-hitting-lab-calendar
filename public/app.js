// Public booking page logic.
const $ = (id) => document.getElementById(id);

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}
function chicagoToday() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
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
  const d = new Date(2000, 0, 1, h, m);
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

let windowStart = chicagoToday(); // start of the current 10-day window
let currentDays = null;
let selected = null; // {date, start, end}
let savedContact = {};
try { savedContact = JSON.parse(localStorage.getItem("bsf-lab-contact") || "{}"); } catch (_) {}

function showSundayNotice() {
  if (chicagoToday() <= "2026-12-06") $("sunday-notice").classList.remove("hidden");
}

async function loadDays() {
  const email = ($("email").value || "").trim();
  const qs = new URLSearchParams({ start: windowStart, days: "10" });
  if (email) qs.set("email", email);
  let res;
  try {
    res = await fetch("/api/days?" + qs.toString());
  } catch (e) {
    $("db-warning").classList.remove("hidden");
    return;
  }
  if (res.status === 503) {
    $("db-warning").classList.remove("hidden");
    return;
  }
  $("db-warning").classList.add("hidden");
  currentDays = await res.json();
  renderDays();
}

function renderDays() {
  const today = chicagoToday();
  const first = currentDays.days[0];
  const last = currentDays.days[currentDays.days.length - 1];
  $("week-label").textContent = fmtDay(first.date) + " – " + fmtDay(last.date);
  $("back-today").classList.toggle("hidden", windowStart <= today);
  const box = $("week");
  box.innerHTML = "";
  for (const day of currentDays.days) {
    if (day.date < today) continue; // past days are invisible to bookers
    const div = document.createElement("div");
    div.className = "day";
    const h = document.createElement("h2");
    h.textContent = fmtDay(day.date) + (day.date === today ? " — Today" : "");
    div.appendChild(h);
    if (day.blockedReason !== null) {
      const p = document.createElement("p");
      p.className = "closed";
      p.textContent = "Closed — " + (day.blockedReason || "lab closed");
      div.appendChild(p);
    } else if (!day.sessions.length) {
      const p = document.createElement("p");
      p.className = "closed";
      p.textContent = "No sessions — lab closed";
      div.appendChild(p);
    }
    for (const s of day.sessions) {
      const row = document.createElement("div");
      row.className = "session";
      const info = document.createElement("div");
      info.className = "info";
      const time = document.createElement("div");
      time.className = "time";
      time.textContent = fmtTime(s.start) + " – " + fmtTime(s.end);
      info.appendChild(time);
      if (s.label) {
        const badge = document.createElement("div");
        badge.className = "label-badge";
        badge.textContent = s.label;
        info.appendChild(badge);
      }
      const spots = document.createElement("div");
      spots.className = "spots";
      spots.textContent = `${s.filled} of ${s.capacity} spots filled` + (s.spotsLeft > 0 ? ` — ${s.spotsLeft} left` : " — full");
      info.appendChild(spots);
      if (s.roster && s.roster.length) {
        const r = document.createElement("div");
        r.className = "roster";
        r.textContent = s.roster.map((x) => `${x.firstName} ${x.lastInitial}.`).join(", ");
        info.appendChild(r);
      }
      row.appendChild(info);
      const btn = document.createElement("button");
      btn.type = "button";
      if (s.closedReason) {
        btn.disabled = true;
        btn.textContent = s.closedReason === "full" ? "Full" : s.closedReason === "deadline" ? "Too soon" : s.closedReason === "past" ? "Past" : "Closed";
      } else {
        btn.textContent = "Book";
        btn.addEventListener("click", () => selectSession(day.date, s));
      }
      row.appendChild(btn);
      div.appendChild(row);
    }
    box.appendChild(div);
  }
  updateUsageLine();
}

function selectSession(date, s) {
  selected = { date, start: s.start, end: s.end, label: s.label || null };
  $("selected-session").innerHTML =
    `Selected: <strong>${esc(fmtDay(date))}, ${esc(fmtTime(s.start))} – ${esc(fmtTime(s.end))}</strong>` +
    (s.label ? ` <span class="label-badge">${esc(s.label)}</span>` : "");
  $("book-card").scrollIntoView({ behavior: "smooth", block: "center" });
}

function updateUsageLine() {
  const u = currentDays && currentDays.usage;
  $("usage-line").textContent = u
    ? `Weekly Sessions Remaining: ${u.remaining} of ${u.included} included sessions this week.`
    : "Your membership includes 2 sessions per week.";
}

async function confirmBooking() {
  const err = $("book-error");
  err.classList.add("hidden");
  if (!selected) {
    err.textContent = "Pick a session above first.";
    err.classList.remove("hidden");
    return;
  }
  const firstName = $("first-name").value.trim();
  const lastName = $("last-name").value.trim();
  const email = $("email").value.trim();
  const phone = $("phone").value.trim();
  if (!firstName || !lastName || !email || !phone) {
    err.textContent = "First name, last name, email and phone are all required.";
    err.classList.remove("hidden");
    return;
  }
  const btn = $("confirm-booking");
  btn.disabled = true;
  btn.textContent = "Booking…";
  try {
    const res = await fetch("/api/book", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName, lastName, email, phone, date: selected.date, start: selected.start }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Booking failed.");
    try {
      localStorage.setItem("bsf-lab-contact", JSON.stringify({ firstName, lastName, email, phone }));
    } catch (_) {}
    const panel = $("confirm-panel");
    panel.innerHTML =
      `<h2>You're booked!</h2>` +
      `<p><strong>${esc(data.booking.firstName)} ${esc(data.booking.lastName)}</strong> — ${esc(fmtDay(data.booking.date))}, ${esc(fmtTime(data.booking.start))} – ${esc(fmtTime(data.booking.end))}</p>` +
      `<p>A confirmation email is on its way to ${esc(email)}.</p>` +
      `<p><a href="${esc(data.icsUrl)}">Add to your phone's calendar (.ics)</a>` +
      `<a href="${esc(data.googleCalLink)}" target="_blank" rel="noopener">Add to Google Calendar</a></p>` +
      (data.usage ? `<p class="muted">Weekly Sessions Remaining: ${data.usage.remaining} of ${data.usage.included} included sessions.</p>` : "");
    panel.classList.remove("hidden");
    panel.scrollIntoView({ behavior: "smooth" });
    selected = null;
    $("selected-session").textContent = "No session selected yet.";
    await loadDays();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = "Confirm Booking";
  }
}

async function findBookings() {
  const email = $("manage-email").value.trim();
  const box = $("my-bookings");
  if (!email) { box.innerHTML = `<p class="error">Enter your email first.</p>`; return; }
  box.innerHTML = "<p class='muted'>Looking…</p>";
  const res = await fetch("/api/my-bookings?email=" + encodeURIComponent(email));
  const data = await res.json();
  if (!res.ok) { box.innerHTML = `<p class="error">${esc(data.error || "Failed.")}</p>`; return; }
  const upcoming = data.bookings.filter((b) => b.status === "confirmed");
  const past = data.bookings.filter((b) => b.status !== "confirmed");
  if (!data.bookings.length) { box.innerHTML = "<p>No bookings found for that email.</p>"; return; }
  let html = "";
  for (const b of upcoming) {
    html += `<div class="booking-row"><div class="binfo"><strong>${esc(b.firstName)} ${esc(b.lastName)}</strong><br>${esc(fmtDay(b.date))}, ${esc(fmtTime(b.start))} – ${esc(fmtTime(b.end))}</div>` +
      `<div><button class="link" data-cancel="${b.id}">Cancel</button> ` +
      `<button class="link" data-resched="${b.id}">Reschedule</button></div></div>`;
  }
  for (const b of past) {
    html += `<div class="booking-row"><div class="binfo muted">${esc(b.firstName)} ${esc(b.lastName)} — ${esc(fmtDay(b.date))}, ${esc(fmtTime(b.start))} (${esc(b.status)}${b.forfeited ? ", forfeited" : ""})</div></div>`;
  }
  box.innerHTML = html;
  box.querySelectorAll("[data-cancel]").forEach((btn) => {
    btn.addEventListener("click", () => cancelBooking(btn.dataset.cancel, email));
  });
  box.querySelectorAll("[data-resched]").forEach((btn) => {
    btn.addEventListener("click", () => rescheduleBooking(btn.dataset.resched, email));
  });
}

async function cancelBooking(id, email) {
  const res = await fetch("/api/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bookingId: Number(id), email }),
  });
  const data = await res.json();
  if (!res.ok) { alert(data.error || "Cancel failed."); return; }
  if (data.needsForfeitConfirm) {
    if (!confirm("This session starts within 12 hours, so cancelling forfeits the session. Cancel anyway?")) return;
    const res2 = await fetch("/api/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bookingId: Number(id), email, confirmForfeit: true }),
    });
    const data2 = await res2.json();
    if (!res2.ok) { alert(data2.error || "Cancel failed."); return; }
    alert("Booking cancelled (forfeited).");
  } else {
    alert("Booking cancelled.");
  }
  await findBookings();
  await loadDays();
}

async function rescheduleBooking(id, email) {
  // Offer open sessions from the currently loaded 10 days.
  const options = [];
  for (const day of currentDays.days) {
    if (day.date < chicagoToday()) continue;
    for (const s of day.sessions) {
      if (!s.closedReason) options.push({ date: day.date, start: s.start, end: s.end, label: s.label || null });
    }
  }
  if (!options.length) { alert("No open sessions in the next 10 days — try the next 10 days."); return; }
  const choice = prompt(
    "Pick a new session (type the number):\n" +
    options.map((o, i) => `${i + 1}. ${fmtDay(o.date)}, ${fmtTime(o.start)} – ${fmtTime(o.end)}${o.label ? " (" + o.label + ")" : ""}`).join("\n")
  );
  const idx = Number(choice) - 1;
  if (!options[idx]) return;
  const res = await fetch("/api/reschedule", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bookingId: Number(id), email, date: options[idx].date, start: options[idx].start }),
  });
  const data = await res.json();
  if (!res.ok) { alert(data.error || "Reschedule failed."); return; }
  alert(`Rescheduled to ${fmtDay(data.booking.date)}, ${fmtTime(data.booking.start)}.`);
  await findBookings();
  await loadDays();
}

$("back-today").addEventListener("click", () => {
  windowStart = chicagoToday();
  loadDays();
});
$("next-days").addEventListener("click", () => {
  windowStart = addDays(windowStart, 10);
  loadDays();
});
$("confirm-booking").addEventListener("click", confirmBooking);
$("find-bookings").addEventListener("click", findBookings);
$("email").addEventListener("change", loadDays);

// Prefill saved contact.
if (savedContact.firstName) $("first-name").value = savedContact.firstName;
if (savedContact.lastName) $("last-name").value = savedContact.lastName;
if (savedContact.email) { $("email").value = savedContact.email; $("manage-email").value = savedContact.email; }
if (savedContact.phone) $("phone").value = savedContact.phone;

showSundayNotice();
loadDays();
