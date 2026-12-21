// Postgres layer for the BSF Hitting lab booking site.
// Works with any Postgres (Neon serverless via DATABASE_URL).
// All queries go through pool.query() so a pg-compatible pool can be injected
// (used by local tests with pg-mem).
const { Pool } = require("pg");
const crypto = require("crypto");
const t = require("./time");

const OWNER_EMAIL = "batkinson@bsfperformance.com";
const DEFAULT_CAPACITY = 4;
const CALL_CAPACITY = 1;
const WEEKLY_INCLUDED = 2;
const BOOKING_DEADLINE_HOURS = 6;
const CANCEL_HOURS = 12;

// Session kinds and types.
// kind: 'lab' (coached hitting session) or 'call' (call with Bobby).
// session_type (lab only): 'skill' | 'ipitch' | 'college_pro'.
// Lab slots alternate skill / iPitch, slot by slot, starting with Skill
// Development at the first slot of the day (confirmed by Bobby Dec 6, 2026).
// College/Pro Only hour slots keep their label and type 'college_pro'.
// Sessions are 50 minutes with NO buffer (Bobby, Dec 6, 2026) — start times
// are unchanged from the old 45-minute schedule so existing bookings stay
// valid; only end times changed.
const SESSION_TYPE_SKILL = "skill";
const SESSION_TYPE_IPITCH = "ipitch";
const SESSION_TYPE_COLLEGE_PRO = "college_pro";

// Type by slot start time. Weekday and Saturday start sets do not overlap,
// so the start alone determines the type (Dec 6 Sunday one-offs use the
// Saturday starts and map the same way). Admin one-offs at other starts
// get type null (generic lab session, shown under both hitting options).
function sessionTypeFor(start, label) {
  if (label === "College/Pro Only") return SESSION_TYPE_COLLEGE_PRO;
  switch (start) {
    case "13:00":
    case "14:00":
      return SESSION_TYPE_COLLEGE_PRO;
    case "15:00":
    case "16:40":
    case "18:20":
    case "09:00":
    case "10:40":
      return SESSION_TYPE_SKILL;
    case "15:50":
    case "17:30":
    case "19:10":
    case "09:50":
    case "11:30":
      return SESSION_TYPE_IPITCH;
    default:
      return null;
  }
}

// Weekly template: 50-minute lab sessions back-to-back, plus 30-minute
// call slots (capacity 1). Call hours (Bobby, Dec 6, 2026): weekdays
// 10:00 AM–12:00 PM, Monday & Thursday 8:00–10:00 PM, Saturday 3:00–5:00 PM.
const TEMPLATE = [
  // Mon–Fri 1:00–3:00 PM — College/Pro Only (1-hour sessions)
  ...[1, 2, 3, 4, 5].flatMap((wd) => [
    { weekday: wd, start: "13:00", end: "14:00", label: "College/Pro Only", kind: "lab" },
    { weekday: wd, start: "14:00", end: "15:00", label: "College/Pro Only", kind: "lab" },
  ]),
  // Mon–Fri 3:00–8:00 PM (50 min each, back-to-back)
  ...[1, 2, 3, 4, 5].flatMap((wd) => [
    { weekday: wd, start: "15:00", end: "15:50", kind: "lab" },
    { weekday: wd, start: "15:50", end: "16:40", kind: "lab" },
    { weekday: wd, start: "16:40", end: "17:30", kind: "lab" },
    { weekday: wd, start: "17:30", end: "18:20", kind: "lab" },
    { weekday: wd, start: "18:20", end: "19:10", kind: "lab" },
    { weekday: wd, start: "19:10", end: "20:00", kind: "lab" },
  ]),
  // Sat 9:00 AM–12:20 PM (50 min each, back-to-back)
  { weekday: 6, start: "09:00", end: "09:50", kind: "lab" },
  { weekday: 6, start: "09:50", end: "10:40", kind: "lab" },
  { weekday: 6, start: "10:40", end: "11:30", kind: "lab" },
  { weekday: 6, start: "11:30", end: "12:20", kind: "lab" },
  // Call slots — weekdays 10:00 AM–12:00 PM (30 min)
  ...[1, 2, 3, 4, 5].flatMap((wd) => [
    { weekday: wd, start: "10:00", end: "10:30", kind: "call" },
    { weekday: wd, start: "10:30", end: "11:00", kind: "call" },
    { weekday: wd, start: "11:00", end: "11:30", kind: "call" },
    { weekday: wd, start: "11:30", end: "12:00", kind: "call" },
  ]),
  // Call slots — Monday & Thursday 8:00–10:00 PM (30 min)
  ...[1, 4].flatMap((wd) => [
    { weekday: wd, start: "20:00", end: "20:30", kind: "call" },
    { weekday: wd, start: "20:30", end: "21:00", kind: "call" },
    { weekday: wd, start: "21:00", end: "21:30", kind: "call" },
    { weekday: wd, start: "21:30", end: "22:00", kind: "call" },
  ]),
  // Call slots — Saturday 3:00–5:00 PM (30 min)
  { weekday: 6, start: "15:00", end: "15:30", kind: "call" },
  { weekday: 6, start: "15:30", end: "16:00", kind: "call" },
  { weekday: 6, start: "16:00", end: "16:30", kind: "call" },
  { weekday: 6, start: "16:30", end: "17:00", kind: "call" },
];

