// BSF Hitting Lab — public no-account booking site.
// Express + Postgres (Neon via DATABASE_URL). No build step.
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const db = require("./lib/db");
const mail = require("./lib/email");
const push = require("./lib/push");
const t = require("./lib/time");

const app = express();
const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const RELAY_KEY = process.env.RELAY_KEY || "";

app.use(express.json({ limit: "256kb" }));
// Service workers must not be cached, or updates can take a day to reach a phone.
app.get("/sw.js", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "public", "sw.js"));
});
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h" }));

let pool = null;
let dbReady = false;

function requireDb(req, res, next) {
  if (!pool || !dbReady) {
    return res.status(503).json({
      error: "Database not connected yet. The booking database (Neon) is not configured — bookings are paused until it is connected.",
    });
  }
  next();
}

function baseUrl(req) {
  const proto = req.headers["x-forwarded-proto"] || req.protocol;
  const host = req.headers["x-forwarded-host"] || req.get("host");
  return `${proto}://${host}`;
}

// ---- Outbox flush ----------------------------------------------------------
async function flushOutbox() {
  if (!pool || !dbReady) return;
  try {
    const pending = await db.pendingDeliveries(pool, 20);
    for (const d of pending) {
      try {
        const sent = await mail.trySendDirect(d);
        if (sent) await db.markDelivery(pool, d.id, "sent");
      } catch (err) {
        await db.markDelivery(pool, d.id, "failed", String(err && err.message ? err.message : err));
      }
    }
  } catch (_) {
    // Never let email break booking.
  }
}

async function queueBookingEmails(req, view, verb) {
  const url = baseUrl(req);
  const conf = mail.confirmationEmail(view, url);
  await db.queueDelivery(pool, {
    bookingId: view.id,
    kind: verb === "Lab session booked" ? "confirmation" : "confirmation_update",
    toEmail: view.email,
    subject: conf.subject,
    bodyText: conf.text,
    bodyHtml: conf.html,
  });
  const owner = mail.ownerEmail(view, verb);
  await db.queueDelivery(pool, {
    bookingId: view.id,
    kind: "owner_copy",
    toEmail: db.OWNER_EMAIL,
    subject: owner.subject,
    bodyText: owner.text,
    bodyHtml: owner.html,
  });
  flushOutbox().catch(() => {});
}

// For a combined booking, one confirmation covers both legs (single email
// to the family, single owner copy, single push).
async function queueCombinedEmails(req, legs, verb) {
  const view = mail.combinedView(legs[0], legs[1]);
  await queueBookingEmails(req, view, verb);
  return view;
}

// ---- Public API ------------------------------------------------------------
app.get("/api/health", (req, res) => {
  res.json({ ok: true, db: dbReady, time: t.nowChicago().toISO() });
});

// Web Push public key for the admin subscribe flow. Public by design —
// the private key never leaves the server environment.
app.get("/api/push-public-key", (req, res) => {
  res.json({ publicKey: push.getPublicKey() });
});

