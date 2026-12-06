// Time helpers — everything the lab does is in America/Chicago wall time.
const { DateTime } = require("luxon");

const ZONE = "America/Chicago";

function nowChicago() {
  return DateTime.now().setZone(ZONE);
}

function todayStr() {
  return nowChicago().toISODate(); // YYYY-MM-DD
}

// Monday of the week containing the given ISO date (ISO weeks start Monday).
function mondayOf(isoDate) {
  return DateTime.fromISO(isoDate, { zone: ZONE }).startOf("week").toISODate();
}

function addDays(isoDate, n) {
  return DateTime.fromISO(isoDate, { zone: ZONE }).plus({ days: n }).toISODate();
}

function weekdayOf(isoDate) {
  // Luxon: 1 = Monday ... 7 = Sunday
  return DateTime.fromISO(isoDate, { zone: ZONE }).weekday;
}

// Session start as a Luxon DateTime in Chicago.
function sessionStart(dateStr, startHHMM) {
  return DateTime.fromISO(`${dateStr}T${startHHMM}:00`, { zone: ZONE });
}

function sessionEnd(dateStr, endHHMM) {
  return DateTime.fromISO(`${dateStr}T${endHHMM}:00`, { zone: ZONE });
}

function toUtcIcs(dt) {
  return dt.toUTC().toFormat("yyyyLLdd'T'HHmmss'Z'");
}

function formatDay(dateStr) {
  return DateTime.fromISO(dateStr, { zone: ZONE }).toFormat("EEEE, MMM d");
}

// Whole years of age on a given date (for roster ages on session cards).
function ageOn(dobISO, onISO) {
  const dob = DateTime.fromISO(dobISO, { zone: ZONE });
  const on = DateTime.fromISO(onISO, { zone: ZONE });
  if (!dob.isValid || !on.isValid) return null;
  let age = on.year - dob.year;
  if (on < dob.plus({ years: age })) age -= 1;
  return age;
}

function formatTime(hhmm) {
  return DateTime.fromISO(`2000-01-01T${hhmm}:00`, { zone: ZONE }).toFormat("h:mm a");
}

module.exports = {
  ZONE,
  nowChicago,
  todayStr,
  mondayOf,
  addDays,
  weekdayOf,
  sessionStart,
  sessionEnd,
  toUtcIcs,
  formatDay,
  formatTime,
  ageOn,
};
