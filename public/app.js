// Public booking page logic — five booking options, no accounts.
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

const PREP_MESSAGE =
  "All hitters must be fully warmed up, prepped and ready to hit at the start of their scheduled session. " +
  "Please arrive early enough to complete your individual preparation. " +
  "Your scheduled session is training time, not warm-up time.";

const FORFEIT_WARNING =
  "You are canceling less than 12 hours before your scheduled session. By continuing, you will forfeit this session for the week and will not be able to reschedule it.";

const OPTION_META = {
  skill: { kind: "lab", sessionType: "skill", label: "Skill Development", ack: true },
  ipitch: { kind: "lab", sessionType: "ipitch", label: "iPitch Performance", ack: true },
  combined: { kind: "lab", sessionType: "skill", label: "Combined Hitting Session", ack: true, combined: true },
  college: { kind: "lab", sessionType: "college_pro", label: "College and Pro Session", ack: true },
  call: { kind: "call", sessionType: null, label: "Call with Bobby", ack: false },
};

let windowStart = chicagoToday(); // start of the current 10-day window
let currentDays = null;
let selectedOption = null; // 'skill' | 'ipitch' | 'combined' | 'college' | 'call'
let selected = null; // {date, start, end, kind, sessionType, combined, secondStart, secondEnd}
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

function typeBadge(s) {
  if (s.kind === "call") return "Call";
  if (s.sessionType === "skill") return "Skill Dev";
  if (s.sessionType === "ipitch") return "iPitch";
  if (s.sessionType === "college_pro") return "College/Pro";
  return "Lab";
}

function rosterText(roster) {
  if (!roster.length) return "";
  return roster.map((x) => `${x.firstName} ${x.lastInitial}.${x.age != null ? ` (Age ${x.age})` : ""}`).join(", ");
}

// Sessions shown for the selected option on one day.
function visibleSlots(day) {
  if (!selectedOption) return [];
  if (selectedOption === "call") return day.calls.map((s) => ({ ...s, isCall: true }));
  if (selectedOption === "combined") {
    return day.sessions.filter((s) => s.sessionType === "skill" && s.combinedAvailable);
  }
  if (selectedOption === "college") {
    return day.sessions.filter((s) => s.sessionType === "college_pro");
  }
  return day.sessions.filter((s) => s.sessionType === OPTION_META[selectedOption].sessionType);
}