app.get("/api/week", requireDb, async (req, res) => {
  try {
    const start = typeof req.query.start === "string" && req.query.start ? req.query.start : t.todayStr();
    const week = await db.getWeek(pool, start);
    const email = typeof req.query.email === "string" ? req.query.email : "";
    let usage = null;
    if (email) usage = await db.weeklyUsage(pool, email, start);
    res.json({ ...week, usage });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// Rolling window for the public booking page: N consecutive days starting
// at `start` (default 10, cap 31). Start is clamped to today — past days
// never render. Same day objects as /api/week; usage is the Mon–Sun week
// containing `start`, so the "Weekly Sessions Remaining" line keeps working.
app.get("/api/days", requireDb, async (req, res) => {
  try {
    const today = t.todayStr();
    let start = typeof req.query.start === "string" && req.query.start ? req.query.start : today;
    if (start < today) start = today;
    let days = 10;
    if (typeof req.query.days === "string" && req.query.days !== "") {
      const n = parseInt(req.query.days, 10);
      if (!Number.isNaN(n)) days = Math.min(31, Math.max(1, n));
    }
    const result = await db.getDays(pool, start, days);
    // Public calendar: a group comes off once it closes (6-hour deadline
    // passed or session past). Open and full groups stay visible.
    for (const day of result.days) {
      day.sessions = day.sessions.filter(
        (s) => s.closedReason !== "deadline" && s.closedReason !== "past"
      );
    }
    const email = typeof req.query.email === "string" ? req.query.email : "";
    let usage = null;
    if (email) usage = await db.weeklyUsage(pool, email, start);
    res.json({ ...result, usage });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});


// Age of a booker from the roster (for the soft age-group warning).
app.get("/api/athlete-age", requireDb, async (req, res) => {
  try {
    const email = typeof req.query.email === "string" ? req.query.email : "";
    const firstName = typeof req.query.firstName === "string" ? req.query.firstName : "";
    const date = typeof req.query.date === "string" && req.query.date ? req.query.date : t.todayStr();
    const roster = await db.listRoster(pool);
    res.json({ age: db.ageFor(roster, email, firstName, date) });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

app.post("/api/book", requireDb, async (req, res) => {
  try {
    const { firstName, lastName, email, phone, date, start, kind, sessionType, combined } = req.body || {};
    if (!firstName || !lastName || !email || !phone || !date || !start)
      return res.status(400).json({ error: "First name, last name, email, phone, date and session are all required." });
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "That email address does not look right." });
    if (kind && kind !== "lab" && kind !== "call")
      return res.status(400).json({ error: "Unknown booking type." });
    if (combined) {
      if (kind === "call") return res.status(400).json({ error: "Calls can't be combined." });
      const { bookings, combinedGroup } = await db.bookCombined(pool, { firstName, lastName, email, phone, date, start });
      const view = await queueCombinedEmails(req, bookings, "Lab session booked");
      push.notifyBooking(pool, view, "booked").catch(() => {});
      const usage = await db.weeklyUsage(pool, email, date);
      return res.json({
        bookings,
        combinedGroup,
        usage,
        googleCalLink: mail.googleCalLink(view),
        icsUrl: `/api/ics/${bookings[0].id}?token=${bookings[0].icsToken}`,
      });
    }
    const booking = await db.book(pool, { firstName, lastName, email, phone, date, start, kind: kind || "lab", sessionType: sessionType || null });
    const verb = booking.kind === "call" ? "Call with Bobby booked" : "Lab session booked";
    await queueBookingEmails(req, booking, verb);
    // Best-effort push: never blocks or fails the booking response.
    push.notifyBooking(pool, booking, "booked").catch(() => {});
    const usage = await db.weeklyUsage(pool, email, date);
    res.json({
      booking,
      usage,
      googleCalLink: mail.googleCalLink(booking),
      icsUrl: `/api/ics/${booking.id}?token=${booking.icsToken}`,
    });
  } catch (err) {
    res.status(err.code || 500).json({ error: err.message || "Booking failed." });
  }
});

app.get("/api/my-bookings", requireDb, async (req, res) => {
  try {
    const email = req.query.email;
    if (!email || !EMAIL_RE.test(email)) return res.status(400).json({ error: "A valid email is required." });
    const bookings = await db.myBookings(pool, email);
    res.json({ bookings });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/cancel", requireDb, async (req, res) => {
  try {
    const { bookingId, email, confirmForfeit } = req.body || {};
    if (!bookingId || !email) return res.status(400).json({ error: "Booking and email are required." });
    if (confirmForfeit) {
      const booking = await db.confirmForfeitCancel(pool, bookingId, email);
      if (booking.combinedGroup && booking.legs) {
        const view = mail.combinedView(booking.legs[0], booking.legs[1]);
        view.forfeited = booking.forfeited;
        await queueCombinedEmails(req, booking.legs, "Lab session cancelled (forfeited)");
        push.notifyBooking(pool, view, "cancelled").catch(() => {});
        return res.json({ booking, legs: booking.legs });
      }
      const verb = booking.kind === "call" ? "Call with Bobby cancelled" : "Lab session cancelled (forfeited)";
      await queueBookingEmails(req, booking, verb);
      push.notifyBooking(pool, booking, "cancelled").catch(() => {});
      return res.json({ booking });
    }
    const result = await db.cancelBooking(pool, bookingId, email);
    if (result.needsForfeitConfirm) {
      return res.json({
        needsForfeitConfirm: true,
        hoursAway: result.hoursAway,
        forfeitCount: result.forfeitCount || 1,
        isCombined: !!(result.legs && result.legs.length > 1),
      });
    }
    if (result.legs && result.legs.length > 1) {
      await queueCombinedEmails(req, result.legs, "Lab session cancelled");
      const view = mail.combinedView(result.legs[0], result.legs[1]);
      push.notifyBooking(pool, view, "cancelled").catch(() => {});
      return res.json({ booking: result.booking, legs: result.legs });
    }
    const verb = result.booking.kind === "call" ? "Call with Bobby cancelled" : "Lab session cancelled";
    await queueBookingEmails(req, result.booking, verb);
    push.notifyBooking(pool, result.booking, "cancelled").catch(() => {});
    res.json({ booking: result.booking });
  } catch (err) {
    res.status(err.code || 500).json({ error: err.message || "Cancel failed." });
  }
});

app.post("/api/reschedule", requireDb, async (req, res) => {
  try {
    const { bookingId, email, date, start } = req.body || {};
    if (!bookingId || !email || !date || !start)
      return res.status(400).json({ error: "Booking, email, date and session are required." });
    const { oldBooking, booking, legs, oldLegs } = await db.rescheduleBooking(pool, bookingId, email, date, start);
    if (legs && legs.length > 1) {
      const view = await queueCombinedEmails(req, legs, "Lab session rescheduled");
      const oldView = mail.combinedView(oldLegs[0], oldLegs[1]);
      push.notifyBooking(pool, view, "rescheduled", oldView).catch(() => {});
      return res.json({
        booking,
        legs,
        oldBooking,
        googleCalLink: mail.googleCalLink(view),
        icsUrl: `/api/ics/${booking.id}?token=${booking.icsToken}`,
      });
    }
    const verb = booking.kind === "call" ? "Call with Bobby rescheduled" : "Lab session rescheduled";
    await queueBookingEmails(req, booking, verb);
    push.notifyBooking(pool, booking, "rescheduled", oldBooking).catch(() => {});
    res.json({
      booking,
      oldBooking,
      googleCalLink: mail.googleCalLink(booking),
      icsUrl: `/api/ics/${booking.id}?token=${booking.icsToken}`,
    });
  } catch (err) {
    res.status(err.code || 500).json({ error: err.message || "Reschedule failed." });
  }
});

app.get("/api/ics/:id", requireDb, async (req, res) => {
  try {
    const booking = await db.getBooking(pool, req.params.id);
    if (!booking || booking.icsToken !== req.query.token)
      return res.status(404).send("Not found.");
    // A combined booking's .ics spans both legs (100 minutes).
    let view = booking;
    if (booking.combinedGroup) {
      const legs = await db.getCombinedLegs(pool, booking.combinedGroup);
      if (legs.length > 1) view = mail.combinedView(legs[0], legs[1]);
    }
    const ics = mail.icsContent(view, baseUrl(req));
    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="bsf-lab-session-${booking.date}.ics"`);
    res.send(ics);
  } catch (err) {
    res.status(500).send("Failed.");
  }
});

app.get("/api/export.csv", requireDb, async (req, res) => {
  // Public daily backup: bookings export. No emails or phone numbers are
  // included in the public export; the full export lives in admin.
  try {
    const bookings = await db.allBookings(pool, 1000);
    const lines = ["date,start,end,first_name,last_initial,kind,session_type,status,created_at"];
    for (const b of bookings) {
      lines.push(
        [b.date, b.start, b.end, b.firstName, (b.lastName || "?").charAt(0), b.kind, b.sessionType || "", b.status, b.createdAt]
          .map((v) => `"${String(v).replace(/"/g, '""')}"`)
          .join(",")
      );
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="bsf-lab-bookings.csv"`);
    res.send(lines.join("\n"));
  } catch (err) {
    res.status(500).send("Failed.");
  }
});

// ---- Relay (VM-side outbox sender) ----------------------------------------
function requireRelay(req, res, next) {
  if (!RELAY_KEY || req.headers["x-relay-key"] !== RELAY_KEY) {
    return res.status(401).json({ error: "Unauthorized." });
  }
  next();
}

app.get("/api/relay/outbox", requireDb, requireRelay, async (req, res) => {
  try {
    const pending = await db.pendingDeliveries(pool, 50);
    res.json({ deliveries: pending });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/relay/outbox/:id/:result", requireDb, requireRelay, async (req, res) => {
  try {
    const { id, result } = req.params;
    if (result !== "sent" && result !== "failed") return res.status(400).json({ error: "Bad result." });
    await db.markDelivery(pool, id, result, req.body && req.body.error ? String(req.body.error) : null);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// ---- Admin -----------------------------------------------------------------
function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function adminAuthed(req) {
  if (!pool || !dbReady) return false;
  const raw = req.headers.authorization || "";
  const token = raw.startsWith("Bearer ") ? raw.slice(7) : req.cookies?.admin_token;
  if (!token) return false;
  const r = await pool.query(
    "SELECT id FROM admin_tokens WHERE token_hash = $1 AND expires_at > now()",
    [hashToken(token)]
  );
  return r.rows.length > 0;
}

function requireAdmin(req, res, next) {
  adminAuthed(req)
    .then((ok) => (ok ? next() : res.status(401).json({ error: "Admin sign-in required." })))
    .catch(() => res.status(500).json({ error: "Auth check failed." }));
}

// Minimal cookie parsing (no extra dependency).
app.use((req, res, next) => {
  req.cookies = {};
  const header = req.headers.cookie;
  if (header) {
    for (const part of header.split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k) req.cookies[k] = decodeURIComponent(v.join("="));
    }
  }
  next();
});

app.get("/api/admin/status", async (req, res) => {
  const authed = await adminAuthed(req).catch(() => false);
  let needsSetup = false;
  if (pool && dbReady) {
    needsSetup = (await db.getSetting(pool, "admin_password_hash")) === null && !process.env.ADMIN_PASSWORD;
  }
  res.json({ authed, needsSetup, db: dbReady });
});

app.post("/api/admin/setup", requireDb, async (req, res) => {
  try {
    if (process.env.ADMIN_PASSWORD)
      return res.status(400).json({ error: "Admin password is set by the server environment." });
    if ((await db.getSetting(pool, "admin_password_hash")) !== null)
      return res.status(400).json({ error: "Admin is already set up." });
    const { password } = req.body || {};
    if (!password || password.length < 8)
      return res.status(400).json({ error: "Choose a password of at least 8 characters." });
    await db.setSetting(pool, "admin_password_hash", await bcrypt.hash(password, 10));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/admin/login", requireDb, async (req, res) => {
  try {
    const { password } = req.body || {};
    const stored = await db.getSetting(pool, "admin_password_hash");
    let ok = false;
    if (stored) ok = await bcrypt.compare(password || "", stored);
    if (!ok) return res.status(401).json({ error: "Wrong password." });
    const token = crypto.randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await pool.query("INSERT INTO admin_tokens (token_hash, expires_at) VALUES ($1, $2)", [
      hashToken(token),
      expires.toISOString(),
    ]);
    res.setHeader(
      "Set-Cookie",
      `admin_token=${token}; HttpOnly; Path=/; Max-Age=${30 * 24 * 60 * 60}; SameSite=Lax`
    );
    res.json({ ok: true, token });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/admin/logout", requireAdmin, async (req, res) => {
  res.setHeader("Set-Cookie", "admin_token=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax");
  res.json({ ok: true });
});

app.get("/api/admin/overview", requireDb, requireAdmin, async (req, res) => {
  try {
    const week = await db.getWeek(pool, t.todayStr());
    const deliveries = await db.listDeliveries(pool, 50);
    const upcoming = await db.allBookings(pool, 200);
    res.json({ week, deliveries, upcoming: upcoming.filter((b) => b.status === "confirmed") });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.get("/api/admin/schedule", requireDb, requireAdmin, async (req, res) => {
  try {
    res.json({
      overrides: await db.listOverrides(pool),
      blocked: await db.listBlockedDays(pool),
    });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});


app.post("/api/admin/book", requireDb, requireAdmin, async (req, res) => {
  try {
    const { firstName, lastName, email, phone, date, start, kind } = req.body || {};
    if (!firstName || !lastName || !email || !phone || !date || !start)
      return res.status(400).json({ error: "First name, last name, email, phone, date and session are all required." });
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "That email address does not look right." });
    const booking = await db.bookAdmin(pool, { firstName, lastName, email, phone, date, start, kind: kind || "lab" });
    await queueBookingEmails(req, booking, "Lab session booked");
    push.notifyBooking(pool, booking, "booked").catch(() => {});
    res.json({ booking });
  } catch (err) {
    res.status(err.code || 500).json({ error: err.message || "Booking failed." });
  }
});

app.post("/api/admin/session-override", requireDb, requireAdmin, async (req, res) => {
  try {
    const { date, start, end, capacity, added, removed } = req.body || {};
    if (!date || !start) return res.status(400).json({ error: "Date and start time are required." });
    await db.addSessionOverride(pool, {
      date,
      start,
      end: end || start,
      capacity: Number(capacity) || db.DEFAULT_CAPACITY,
      added: added !== false,
      removed: !!removed,
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/admin/session-override/delete", requireDb, requireAdmin, async (req, res) => {
  try {
    const { date, start } = req.body || {};
    await db.removeSessionOverride(pool, date, start);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/admin/block-day", requireDb, requireAdmin, async (req, res) => {
  try {
    const { date, reason } = req.body || {};
    if (!date) return res.status(400).json({ error: "Date is required." });
    await db.blockDay(pool, date, reason || "");
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/admin/unblock-day", requireDb, requireAdmin, async (req, res) => {
  try {
    await db.unblockDay(pool, req.body.date);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.get("/api/admin/deliveries", requireDb, requireAdmin, async (req, res) => {
  try {
    res.json({ deliveries: await db.listDeliveries(pool, 200) });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/admin/deliveries/:id/retry", requireDb, requireAdmin, async (req, res) => {
  try {
    await pool.query("UPDATE deliveries SET status = 'queued', error = NULL WHERE id = $1", [req.params.id]);
    flushOutbox().catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// ---- Member roster (ages for session cards) -------------------------------
// The roster is member PII, so it lives only in the database — never in the
// repo. Import it from the assessment email list (CSV rows: first name,
// last name, email, date of birth) after deploy, or whenever it changes.
app.get("/api/admin/roster", requireDb, requireAdmin, async (req, res) => {
  try {
    res.json({ roster: await db.listRoster(pool) });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/admin/roster/import", requireDb, requireAdmin, async (req, res) => {
  try {
    const rows = (req.body && req.body.rows) || [];
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > 500)
      return res.status(400).json({ error: "Send 1–500 roster rows." });
    const count = await db.seedRoster(pool, rows);
    res.json({ ok: true, imported: count, total: (await db.listRoster(pool)).length });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.get("/api/admin/export.csv", requireDb, requireAdmin, async (req, res) => {
  try {
    const bookings = await db.allBookings(pool, 5000);
    const lines = ["id,date,start,end,first_name,last_name,email,phone,kind,session_type,combined_group,status,forfeited,created_at"];
    for (const b of bookings) {
      lines.push(
        [b.id, b.date, b.start, b.end, b.firstName, b.lastName, b.email, b.phone, b.kind, b.sessionType || "", b.combinedGroup || "", b.status, b.forfeited, b.createdAt]
          .map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`)
          .join(",")
      );
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="bsf-lab-bookings-full.csv"`);
    res.send(lines.join("\n"));
  } catch (err) {
    res.status(500).send("Failed.");
  }
});

// ---- Web Push (admin notifications) ----------------------------------------
// Bobby subscribes from /admin.html. Pushes fire on book/cancel/reschedule;
// owner-copy emails are untouched.
app.post("/api/admin/push-subscribe", requireDb, requireAdmin, async (req, res) => {
  try {
    res.json(await push.subscribe(pool, req.body && req.body.subscription));
  } catch (err) {
    res.status(400).json({ error: String(err.message || err) });
  }
});

app.post("/api/admin/push-unsubscribe", requireDb, requireAdmin, async (req, res) => {
  try {
    res.json(await push.unsubscribe(pool, req.body && req.body.endpoint));
  } catch (err) {
    res.status(400).json({ error: String(err.message || err) });
  }
});

app.get("/api/admin/push-status", requireDb, requireAdmin, async (req, res) => {
  try {
    res.json(await push.status(pool));
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/admin/push-test", requireDb, requireAdmin, async (req, res) => {
  try {
    res.json(await push.sendTest(pool));
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// Change the admin password. Existing sessions stay signed in; use the new
// password next time you sign in.
app.post("/api/admin/change-password", requireDb, requireAdmin, async (req, res) => {
  try {
    const { newPassword } = req.body || {};
    if (!newPassword || newPassword.length < 8)
      return res.status(400).json({ error: "Choose a password of at least 8 characters." });
    await db.setSetting(pool, "admin_password_hash", await bcrypt.hash(newPassword, 10));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// ---- Boot ------------------------------------------------------------------
// injectedPool is for local tests (pg-mem): when given, it is used instead of
// DATABASE_URL. Returns the listening server.
async function boot(injectedPool) {
  if (injectedPool) {
    pool = injectedPool;
    await db.initSchema(pool);
    await db.seed(pool);
    dbReady = true;
    console.log("Database connected (injected).");
  } else if (process.env.DATABASE_URL) {
    try {
      pool = db.createPool(process.env.DATABASE_URL);
      await pool.query("SELECT 1");
      await db.initSchema(pool);
      await db.seed(pool);
      if (process.env.ADMIN_PASSWORD) {
        const existing = await db.getSetting(pool, "admin_password_hash");
        if (!existing) {
          await db.setSetting(pool, "admin_password_hash", await bcrypt.hash(process.env.ADMIN_PASSWORD, 10));
        }
      }
      dbReady = true;
      console.log("Database connected.");
    } catch (err) {
      console.error("Database connection failed — running without a database:", err.message);
      pool = null;
      dbReady = false;
    }
  } else {
    console.log("No DATABASE_URL — running without a database. Booking API returns 503 until Neon is connected.");
  }
  // Retry the database every minute if it was not ready (e.g. Neon string added later).
  setInterval(async () => {
    if (dbReady || !process.env.DATABASE_URL) return;
    try {
      pool = db.createPool(process.env.DATABASE_URL);
      await pool.query("SELECT 1");
      await db.initSchema(pool);
      await db.seed(pool);
      dbReady = true;
      console.log("Database connected (retry).");
    } catch (_) {
      if (pool) { try { await pool.end(); } catch (_) {} pool = null; }
    }
  }, 60000);

  return app.listen(PORT, () => console.log(`BSF lab booking listening on ${PORT}`));
}

if (require.main === module) {
  boot();
}

module.exports = { app, boot };
