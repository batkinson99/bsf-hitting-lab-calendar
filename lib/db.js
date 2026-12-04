// Postgres layer for the BSF Hitting lab booking site.
// Works with any Postgres (Neon serverless via DATABASE_URL).
// All queries go through pool.query() so a pg-compatible pool can be injected
// (used by local tests with pg-mem).
const { Pool } = require("pg");
const crypto = require("crypto");
const t = require("./time");

const OWNER_EMAIL = "batkinson@bsfperformance.com";
const DEFAULT_CAPACITY = 4;
const WEEKLY_INCLUDED = 2;
const BOOKING_DEADLINE_HOURS = 6;
const CANCEL_HOURS = 12;

// Weekly template: 45-minute sessions, 5-minute buffers — except the
// weekday 1:00–3:00 PM College/Pro Only slots, which are 1-hour sessions.
const TEMPLATE = [
  // Mon–Fri 1:00–3:00 PM — College/Pro Only (1-hour sessions)
  ...[1, 2, 3, 4, 5].flatMap((wd) => [
    { weekday: wd, start: "13:00", end: "14:00", label: "College/Pro Only" },
    { weekday: wd, start: "14:00", end: "15:00", label: "College/Pro Only" },
  ]),
  // Mon–Fri 3:00–7:55 PM
  ...[1, 2, 3, 4, 5].flatMap((wd) => [
    { weekday: wd, start: "15:00", end: "15:45" },
    { weekday: wd, start: "15:50", end: "16:35" },
    { weekday: wd, start: "16:40", end: "17:25" },
    { weekday: wd, start: "17:30", end: "18:15" },
    { weekday: wd, start: "18:20", end: "19:05" },
    { weekday: wd, start: "19:10", end: "19:55" },
  ]),
  // Sat 9:00 AM–12:15 PM
  { weekday: 6, start: "09:00", end: "09:45" },
  { weekday: 6, start: "09:50", end: "10:35" },
  { weekday: 6, start: "10:40", end: "11:25" },
  { weekday: 6, start: "11:30", end: "12:15" },
];

// One-off sessions (date-specific, NOT part of the weekly template).
const ONE_OFFS = [
  // Sunday Dec 6, 2026 — Week 1 only. Assessments ran during the week.
  { date: "2026-12-06", start: "09:00", end: "09:45", capacity: 4 },
  { date: "2026-12-06", start: "09:50", end: "10:35", capacity: 4 },
  { date: "2026-12-06", start: "10:40", end: "11:25", capacity: 4 },
  { date: "2026-12-06", start: "11:30", end: "12:15", capacity: 4 },
];

function createPool(databaseUrl) {
  if (!databaseUrl) return null;
  const ssl = /neon\.tech|sslmode=require/i.test(databaseUrl)
    ? { rejectUnauthorized: false }
    : undefined;
  return new Pool({
    connectionString: databaseUrl,
    ssl,
    max: 5,
    connectionTimeoutMillis: 10000,
  });
}

