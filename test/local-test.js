// Local end-to-end test: runs the real db.js logic against pg-mem
// (in-memory Postgres). No network, no server needed.
// Run: npm test
const assert = require("assert");
const { newDb } = require("pg-mem");
const db = require("../lib/db");
const t = require("../lib/time");

async function main() {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();

  await db.initSchema(pool);
  await db.seed(pool);
  console.log("schema + seed ok");

  // 1. Week view: Dec 6 (Sunday) has the four one-off sessions.
  const week = await db.getWeek(pool, "2026-11-30");
  const sun = week.days.find((d) => d.date === "2026-12-06");
  assert.strictEqual(sun.sessions.length, 4, "Dec 6 should have 4 sessions");
  assert.deepStrictEqual(sun.sessions.map((s) => s.start), ["09:00", "09:50", "10:40", "11:30"]);
  assert.ok(sun.sessions.every((s) => s.capacity === 4 && s.spotsLeft === 4));
  const nextSun = (await db.getWeek(pool, "2026-12-07")).days.find((d) => d.date === "2026-12-13");
  assert.strictEqual(nextSun.sessions.length, 0, "Dec 13 Sunday must stay closed");
  console.log("Dec 6 one-off ok; Dec 13 closed ok");

  // 2. Book a session in the future (use a date far ahead so deadlines pass).
  const futureMonday = t.mondayOf(t.addDays(t.todayStr(), 14));
  const futureDate = t.addDays(futureMonday, 0); // a Monday
  const booking = await db.book(pool, {
    firstName: "Test",
    lastName: "Family",
    email: "test-family@example.com",
    phone: "630-555-0100",
    date: futureDate,
    start: "15:00",
  });
  assert.strictEqual(booking.status, "confirmed");
  assert.ok(booking.icsToken);
  console.log("book ok:", booking.date, booking.start);

  // 3. Duplicate booking rejected.
  await assert.rejects(
    () =>
      db.book(pool, {
        firstName: "Test",
        lastName: "Family",
        email: "test-family@example.com",
        phone: "630-555-0100",
        date: futureDate,
        start: "15:00",
      }),
    /already booked/
  );
  console.log("duplicate rejected ok");

  // 4. Capacity: fill the session (3 more) then the 5th is rejected.
  for (let i = 2; i <= 4; i++) {
    await db.book(pool, {
      firstName: `Kid${i}`,
      lastName: "Family",
      email: `kid${i}@example.com`,
      phone: "630-555-0100",
      date: futureDate,
      start: "15:00",
    });
  }
  await assert.rejects(
    () =>
      db.book(pool, {
        firstName: "Kid5",
        lastName: "Family",
        email: "kid5@example.com",
        phone: "630-555-0100",
        date: futureDate,
        start: "15:00",
      }),
    /full/
  );
  console.log("capacity ok");

  // 5. Weekly usage counts the booking; remaining drops 2 -> 1.
  const usage = await db.weeklyUsage(pool, "test-family@example.com", futureDate);
  assert.strictEqual(usage.used, 1);
  assert.strictEqual(usage.remaining, 1);
  console.log("weekly usage ok:", JSON.stringify(usage));

  // 6. Cancel (more than 12h out) works and frees the spot.
  const cancel = await db.cancelBooking(pool, booking.id, "test-family@example.com");
  assert.strictEqual(cancel.needsForfeitConfirm, false);
  const weekAfter = await db.getWeek(pool, futureDate);
  const slot = weekAfter.days
    .find((d) => d.date === futureDate)
    .sessions.find((s) => s.start === "15:00");
  assert.strictEqual(slot.filled, 3);
  console.log("cancel ok");

  // 7. Reschedule works.
  const b2 = await db.book(pool, {
    firstName: "Test",
    lastName: "Family",
    email: "test-family@example.com",
    phone: "630-555-0100",
    date: futureDate,
    start: "15:50",
  });
  const moved = await db.rescheduleBooking(pool, b2.id, "test-family@example.com", futureDate, "16:40");
  assert.strictEqual(moved.booking.start, "16:40");
  console.log("reschedule ok");

  // 8. Forfeit path: a booking inside 12h needs confirmation.
  // Build a session starting ~2h from now in Chicago and book it directly.
  const now = t.nowChicago();
  const soonDate = now.toISODate();
  const soonStartDt = now.plus({ hours: 2 });
  const soonStart = soonStartDt.toFormat("HH:mm");
  // Insert a one-off session at that time (bypassing the deadline check on insert).
  await db.addSessionOverride(pool, {
    date: soonDate,
    start: soonStart,
    end: soonStartDt.plus({ minutes: 45 }).toFormat("HH:mm"),
    capacity: 4,
    added: true,
    removed: false,
  });
  // Book it directly via INSERT (book() would refuse: inside the 6h deadline).
  const raw = await pool.query(
    `INSERT INTO bookings (date, start_time, end_time, first_name, last_name, email, phone, status, ics_token)
     VALUES ($1, $2, $3, 'Soon', 'Family', 'soon@example.com', '630-555-0100', 'confirmed', 'tok123') RETURNING *`,
    [soonDate, soonStart, soonStartDt.plus({ minutes: 45 }).toFormat("HH:mm")]
  );
  const forfeit = await db.cancelBooking(pool, raw.rows[0].id, "soon@example.com");
  assert.strictEqual(forfeit.needsForfeitConfirm, true);
  const done = await db.confirmForfeitCancel(pool, raw.rows[0].id, "soon@example.com");
  assert.strictEqual(done.forfeited, true);
  console.log("forfeit path ok");

  // 9. Deliveries queue + mark.
  const d = await db.queueDelivery(pool, {
    bookingId: b2.id,
    kind: "confirmation",
    toEmail: "test-family@example.com",
    subject: "Test",
    bodyText: "hi",
    bodyHtml: "<p>hi</p>",
  });
  const pending = await db.pendingDeliveries(pool);
  assert.ok(pending.some((x) => x.id === d.id));
  await db.markDelivery(pool, d.id, "sent");
  assert.strictEqual((await db.pendingDeliveries(pool)).filter((x) => x.id === d.id).length, 0);
  console.log("outbox ok");

  // 10. Overrides + blocked days.
  await db.blockDay(pool, futureDate, "Holiday");
  const blockedWeek = await db.getWeek(pool, futureDate);
  assert.strictEqual(blockedWeek.days.find((d) => d.date === futureDate).blockedReason, "Holiday");
  await db.unblockDay(pool, futureDate);
  console.log("block/unblock ok");

  console.log("ALL LOCAL TESTS PASSED");
  process.exit(0);
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