// One-off sessions (date-specific, NOT part of the weekly template).
const ONE_OFFS = [
  // Sunday Dec 6, 2026 — Week 1 only. Assessments ran during the week.
  { date: "2026-12-06", start: "09:00", end: "09:50", capacity: 4, kind: "lab" },
  { date: "2026-12-06", start: "09:50", end: "10:40", capacity: 4, kind: "lab" },
  { date: "2026-12-06", start: "10:40", end: "11:30", capacity: 4, kind: "lab" },
  { date: "2026-12-06", start: "11:30", end: "12:20", capacity: 4, kind: "lab" },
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
    CREATE TABLE IF NOT EXISTS roster (
      email TEXT NOT NULL,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL DEFAULT '',
      date_of_birth DATE NOT NULL,
      PRIMARY KEY (email, first_name)
    );
  `);
  // `label` marks restricted sessions (e.g. "College/Pro Only"). Added after
  // the tables already existed in production, so ALTER — CREATE TABLE IF NOT
  // EXISTS alone would never add the column to the live tables.
  await pool.query(`ALTER TABLE sessions_template ADD COLUMN IF NOT EXISTS label TEXT;`);
  await pool.query(`ALTER TABLE session_overrides ADD COLUMN IF NOT EXISTS label TEXT;`);
  // Dec 6, 2026 rebuild: session kinds/types, combined bookings, call slots.
  await pool.query(`ALTER TABLE sessions_template ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'lab';`);
  await pool.query(`ALTER TABLE sessions_template ADD COLUMN IF NOT EXISTS session_type TEXT;`);
  await pool.query(`ALTER TABLE session_overrides ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'lab';`);
  await pool.query(`ALTER TABLE session_overrides ADD COLUMN IF NOT EXISTS session_type TEXT;`);
  await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'lab';`);
  await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS session_type TEXT;`);
  await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS combined_group TEXT;`);
}