async function initSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions_template (
      id SERIAL PRIMARY KEY,
      weekday INTEGER NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      capacity INTEGER NOT NULL DEFAULT 4,
      UNIQUE (weekday, start_time)
    );
    CREATE TABLE IF NOT EXISTS session_overrides (
      id SERIAL PRIMARY KEY,
      date DATE NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      capacity INTEGER NOT NULL DEFAULT 4,
      added BOOLEAN NOT NULL DEFAULT TRUE,
      removed BOOLEAN NOT NULL DEFAULT FALSE,
      UNIQUE (date, start_time)
    );
    CREATE TABLE IF NOT EXISTS blocked_days (
      date DATE PRIMARY KEY,
      reason TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS bookings (
      id SERIAL PRIMARY KEY,
      date DATE NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'confirmed',
      forfeited BOOLEAN NOT NULL DEFAULT FALSE,
      ics_token TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      cancelled_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS deliveries (
      id SERIAL PRIMARY KEY,
      booking_id INTEGER,
      kind TEXT NOT NULL,
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body_text TEXT NOT NULL,
      body_html TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      sent_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS admin_tokens (
      id SERIAL PRIMARY KEY,
      token_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // `label` marks restricted sessions (e.g. "College/Pro Only"). Added after
  // the tables already existed in production, so ALTER — CREATE TABLE IF NOT
  // EXISTS alone would never add the column to the live tables.
  await pool.query(`ALTER TABLE sessions_template ADD COLUMN IF NOT EXISTS label TEXT;`);
  await pool.query(`ALTER TABLE session_overrides ADD COLUMN IF NOT EXISTS label TEXT;`);
}

async function seed(pool) {
  for (const s of TEMPLATE) {
    await pool.query(
      `INSERT INTO sessions_template (weekday, start_time, end_time, capacity, label)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [s.weekday, s.start, s.end, DEFAULT_CAPACITY, s.label || null]
    );
  }
  for (const o of ONE_OFFS) {
    await pool.query(
      `INSERT INTO session_overrides (date, start_time, end_time, capacity, added, removed, label)
       VALUES ($1, $2, $3, $4, TRUE, FALSE, $5) ON CONFLICT DO NOTHING`,
      [o.date, o.start, o.end, o.capacity, o.label || null]
    );
  }
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('default_capacity', $1) ON CONFLICT DO NOTHING`,
    [String(DEFAULT_CAPACITY)]
  );
}

async function getSetting(pool, key) {
  const r = await pool.query("SELECT value FROM settings WHERE key = $1", [key]);
  return r.rows.length ? r.rows[0].value : null;
}

async function setSetting(pool, key, value) {
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, value]
  );
}

// ---- Week / rolling-days views -------------------------------------------
// Build one day's view (template + overrides + blocked days + bookings).
// Shared by getWeek (Mon–Sun) and getDays (rolling N-day window).
async function buildDay(pool, date) {
  const wd = t.weekdayOf(date);
  const tmpl = await pool.query(
    "SELECT start_time, end_time, capacity, label FROM sessions_template WHERE weekday = $1 ORDER BY start_time",
    [wd]
  );
  const overrides = await pool.query(
    "SELECT start_time, end_time, capacity, label, added, removed FROM session_overrides WHERE date = $1",
    [date]
  );
  const blocked = await pool.query("SELECT reason FROM blocked_days WHERE date = $1", [date]);
  const booked = await pool.query(
    "SELECT start_time, first_name, last_name, email FROM bookings WHERE date = $1 AND status = 'confirmed' ORDER BY start_time",
    [date]
  );

  const byStart = new Map();
  for (const row of tmpl.rows) {
    byStart.set(row.start_time, {
      date,
      start: row.start_time,
      end: row.end_time,
      capacity: row.capacity,
      label: row.label || null,
      fromTemplate: true,
    });
  }
  for (const row of overrides.rows) {
    if (row.removed) {
      byStart.delete(row.start_time);
    } else if (row.added) {
      byStart.set(row.start_time, {
        date,
        start: row.start_time,
        end: row.end_time,
        capacity: row.capacity,
        label: row.label || null,
        fromTemplate: false,
      });
    }
  }

  const now = t.nowChicago();
  const sessions = [];
  for (const s of [...byStart.values()].sort((a, b) => (a.start < b.start ? -1 : 1))) {
    const roster = booked.rows
      .filter((b) => b.start_time === s.start)
      .map((b) => ({ firstName: b.first_name, lastInitial: (b.last_name || "?").charAt(0) }));
    const startDt = t.sessionStart(date, s.start);
    let closedReason = null;
    if (blocked.rows.length) closedReason = "blocked";
    else if (startDt <= now) closedReason = "past";
    else if (startDt.diff(now, "hours").hours < BOOKING_DEADLINE_HOURS) closedReason = "deadline";
    else if (roster.length >= s.capacity) closedReason = "full";
    sessions.push({
      ...s,
      filled: roster.length,
      spotsLeft: Math.max(0, s.capacity - roster.length),
      roster,
      closedReason,
    });
  }
  return {
    date,
    blockedReason: blocked.rows.length ? blocked.rows[0].reason : null,
    sessions,
  };
}

async function getWeek(pool, weekStart) {
  const days = [];
  const monday = t.mondayOf(weekStart);
  for (let i = 0; i < 7; i++) {
    days.push(await buildDay(pool, t.addDays(monday, i)));
  }
  return { weekStart: monday, days };
}

// Rolling window: `count` consecutive days starting at startDate.
// Day objects are identical in shape to getWeek's.
async function getDays(pool, startDate, count) {
  const days = [];
  for (let i = 0; i < count; i++) {
    days.push(await buildDay(pool, t.addDays(startDate, i)));
  }
  return { start: startDate, days };
}

// Weekly usage for one email (Mon–Sun week containing weekStart).
async function weeklyUsage(pool, email, weekStart) {
  const monday = t.mondayOf(weekStart);
  const sunday = t.addDays(monday, 6);
  const r = await pool.query(
    `SELECT COUNT(*)::int AS n FROM bookings
     WHERE lower(email) = lower($1) AND status = 'confirmed'
       AND date >= $2 AND date <= $3`,
    [email, monday, sunday]
  );
  const used = r.rows[0].n;
  return { used, remaining: Math.max(0, WEEKLY_INCLUDED - used), included: WEEKLY_INCLUDED };
}

// ---- Bookings --------------------------------------------------------------
function newIcsToken() {
  return crypto.randomBytes(12).toString("hex");
}

async function findSession(pool, date, start) {
  const week = await getWeek(pool, date);
  const day = week.days.find((d) => d.date === date);
  if (!day) return null;
  return day.sessions.find((s) => s.start === start) || null;
}

async function book(pool, { firstName, lastName, email, phone, date, start }) {
  const session = await findSession(pool, date, start);
  if (!session) throw Object.assign(new Error("That session does not exist."), { code: 404 });
  if (session.closedReason === "past") throw Object.assign(new Error("That session has already passed."), { code: 400 });
  if (session.closedReason === "blocked") throw Object.assign(new Error("The lab is closed that day."), { code: 400 });
  if (session.closedReason === "deadline")
    throw Object.assign(new Error("Bookings close 6 hours before a session starts."), { code: 400 });
  if (session.closedReason === "full" || session.spotsLeft <= 0)
    throw Object.assign(new Error("That session is full."), { code: 400 });

  const dup = await pool.query(
    `SELECT id FROM bookings WHERE lower(email) = lower($1) AND date = $2 AND start_time = $3 AND status = 'confirmed'`,
    [email, date, start]
  );
  if (dup.rows.length)
    throw Object.assign(new Error("This email is already booked into that session."), { code: 409 });

  const token = newIcsToken();
  const r = await pool.query(
    `INSERT INTO bookings (date, start_time, end_time, first_name, last_name, email, phone, status, ics_token)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'confirmed', $8) RETURNING *`,
    [date, start, session.end, firstName.trim(), lastName.trim(), email.trim(), phone.trim(), token]
  );
  const booking = rowToBooking(r.rows[0]);
  booking.label = session.label || null;
  return booking;
}

async function getBooking(pool, id) {
  const r = await pool.query("SELECT * FROM bookings WHERE id = $1", [id]);
  return r.rows.length ? rowToBooking(r.rows[0]) : null;
}

async function myBookings(pool, email) {
  const r = await pool.query(
    `SELECT * FROM bookings WHERE lower(email) = lower($1) ORDER BY date, start_time`,
    [email]
  );
  return r.rows.map(rowToBooking);
}

async function cancelBooking(pool, id, email) {
  const b = await getBooking(pool, id);
  if (!b) throw Object.assign(new Error("Booking not found."), { code: 404 });
  if (b.email.toLowerCase() !== email.toLowerCase())
    throw Object.assign(new Error("That booking belongs to a different email."), { code: 403 });
  if (b.status !== "confirmed") throw Object.assign(new Error("That booking is already cancelled."), { code: 400 });
  const startDt = t.sessionStart(b.date, b.start);
  const hoursAway = startDt.diff(t.nowChicago(), "hours").hours;
  if (hoursAway < CANCEL_HOURS) {
    // Inside 12 hours: the session is forfeited. Caller must confirm.
    return { booking: b, needsForfeitConfirm: true, hoursAway };
  }
  await pool.query(
    "UPDATE bookings SET status = 'cancelled', cancelled_at = now() WHERE id = $1",
    [id]
  );
  return { booking: { ...b, status: "cancelled" }, needsForfeitConfirm: false, hoursAway };
}

async function confirmForfeitCancel(pool, id, email) {
  const b = await getBooking(pool, id);
  if (!b) throw Object.assign(new Error("Booking not found."), { code: 404 });
  if (b.email.toLowerCase() !== email.toLowerCase())
    throw Object.assign(new Error("That booking belongs to a different email."), { code: 403 });
  if (b.status !== "confirmed") throw Object.assign(new Error("That booking is already cancelled."), { code: 400 });
  await pool.query(
    "UPDATE bookings SET status = 'cancelled', forfeited = TRUE, cancelled_at = now() WHERE id = $1",
    [id]
  );
  return { ...b, status: "cancelled", forfeited: true };
}

async function rescheduleBooking(pool, id, email, newDate, newStart) {
  const b = await getBooking(pool, id);
  if (!b) throw Object.assign(new Error("Booking not found."), { code: 404 });
  if (b.email.toLowerCase() !== email.toLowerCase())
    throw Object.assign(new Error("That booking belongs to a different email."), { code: 403 });
  if (b.status !== "confirmed") throw Object.assign(new Error("That booking is already cancelled."), { code: 400 });
  const oldStartDt = t.sessionStart(b.date, b.start);
  if (oldStartDt.diff(t.nowChicago(), "hours").hours < CANCEL_HOURS)
    throw Object.assign(
      new Error("Inside 12 hours the session is forfeited and cannot be rescheduled."),
      { code: 400 }
    );
  const target = await findSession(pool, newDate, newStart);
  if (!target || target.closedReason)
    throw Object.assign(new Error("That session is not available."), { code: 400 });
  const dup = await pool.query(
    `SELECT id FROM bookings WHERE lower(email) = lower($1) AND date = $2 AND start_time = $3 AND status = 'confirmed' AND id <> $4`,
    [email, newDate, newStart, id]
  );
  if (dup.rows.length)
    throw Object.assign(new Error("This email is already booked into that session."), { code: 409 });
  const r = await pool.query(
    `UPDATE bookings SET date = $1, start_time = $2, end_time = $3 WHERE id = $4 RETURNING *`,
    [newDate, newStart, target.end, id]
  );
  const booking = rowToBooking(r.rows[0]);
  booking.label = target.label || null;
  return { oldBooking: b, booking };
}

function rowToBooking(row) {
  return {
    id: row.id,
    date: row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date).slice(0, 10),
    start: row.start_time,
    end: row.end_time,
    firstName: row.first_name,
    lastName: row.last_name,
    email: row.email,
    phone: row.phone,
    status: row.status,
    forfeited: !!row.forfeited,
    icsToken: row.ics_token,
    createdAt: row.created_at,
  };
}

// ---- Deliveries (outbox) ---------------------------------------------------
async function queueDelivery(pool, { bookingId, kind, toEmail, subject, bodyText, bodyHtml }) {
  const r = await pool.query(
    `INSERT INTO deliveries (booking_id, kind, to_email, subject, body_text, body_html, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'queued') RETURNING *`,
    [bookingId, kind, toEmail, subject, bodyText, bodyHtml]
  );
  return r.rows[0];
}

async function listDeliveries(pool, limit = 100) {
  const r = await pool.query(
    "SELECT * FROM deliveries ORDER BY created_at DESC LIMIT $1",
    [limit]
  );
  return r.rows;
}

async function pendingDeliveries(pool, limit = 50) {
  const r = await pool.query(
    "SELECT * FROM deliveries WHERE status = 'queued' ORDER BY created_at ASC LIMIT $1",
    [limit]
  );
  return r.rows;
}

async function markDelivery(pool, id, status, error) {
  await pool.query(
    `UPDATE deliveries SET status = $2, error = $3, attempts = attempts + 1,
     sent_at = CASE WHEN $2 = 'sent' THEN now() ELSE sent_at END WHERE id = $1`,
    [id, status, error || null]
  );
}

// ---- Admin -----------------------------------------------------------------
async function addSessionOverride(pool, { date, start, end, capacity, added, removed, label }) {
  await pool.query(
    `INSERT INTO session_overrides (date, start_time, end_time, capacity, added, removed, label)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (date, start_time) DO UPDATE
     SET end_time = EXCLUDED.end_time, capacity = EXCLUDED.capacity,
         added = EXCLUDED.added, removed = EXCLUDED.removed, label = EXCLUDED.label`,
    [date, start, end, capacity, !!added, !!removed, label || null]
  );
}

async function removeSessionOverride(pool, date, start) {
  await pool.query("DELETE FROM session_overrides WHERE date = $1 AND start_time = $2", [date, start]);
}

async function blockDay(pool, date, reason) {
  await pool.query(
    `INSERT INTO blocked_days (date, reason) VALUES ($1, $2)
     ON CONFLICT (date) DO UPDATE SET reason = EXCLUDED.reason`,
    [date, reason || ""]
  );
}

async function unblockDay(pool, date) {
  await pool.query("DELETE FROM blocked_days WHERE date = $1", [date]);
}

async function listOverrides(pool) {
  const r = await pool.query("SELECT * FROM session_overrides ORDER BY date, start_time");
  return r.rows;
}

async function listBlockedDays(pool) {
  const r = await pool.query("SELECT * FROM blocked_days ORDER BY date");
  return r.rows;
}

// ---- Push subscriptions (web push) ----------------------------------------
async function savePushSubscription(pool, { endpoint, p256dh, auth }) {
  await pool.query(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth)
     VALUES ($1, $2, $3)
     ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
    [endpoint, p256dh, auth]
  );
}