function renderDays() {
  const today = chicagoToday();
  const first = currentDays.days[0];
  const last = currentDays.days[currentDays.days.length - 1];
  $("week-label").textContent = fmtDay(first.date) + " – " + fmtDay(last.date);
  $("back-today").classList.toggle("hidden", windowStart <= today);
  const box = $("week");
  box.innerHTML = "";
  if (!selectedOption) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "Pick one of the five options above to see available dates and times.";
    box.appendChild(p);
    updateUsageLine();
    return;
  }
  for (const day of currentDays.days) {
    if (day.date < today) continue; // past days are invisible to bookers
    const slots = visibleSlots(day);
    const div = document.createElement("div");
    div.className = "day";
    const h = document.createElement("h2");
    h.textContent = fmtDay(day.date) + (day.date === today ? " — Today" : "");
    div.appendChild(h);
    const isCallDay = selectedOption === "call";
    if (!isCallDay && day.blockedReason !== null) {
      const p = document.createElement("p");
      p.className = "closed";
      p.textContent = "Closed — " + (day.blockedReason || "lab closed");
      div.appendChild(p);
    } else if (!slots.length) {
      const p = document.createElement("p");
      p.className = "closed";
      p.textContent = isCallDay ? "No call times this day" : "No open sessions this day";
      div.appendChild(p);
    }
    for (const s of slots) {
      const row = document.createElement("div");
      row.className = "session";
      const info = document.createElement("div");
      info.className = "info";
      const time = document.createElement("div");
      time.className = "time";
      if (selectedOption === "combined") {
        time.textContent =
          fmtTime(s.start) + " – " + fmtTime(s.combinedNext) + " Skill Dev, then " +
          fmtTime(s.combinedNext) + " – " + fmtTime(nextEnd(day, s)) + " iPitch";
      } else {
        time.textContent = fmtTime(s.start) + " – " + fmtTime(s.end);
      }
      info.appendChild(time);
      const badge = document.createElement("div");
      badge.className = "label-badge";
      badge.textContent = selectedOption === "combined" ? "Combined" : typeBadge(s);
      info.appendChild(badge);
      if (s.label && s.label !== "College/Pro Only") {
        const lb = document.createElement("div");
        lb.className = "label-badge";
        lb.textContent = s.label;
        info.appendChild(lb);
      }
      const spots = document.createElement("div");
      spots.className = "spots";
      if (selectedOption === "call") {
        spots.textContent = s.filled >= s.capacity ? "Taken" : "Available";
      } else {
        spots.textContent = `${s.filled} of ${s.capacity} spots filled` + (s.spotsLeft > 0 ? ` — ${s.spotsLeft} left` : " — full");
      }
      info.appendChild(spots);
      const roster = rosterText(s.roster);
      if (roster) {
        const r = document.createElement("div");
        r.className = "roster";
        r.textContent = roster;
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

// End time of the iPitch slot that follows a combined skill slot.
function nextEnd(day, skillSlot) {
  const next = day.sessions.find((s) => s.start === skillSlot.combinedNext);
  return next ? next.end : skillSlot.end;
}

function selectOption(option) {
  selectedOption = option;
  selected = null;
  document.querySelectorAll(".option-card").forEach((c) => {
    c.classList.toggle("selected", c.dataset.option === option);
  });
  $("selected-session").textContent = "Pick a date and time below.";
  $("ack-box").classList.toggle("hidden", !OPTION_META[option].ack);
  $("ack").checked = false;
  renderDays();
  $("week").scrollIntoView({ behavior: "smooth" });
}

function selectSession(date, s) {
  const meta = OPTION_META[selectedOption];
  if (selectedOption === "combined") {
    const day = currentDays.days.find((d) => d.date === date);
    selected = {
      date, start: s.start, end: s.end, kind: "lab", sessionType: "skill",
      combined: true, secondStart: s.combinedNext, secondEnd: nextEnd(day, s),
    };
    $("selected-session").innerHTML =
      `Selected: <strong>Combined — ${esc(fmtDay(date))}, ${esc(fmtTime(s.start))} – ${esc(fmtTime(selected.secondEnd))}</strong>` +
      ` <span class="label-badge">Combined</span><br><span class="muted">Skill Dev ${esc(fmtTime(s.start))} – ${esc(fmtTime(s.combinedNext))} + iPitch ${esc(fmtTime(s.combinedNext))} – ${esc(fmtTime(selected.secondEnd))} · Uses both weekly sessions</span>`;
  } else if (selectedOption === "call") {
    selected = { date, start: s.start, end: s.end, kind: "call", sessionType: null, combined: false };
    $("selected-session").innerHTML =
      `Selected: <strong>Call with Bobby — ${esc(fmtDay(date))}, ${esc(fmtTime(s.start))} – ${esc(fmtTime(s.end))}</strong>`;
  } else {
    selected = { date, start: s.start, end: s.end, kind: "lab", sessionType: meta.sessionType, combined: false };
    $("selected-session").innerHTML =
      `Selected: <strong>${esc(meta.label)} — ${esc(fmtDay(date))}, ${esc(fmtTime(s.start))} – ${esc(fmtTime(s.end))}</strong>` +
      ` <span class="label-badge">${esc(typeBadge(s))}</span>`;
  }
  $("ack-box").classList.toggle("hidden", !meta.ack);
  $("book-card").scrollIntoView({ behavior: "smooth", block: "center" });
}

function updateUsageLine() {
  const u = currentDays && currentDays.usage;
  $("usage-line").textContent = u
    ? `Weekly Sessions Remaining: ${u.remaining} of ${u.included} included sessions this week. (Guidance — max 2 per week.)`
    : "Your membership includes 2 sessions per week as a guide.";
}

async function confirmBooking() {
  const err = $("book-error");
  err.classList.add("hidden");
  if (!selectedOption) {
    err.textContent = "Pick one of the five options above first.";
    err.classList.remove("hidden");
    return;
  }
  if (!selected) {
    err.textContent = "Pick a session above first.";
    err.classList.remove("hidden");
    return;
  }
  const meta = OPTION_META[selectedOption];
  if (meta.ack && !$("ack").checked) {
    err.textContent = "Please check the acknowledgment box before confirming.";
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

  // Soft age-group warning: if the booker's age is 3+ years away from
  // everyone already in the group, nudge toward a closer-age session.
  if (selected.kind === "lab" && selected.sessionType !== "college_pro") {
    try {
      const day = currentDays.days.find((d) => d.date === selected.date);
      const slot = day && day.sessions.find((x) => x.start === selected.start);
      const ages = slot ? slot.roster.map((x) => x.age).filter((x) => x != null) : [];
      if (ages.length) {
        const r = await fetch("/api/athlete-age?" + new URLSearchParams({ email, firstName, date: selected.date }));
        const { age } = await r.json();
        if (age != null && ages.every((x) => Math.abs(x - age) >= 3)) {
          const lo = Math.min(...ages), hi = Math.max(...ages);
          const range = lo === hi ? `age ${lo}` : `ages ${lo}–${hi}`;
          const ok = confirm(
            `Quick heads-up on ages\n\nThis group is mostly ${range}, and ${firstName} is ${age}. ` +
            `Groups run best when ages are close, so you may want to pick a session with hitters nearer his age.\n\n` +
            `You can still book this session if it works best for your schedule.\n\n` +
            `OK = book this one anyway · Cancel = pick a different session`
          );
          if (!ok) return;
        }
      }
    } catch (_) { /* warning is best-effort; never block booking */ }
  }
  const btn = $("confirm-booking");
  btn.disabled = true;
  btn.textContent = "Booking…";
  try {
    const res = await fetch("/api/book", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        firstName, lastName, email, phone,
        date: selected.date, start: selected.start,
        kind: selected.kind, sessionType: selected.sessionType, combined: selected.combined,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Booking failed.");
    try {
      localStorage.setItem("bsf-lab-contact", JSON.stringify({ firstName, lastName, email, phone }));
    } catch (_) {}
    const panel = $("confirm-panel");
    let whenHtml;
    let label;
    if (data.bookings) {
      const [b1, b2] = data.bookings;
      label = "Combined Hitting Session";
      whenHtml = `<strong>${esc(b1.firstName)} ${esc(b1.lastName)}</strong> — ${esc(fmtDay(b1.date))}, ${esc(fmtTime(b1.start))} – ${esc(fmtTime(b2.end))}<br>` +
        `<span class="muted">Skill Dev ${esc(fmtTime(b1.start))} – ${esc(fmtTime(b1.end))} + iPitch ${esc(fmtTime(b2.start))} – ${esc(fmtTime(b2.end))} · Uses both weekly sessions</span>`;
    } else {
      label = meta.label;
      whenHtml = `<strong>${esc(data.booking.firstName)} ${esc(data.booking.lastName)}</strong> — ${esc(fmtDay(data.booking.date))}, ${esc(fmtTime(data.booking.start))} – ${esc(fmtTime(data.booking.end))}`;
    }
    panel.innerHTML =
      `<h2>You're booked!</h2>` +
      `<p>${label} — ${whenHtml}</p>` +
      `<p>A confirmation email is on its way to ${esc(email)}.</p>` +
      (selected.kind === "lab" ? `<p>${esc(PREP_MESSAGE)}</p>` : "") +
      `<p><a href="${esc(data.icsUrl)}">Add to your phone's calendar (.ics)</a>` +
      `<a href="${esc(data.googleCalLink)}" target="_blank" rel="noopener">Add to Google Calendar</a></p>` +
      (data.usage ? `<p class="muted">Weekly Sessions Remaining: ${data.usage.remaining} of ${data.usage.included} included sessions.</p>` : "");
    panel.classList.remove("hidden");
    panel.scrollIntoView({ behavior: "smooth" });
    selected = null;
    $("selected-session").textContent = "No session selected yet.";
    $("ack").checked = false;
    await loadDays();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = "Confirm Booking";
  }
}

function bookingLabel(b) {
  if (b.kind === "call") return "Call with Bobby";
  if (b.combinedGroup) return "Combined";
  if (b.sessionType === "skill") return "Skill Dev";
  if (b.sessionType === "ipitch") return "iPitch";
  if (b.sessionType === "college_pro") return "College/Pro";
  return "Lab";
}

async function findBookings() {
  const email = $("manage-email").value.trim();
  const box = $("my-bookings");
  if (!email) { box.innerHTML = `<p class="error">Enter your email first.</p>`; return; }
  box.innerHTML = "<p class='muted'>Looking…</p>";
  const res = await fetch("/api/my-bookings?email=" + encodeURIComponent(email));
  const data = await res.json();
  if (!res.ok) { box.innerHTML = `<p class="error">${esc(data.error || "Failed.")}</p>`; return; }
  // Group combined legs (same combined_group) into one entry.
  const groups = new Map();
  for (const b of data.bookings) {
    const key = b.combinedGroup ? "combined:" + b.combinedGroup : "single:" + b.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  }
  const entries = [...groups.values()].map((legs) => {
    legs.sort((a, b2) => (a.start < b2.start ? -1 : 1));
    return { legs, first: legs[0], combined: legs.length > 1 };
  });
  entries.sort((a, b2) => (a.first.date < b2.first.date ? -1 : a.first.date > b2.first.date ? 1 : a.first.start < b2.first.start ? -1 : 1));
  const upcoming = entries.filter((e) => e.first.status === "confirmed");
  const past = entries.filter((e) => e.first.status !== "confirmed");
  if (!entries.length) { box.innerHTML = "<p>No bookings found for that email.</p>"; return; }
  let html = "";
  for (const e of upcoming) {
    const when = e.combined
      ? `${fmtDay(e.first.date)}, ${fmtTime(e.first.start)} – ${fmtTime(e.legs[1].end)} (Combined)`
      : `${fmtDay(e.first.date)}, ${fmtTime(e.first.start)} – ${fmtTime(e.first.end)}`;
    html += `<div class="booking-row"><div class="binfo"><strong>${esc(e.first.firstName)} ${esc(e.first.lastName)}</strong> <span class="label-badge">${esc(bookingLabel(e.first))}</span><br>${esc(when)}</div>` +
      `<div><button class="link" data-cancel="${e.first.id}">Cancel</button> ` +
      `<button class="link" data-resched="${e.first.id}">Reschedule</button></div></div>`;
  }
  for (const e of past) {
    const when = e.combined
      ? `${fmtDay(e.first.date)}, ${fmtTime(e.first.start)} – ${fmtTime(e.legs[1].end)} (Combined)`
      : `${fmtDay(e.first.date)}, ${fmtTime(e.first.start)}`;
    html += `<div class="booking-row"><div class="binfo muted">${esc(e.first.firstName)} ${esc(e.first.lastName)} — ${esc(when)} (${esc(e.first.status)}${e.first.forfeited ? ", forfeited" : ""})</div></div>`;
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
    const count = data.forfeitCount || 1;
    const msg = data.isCombined
      ? `${FORFEIT_WARNING}\n\nThis combined booking will forfeit ${count} of your 2 weekly sessions.`
      : FORFEIT_WARNING;
    if (!confirm(msg)) return;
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

// Open sessions a booking can move to, by its kind.
function rescheduleOptions(booking) {
  const options = [];
  for (const day of currentDays.days) {
    if (day.date < chicagoToday()) continue;
    if (booking.kind === "call") {
      for (const s of day.calls) {
        if (!s.closedReason) options.push({ date: day.date, start: s.start, end: s.end, kind: "call", label: "Call with Bobby" });
      }
    } else if (booking.combinedGroup) {
      for (const s of day.sessions) {
        if (s.sessionType === "skill" && s.combinedAvailable) {
          options.push({ date: day.date, start: s.start, end: nextEnd(day, s), kind: "lab", label: "Combined" });
        }
      }
    } else {
      for (const s of day.sessions) {
        if (!s.closedReason && s.sessionType === booking.sessionType) {
          options.push({ date: day.date, start: s.start, end: s.end, kind: "lab", label: bookingLabel(booking) });
        }
      }
    }
  }
  return options;
}

async function rescheduleBooking(id, email) {
  // Load the booking first so we know its kind.
  const listRes = await fetch("/api/my-bookings?email=" + encodeURIComponent(email));
  const listData = await listRes.json();
  const booking = (listData.bookings || []).find((b) => b.id === Number(id));
  if (!booking) { alert("Booking not found."); return; }
  const options = rescheduleOptions(booking);
  if (!options.length) { alert("No open sessions in the next 10 days — try the next 10 days."); return; }
  const choice = prompt(
    "Pick a new session (type the number):\n" +
    options.map((o, i) => `${i + 1}. ${fmtDay(o.date)}, ${fmtTime(o.start)} – ${fmtTime(o.end)} (${o.label})`).join("\n")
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

document.querySelectorAll(".option-card").forEach((card) => {
  card.addEventListener("click", () => selectOption(card.dataset.option));
});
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