function dateStr(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

async function seed(pool) {
  // Upsert (not insert-if-absent): the 50-minute rebuild changes end times
  // on template rows that already exist in the live DB, and the upsert is
  // what migrates them. Same for the Dec 6 one-offs.
  for (const s of TEMPLATE) {
    await pool.query(
      `INSERT INTO sessions_template (weekday, start_time, end_time, capacity, label, kind, session_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (weekday, start_time) DO UPDATE
       SET end_time = EXCLUDED.end_time, capacity = EXCLUDED.capacity,
           label = EXCLUDED.label, kind = EXCLUDED.kind, session_type = EXCLUDED.session_type`,
      [
        s.weekday,
        s.start,
        s.end,
        s.kind === "call" ? CALL_CAPACITY : DEFAULT_CAPACITY,
        s.label || null,
        s.kind || "lab",
        sessionTypeFor(s.start, s.label || null),
      ]
    );
  }
  for (const o of ONE_OFFS) {
    await pool.query(
      `INSERT INTO session_overrides (date, start_time, end_time, capacity, added, removed, label, kind, session_type)
       VALUES ($1, $2, $3, $4, TRUE, FALSE, $5, $6, $7)
       ON CONFLICT (date, start_time) DO UPDATE
       SET end_time = EXCLUDED.end_time, capacity = EXCLUDED.capacity,
           added = EXCLUDED.added, removed = EXCLUDED.removed,
           label = EXCLUDED.label, kind = EXCLUDED.kind, session_type = EXCLUDED.session_type`,
      [o.date, o.start, o.end, o.capacity, o.label || null, o.kind || "lab", sessionTypeFor(o.start, o.label || null)]
    );
  }
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('default_capacity', $1) ON CONFLICT DO NOTHING`,
    [String(DEFAULT_CAPACITY)]
  );
  // Existing bookings keep their slot (same start time) — only the end time
  // moves from 45 to 50 minutes so displays, emails and calendar exports
  // show the new duration. No booking is cancelled or moved by this.
  await migrateBookingEndTimes(pool);
}

// Bring confirmed lab bookings' end_time in line with the current template /
// overrides for their (date, start). Idempotent; returns how many rows moved.
async function migrateBookingEndTimes(pool) {
  const tmpl = await pool.query("SELECT weekday, start_time, end_time, kind FROM sessions_template");
  const ovs = await pool.query(
    "SELECT date, start_time, end_time FROM session_overrides WHERE added AND NOT removed"
  );
  const bookings = await pool.query(
    "SELECT id, date, start_time, end_time FROM bookings WHERE status = 'confirmed' AND kind = 'lab'"
  );
  let changed = 0;
  for (const b of bookings.rows) {
    const d = dateStr(b.date);
    const ov = ovs.rows.find((o) => dateStr(o.date) === d && o.start_time === b.start_time);
    let end = ov ? ov.end_time : null;
    if (!end) {
      const wd = t.weekdayOf(d);
      const row = tmpl.rows.find((r) => r.weekday === wd && r.start_time === b.start_time && r.kind === "lab");
      end = row ? row.end_time : null;
    }
    if (end && end !== b.end_time) {
      await pool.query("UPDATE bookings SET end_time = $1 WHERE id = $2", [end, b.id]);
      changed += 1;
    }
  }
  return changed;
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

// ---- Roster (member ages for session cards) -------------------------------
// Seeded by the admin import (POST /api/admin/roster/import) from the
// assessment email list — the roster is member PII, so it lives only in the
// database, never in the repo. Email stored lowercased; (email, first_name)
// is the key because two siblings can share one family email.
async function listRoster(pool) {
  const r = await pool.query(
    "SELECT email, first_name, last_name, date_of_birth FROM roster ORDER BY last_name, first_name"
  );
  return r.rows.map((row) => ({
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    dob: dateStr(row.date_of_birth),
  }));
}

async function seedRoster(pool, rows) {
  let upserted = 0;
  for (const r of rows || []) {
    if (!r || !r.email || !r.dob || !r.firstName) continue;
    await pool.query(
      `INSERT INTO roster (email, first_name, last_name, date_of_birth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email, first_name) DO UPDATE
       SET last_name = EXCLUDED.last_name, date_of_birth = EXCLUDED.date_of_birth`,
      [String(r.email).toLowerCase(), r.firstName, r.lastName || "", r.dob]
    );
    upserted += 1;
  }
  return upserted;
}

// Age of a booker on the session date, from the roster. Matches by email
// (case-insensitive); when siblings share a family email, prefer the row
// whose first name matches the booking. Null when the booker isn't in the
// roster (name shows without an age).
function ageFor(rosterRows, email, firstName, onDate) {
  const matches = (rosterRows || []).filter(
    (r) => r.email.toLowerCase() === String(email || "").toLowerCase()
  );
  if (!matches.length) return null;
  const exact = matches.find(
    (r) => r.firstName.toLowerCase() === String(firstName || "").toLowerCase()
  );
  return t.ageOn((exact || matches[0]).dob, onDate);
}

// ---- Week / rolling-days views -------------------------------------------
// Build one day's view (template + overrides + blocked days + bookings).
// Shared by getWeek (Mon–Sun) and getDays (rolling N-day window).
async function buildDay(pool, date, rosterRows) {
  const wd = t.weekdayOf(date);
  const tmpl = await pool.query(
    "SELECT start_time, end_time, capacity, label, kind, session_type FROM sessions_template WHERE weekday = $1 ORDER BY start_time",
    [wd]
  );
  const overrides = await pool.query(
    "SELECT start_time, end_time, capacity, label, kind, session_type, added, removed FROM session_overrides WHERE date = $1",
    [date]
  );
  const blocked = await pool.query("SELECT reason FROM blocked_days WHERE date = $1", [date]);
  const booked = await pool.query(
    "SELECT start_time, first_name, last_name, email, kind, session_type, combined_group FROM bookings WHERE date = $1 AND status = 'confirmed' ORDER BY start_time",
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
      kind: row.kind || "lab",
      sessionType: row.session_type || sessionTypeFor(row.start_time, row.label || null),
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
        kind: row.kind || "lab",
        sessionType: row.session_type || sessionTypeFor(row.start_time, row.label || null),
        fromTemplate: false,
      });
    }
  }

  const now = t.nowChicago();
  const isBlocked = blocked.rows.length > 0;
  const sessions = [];
  const calls = [];
  const sorted = [...byStart.values()].sort((a, b) => (a.start < b.start ? -1 : 1));
  for (const s of sorted) {
    const roster = booked.rows
      .filter((b) => b.start_time === s.start && (b.kind || "lab") === s.kind)
      .map((b) => ({
        firstName: b.first_name,
        lastInitial: (b.last_name || "?").charAt(0),
        age: ageFor(rosterRows, b.email, b.first_name, date),
        combined: !!b.combined_group,
      }));
    const startDt = t.sessionStart(date, s.start);
    let closedReason = null;
    // Blocked days close the lab only — calls with Bobby still happen.
    if (s.kind === "lab" && isBlocked) closedReason = "blocked";
    else if (startDt <= now) closedReason = "past";
    else if (startDt.diff(now, "hours").hours < BOOKING_DEADLINE_HOURS) closedReason = "deadline";
    else if (roster.length >= s.capacity) closedReason = "full";
    const slot = {
      ...s,
      filled: roster.length,
      spotsLeft: Math.max(0, s.capacity - roster.length),
      roster,
      closedReason,
    };
    if (s.kind === "call") calls.push(slot);
    else sessions.push(slot);
  }
  // Combined availability: a Skill slot pairs with the next slot when that
  // slot is iPitch, open, and has space. The pair books both atomically.
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    if (s.sessionType !== SESSION_TYPE_SKILL) continue;
    const next = sessions[i + 1];
    s.combinedNext = next && next.sessionType === SESSION_TYPE_IPITCH ? next.start : null;
    s.combinedAvailable =
      !s.closedReason &&
      !!s.combinedNext &&
      !next.closedReason &&
      next.spotsLeft > 0;
  }
  return {
    date,
    blockedReason: isBlocked ? blocked.rows[0].reason : null,
    sessions,
    calls,
  };
}

async function getWeek(pool, weekStart) {
  const rosterRows = await listRoster(pool);
  const days = [];
  const monday = t.mondayOf(weekStart);
  for (let i = 0; i < 7; i++) {
    days.push(await buildDay(pool, t.addDays(monday, i), rosterRows));
  }
  return { weekStart: monday, days };
}

// Rolling window: `count` consecutive days starting at startDate.
// Day objects are identical in shape to getWeek's.
async function getDays(pool, startDate, count) {
  const rosterRows = await listRoster(pool);
  const days = [];
  for (let i = 0; i < count; i++) {
    days.push(await buildDay(pool, t.addDays(startDate, i), rosterRows));
  }
  return { start: startDate, days };
}

// Weekly usage for one email (Mon–Sun week containing weekStart).
// Counts confirmed LAB bookings only — calls never count, and a combined
// booking counts as 2 (two rows). Display only: no weekly limit is enforced.
async function weeklyUsage(pool, email, weekStart) {
  const monday = t.mondayOf(weekStart);
  const sunday = t.addDays(monday, 6);
  const r = await pool.query(
    `SELECT COUNT(*)::int AS n FROM bookings
     WHERE lower(email) = lower($1) AND status = 'confirmed' AND kind = 'lab'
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

function err(message, code) {
  return Object.assign(new Error(message), { code });
}

async function findSlot(pool, date, start, kind) {
  const week = await getWeek(pool, date);
  const day = week.days.find((d) => d.date === date);
  if (!day) return null;
  const list = kind === "call" ? day.calls : day.sessions;
  return list.find((s) => s.start === start) || null;
}

async function findSession(pool, date, start) {
  return findSlot(pool, date, start, "lab");
}

// The pair a combined booking would take: the skill slot at `start` plus
// the iPitch slot right after it. Null when the start is not a skill slot
// with an available iPitch follow-up.
async function getCombinedPair(pool, date, start) {
  const week = await getWeek(pool, date);
  const day = week.days.find((d) => d.date === date);
  if (!day) return null;
  const first = day.sessions.find((s) => s.start === start);
  if (!first || first.sessionType !== SESSION_TYPE_SKILL || !first.combinedAvailable) return null;
  const second = day.sessions.find((s) => s.start === first.combinedNext);
  if (!second) return null;
  return { first, second };
}

function checkSlotOpen(slot, kind) {
  const what = kind === "call" ? "That call slot" : "That session";
  if (!slot) throw err(`${what} does not exist.`, 404);
  if (slot.closedReason === "past") throw err(`${what} has already passed.`, 400);
  if (slot.closedReason === "blocked") throw err("The lab is closed that day.", 400);
  if (slot.closedReason === "deadline")
    throw err("Bookings close 6 hours before a session starts.", 400);
  if (slot.closedReason === "full" || slot.spotsLeft <= 0)
    throw err(kind === "call" ? "That call slot is already taken." : "That session is full.", 400);
}

async function checkDup(pool, email, date, start, excludeId) {
  const dup = await pool.query(
    `SELECT id FROM bookings WHERE lower(email) = lower($1) AND date = $2 AND start_time = $3 AND status = 'confirmed'
     ${excludeId ? "AND id <> $4" : ""}`,
    excludeId ? [email, date, start, excludeId] : [email, date, start]
  );
  if (dup.rows.length) throw err("This email is already booked into that session.", 409);
}

// Book one slot: a lab session (skill / iPitch / College/Pro) or a call.
// No weekly limit is enforced — the 2-per-week guidance is display only.
async function book(pool, { firstName, lastName, email, phone, date, start, kind = "lab", sessionType = null }) {
  const slot = await findSlot(pool, date, start, kind);
  checkSlotOpen(slot, kind);
  // When the member picked a session type, the slot must be that type.
  // Slots with no type (admin one-offs at odd times) accept any type.
  if (kind === "lab" && sessionType && slot.sessionType && slot.sessionType !== sessionType)
    throw err("That session is not the type you picked.", 400);
  await checkDup(pool, email, date, start);

  const token = newIcsToken();
  const r = await pool.query(
    `INSERT INTO bookings (date, start_time, end_time, first_name, last_name, email, phone, status, ics_token, kind, session_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'confirmed', $8, $9, $10) RETURNING *`,
    [date, start, slot.end, firstName.trim(), lastName.trim(), email.trim(), phone.trim(), token, kind, slot.sessionType]
  );
  const booking = rowToBooking(r.rows[0]);
  booking.label = slot.label || null;
  return booking;
}


// Admin booking: same as book() but bypasses the 6-hour booking deadline
// (Bobby adding a hitter himself). Still respects capacity, blocked days,
// past sessions, and duplicates.
async function bookAdmin(pool, { firstName, lastName, email, phone, date, start, kind = "lab" }) {
  const slot = await findSlot(pool, date, start, kind);
  if (!slot) throw err("That session does not exist.", 404);
  if (slot.closedReason === "past") throw err("That session has already passed.", 400);
  if (slot.closedReason === "blocked") throw err("The lab is closed that day.", 400);
  if (slot.spotsLeft <= 0) throw err("That session is full.", 400);
  await checkDup(pool, email, date, start);
  const token = newIcsToken();
  const r = await pool.query(
    `INSERT INTO bookings (date, start_time, end_time, first_name, last_name, email, phone, status, ics_token, kind, session_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'confirmed', $8, $9, $10) RETURNING *`,
    [date, start, slot.end, firstName.trim(), lastName.trim(), email.trim(), phone.trim(), token, kind, slot.sessionType]
  );
  const booking = rowToBooking(r.rows[0]);
  booking.label = slot.label || null;
  return booking;
}

// Book a combined session: a skill slot plus the iPitch slot right after it.
// Both rows go in with ONE INSERT (atomic — both or neither) and share a
// combined_group id, so cancelling one cancels the pair.
async function bookCombined(pool, { firstName, lastName, email, phone, date, start }) {
  const pair = await getCombinedPair(pool, date, start);
  if (!pair) throw err("That combined session is not available — both back-to-back sessions need an open spot.", 400);
  await checkDup(pool, email, date, pair.first.start);
  await checkDup(pool, email, date, pair.second.start);
  const group = crypto.randomBytes(8).toString("hex");
  const r = await pool.query(
    `INSERT INTO bookings (date, start_time, end_time, first_name, last_name, email, phone, status, ics_token, kind, session_type, combined_group)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'confirmed', $8, 'lab', $9, $10),
            ($1, $11, $12, $4, $5, $6, $7, 'confirmed', $13, 'lab', $14, $10)
     RETURNING *`,
    [
      date,
      pair.first.start,
      pair.first.end,
      firstName.trim(),
      lastName.trim(),
      email.trim(),
      phone.trim(),
      newIcsToken(),
      SESSION_TYPE_SKILL,
      group,
      pair.second.start,
      pair.second.end,
      newIcsToken(),
      SESSION_TYPE_IPITCH,
    ]
  );
  const bookings = r.rows.map(rowToBooking);
  bookings[0].label = pair.first.label || null;
  bookings[1].label = pair.second.label || null;
  return { bookings, combinedGroup: group };
}

async function getBooking(pool, id) {
  const r = await pool.query("SELECT * FROM bookings WHERE id = $1", [id]);
  return r.rows.length ? rowToBooking(r.rows[0]) : null;
}

async function getCombinedLegs(pool, group) {
  const r = await pool.query(
    "SELECT * FROM bookings WHERE combined_group = $1 ORDER BY start_time",
    [group]
  );
  return r.rows.map(rowToBooking);
}

async function myBookings(pool, email) {
  const r = await pool.query(
    `SELECT * FROM bookings WHERE lower(email) = lower($1) ORDER BY date, start_time`,
    [email]
  );
  return r.rows.map(rowToBooking);
}

function hoursAway(booking) {
  return t.sessionStart(booking.date, booking.start).diff(t.nowChicago(), "hours").hours;
}

async function cancelBooking(pool, id, email) {
  const b = await getBooking(pool, id);
  if (!b) throw err("Booking not found.", 404);
  if (b.email.toLowerCase() !== email.toLowerCase())
    throw err("That booking belongs to a different email.", 403);
  if (b.status !== "confirmed") throw err("That booking is already cancelled.", 400);
  // Calls never forfeit — they don't use weekly sessions. Cancel any time.
  if (b.kind === "call") {
    await pool.query("UPDATE bookings SET status = 'cancelled', cancelled_at = now() WHERE id = $1", [id]);
    return { booking: { ...b, status: "cancelled" }, needsForfeitConfirm: false, hoursAway: hoursAway(b) };
  }
  const legs = b.combinedGroup ? await getCombinedLegs(pool, b.combinedGroup) : [b];
  const active = legs.filter((l) => l.status === "confirmed");
  const forfeitLegs = active.filter((l) => hoursAway(l) < CANCEL_HOURS);
  if (forfeitLegs.length) {
    // Inside 12 hours: the affected leg(s) are forfeited. Caller must confirm.
    return {
      booking: b,
      legs: active,
      needsForfeitConfirm: true,
      hoursAway: Math.min(...active.map(hoursAway)),
      forfeitCount: forfeitLegs.length,
    };
  }
  if (b.combinedGroup) {
    await pool.query(
      "UPDATE bookings SET status = 'cancelled', cancelled_at = now() WHERE combined_group = $1 AND status = 'confirmed'",
      [b.combinedGroup]
    );
  } else {
    await pool.query("UPDATE bookings SET status = 'cancelled', cancelled_at = now() WHERE id = $1", [id]);
  }
  return {
    booking: { ...b, status: "cancelled" },
    legs: active.map((l) => ({ ...l, status: "cancelled" })),
    needsForfeitConfirm: false,
    hoursAway: Math.min(...active.map(hoursAway)),
    forfeitCount: 0,
  };
}

async function confirmForfeitCancel(pool, id, email) {
  const b = await getBooking(pool, id);
  if (!b) throw err("Booking not found.", 404);
  if (b.email.toLowerCase() !== email.toLowerCase())
    throw err("That booking belongs to a different email.", 403);
  if (b.status !== "confirmed") throw err("That booking is already cancelled.", 400);
  if (b.kind === "call") {
    await pool.query("UPDATE bookings SET status = 'cancelled', cancelled_at = now() WHERE id = $1", [id]);
    return { ...b, status: "cancelled", forfeited: false };
  }
  if (b.combinedGroup) {
    const legs = (await getCombinedLegs(pool, b.combinedGroup)).filter((l) => l.status === "confirmed");
    for (const leg of legs) {
      await pool.query(
        "UPDATE bookings SET status = 'cancelled', forfeited = $2, cancelled_at = now() WHERE id = $1",
        [leg.id, hoursAway(leg) < CANCEL_HOURS]
      );
    }
    const first = legs[0];
    return { ...first, status: "cancelled", forfeited: hoursAway(first) < CANCEL_HOURS, legs };
  }
  await pool.query(
    "UPDATE bookings SET status = 'cancelled', forfeited = TRUE, cancelled_at = now() WHERE id = $1",
    [id]
  );
  return { ...b, status: "cancelled", forfeited: true };
}

async function rescheduleBooking(pool, id, email, newDate, newStart) {
  const b = await getBooking(pool, id);
  if (!b) throw err("Booking not found.", 404);
  if (b.email.toLowerCase() !== email.toLowerCase())
    throw err("That booking belongs to a different email.", 403);
  if (b.status !== "confirmed") throw err("That booking is already cancelled.", 400);
  if (b.kind === "call") {
    const target = await findSlot(pool, newDate, newStart, "call");
    checkSlotOpen(target, "call");
    await checkDup(pool, email, newDate, newStart, id);
    const r = await pool.query(
      "UPDATE bookings SET date = $1, start_time = $2, end_time = $3 WHERE id = $4 RETURNING *",
      [newDate, newStart, target.end, id]
    );
    return { oldBooking: b, booking: rowToBooking(r.rows[0]) };
  }
  if (b.combinedGroup) {
    // A combined booking moves as a pair to a new skill slot + iPitch follow-up.
    const legs = (await getCombinedLegs(pool, b.combinedGroup)).filter((l) => l.status === "confirmed");
    if (legs.some((l) => hoursAway(l) < CANCEL_HOURS))
      throw err("Inside 12 hours the session is forfeited and cannot be rescheduled.", 400);
    const pair = await getCombinedPair(pool, newDate, newStart);
    if (!pair) throw err("That combined session is not available.", 400);
    await checkDup(pool, email, newDate, pair.first.start, legs[0].id);
    await checkDup(pool, email, newDate, pair.second.start, legs[1].id);
    const moved = [];
    for (const [leg, slot] of [[legs[0], pair.first], [legs[1], pair.second]]) {
      const r = await pool.query(
        "UPDATE bookings SET date = $1, start_time = $2, end_time = $3 WHERE id = $4 RETURNING *",
        [newDate, slot.start, slot.end, leg.id]
      );
      moved.push(rowToBooking(r.rows[0]));
    }
    return { oldBooking: b, booking: moved[0], legs: moved, oldLegs: legs };
  }
  const oldStartDt = t.sessionStart(b.date, b.start);
  if (oldStartDt.diff(t.nowChicago(), "hours").hours < CANCEL_HOURS)
    throw err("Inside 12 hours the session is forfeited and cannot be rescheduled.", 400);
  const target = await findSlot(pool, newDate, newStart, "lab");
  if (!target || target.closedReason) throw err("That session is not available.", 400);
  if (b.sessionType && target.sessionType && target.sessionType !== b.sessionType)
    throw err("That session is not the same type.", 400);
  await checkDup(pool, email, newDate, newStart, id);
  const r = await pool.query(
    `UPDATE bookings SET date = $1, start_time = $2, end_time = $3 WHERE id = $4 RETURNING *`,
    [newDate, newStart, target.end, id]
  );
  const booking = rowToBooking(r.rows[0]);
  booking.label = target.label || null;
  return { oldBooking: b, booking };
}

function rowToBooking(row) {
  const kind = row.kind || "lab";
  return {
    id: row.id,
    date: dateStr(row.date),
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
    kind,
    sessionType:
      row.session_type ||
      (kind === "lab" ? sessionTypeFor(row.start_time, null) : null),
    combinedGroup: row.combined_group || null,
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
async function addSessionOverride(pool, { date, start, end, capacity, added, removed, label, kind, sessionType }) {
  await pool.query(
    `INSERT INTO session_overrides (date, start_time, end_time, capacity, added, removed, label, kind, session_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (date, start_time) DO UPDATE
     SET end_time = EXCLUDED.end_time, capacity = EXCLUDED.capacity,
         added = EXCLUDED.added, removed = EXCLUDED.removed, label = EXCLUDED.label,
         kind = EXCLUDED.kind, session_type = EXCLUDED.session_type`,
    [
      date,
      start,
      end,
      capacity,
      !!added,
      !!removed,
      label || null,
      kind || "lab",
      sessionType !== undefined ? sessionType : sessionTypeFor(start, label || null),
    ]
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
  CALL_CAPACITY,
  WEEKLY_INCLUDED,
  BOOKING_DEADLINE_HOURS,
  CANCEL_HOURS,
  SESSION_TYPE_SKILL,
  SESSION_TYPE_IPITCH,
  SESSION_TYPE_COLLEGE_PRO,
  sessionTypeFor,
  createPool,
  initSchema,
  seed,
  migrateBookingEndTimes,
  getSetting,
  setSetting,
  listRoster,
  seedRoster,
  ageFor,
  getWeek,
  getDays,
  weeklyUsage,
  findSession,
  findSlot,
  getCombinedPair,
  book,
  bookAdmin,
  bookCombined,
  getBooking,
  getCombinedLegs,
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