async function removePushSubscription(pool, endpoint) {
  await pool.query("DELETE FROM push_subscriptions WHERE endpoint = $1", [endpoint]);
}

async function listPushSubscriptions(pool) {
  const r = await pool.query("SELECT endpoint, p256dh, auth FROM push_subscriptions ORDER BY created_at");
  return r.rows.map((row) => ({
    endpoint: row.endpoint,
    keys: { p256dh: row.p256dh, auth: row.auth },
  }));
}

async function countPushSubscriptions(pool) {
  const r = await pool.query("SELECT COUNT(*)::int AS n FROM push_subscriptions");
  return r.rows[0].n;
}

async function allBookings(pool, limit = 500) {
  const r = await pool.query(
    "SELECT * FROM bookings ORDER BY date DESC, start_time DESC LIMIT $1",
    [limit]
  );
  return r.rows.map(rowToBooking);
}

module.exports = {
  OWNER_EMAIL,
  DEFAULT_CAPACITY,
  WEEKLY_INCLUDED,
  BOOKING_DEADLINE_HOURS,
  CANCEL_HOURS,
  createPool,
  initSchema,
  seed,
  getSetting,
  setSetting,
  getWeek,
  getDays,
  weeklyUsage,
  findSession,
  book,
  getBooking,
  myBookings,
  cancelBooking,
  confirmForfeitCancel,
  rescheduleBooking,
  queueDelivery,
  listDeliveries,
  pendingDeliveries,
  markDelivery,
  addSessionOverride,
  removeSessionOverride,
  blockDay,
  unblockDay,
  listOverrides,
  listBlockedDays,
  allBookings,
  savePushSubscription,
  removePushSubscription,
  listPushSubscriptions,
  countPushSubscriptions,
};
