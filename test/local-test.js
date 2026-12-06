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

  // 2b. College/Pro Only 1-hour slots carry their label; regular slots do not.
  const labeled = await db.book(pool, {
    firstName: "College",
    lastName: "Player",
    email: "college-player@example.com",
    phone: "630-555-0100",
    date: futureDate,
    start: "13:00",
  });
  assert.strictEqual(labeled.label, "College/Pro Only");
  const unlabeled = await db.book(pool, {
    firstName: "Regular",
    lastName: "Player",
    email: "regular-player@example.com",
    phone: "630-555-0100",
    date: futureDate,
    start: "15:50",
  });
  assert.strictEqual(unlabeled.label, null);
  await db.cancelBooking(pool, labeled.id, "college-player@example.com");
  await db.cancelBooking(pool, unlabeled.id, "regular-player@example.com");
  console.log("label passthrough ok");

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
  const moved = await db.rescheduleBooking(pool, b2.id, "test-family@example.com", futureDate, "17:30");
  assert.strictEqual(moved.booking.start, "17:30");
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
  // Clean up the one-off override so later tests see a clean Dec 6 (the
  // override is for "today" — when today IS Dec 6 it would otherwise add a
  // fifth session to the Dec 6 one-off day and break section 11).
  await db.removeSessionOverride(pool, soonDate, soonStart);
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

  // 11. Rolling 10-day window: getDays returns `count` days starting at `start`,
  // with the same day objects as getWeek.
  const days10 = await db.getDays(pool, "2026-11-30", 10);
  assert.strictEqual(days10.start, "2026-11-30");
  assert.strictEqual(days10.days.length, 10);
  assert.deepStrictEqual(
    days10.days.map((d) => d.date),
    ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09"]
  );
  const mon = days10.days[0];
  assert.strictEqual(mon.sessions.length, 8, "Monday should have 8 sessions (2 College/Pro + 6 regular)");
  assert.deepStrictEqual(mon.sessions.map((s) => s.start), ["13:00", "14:00", "15:00", "15:50", "16:40", "17:30", "18:20", "19:10"]);
  // 50-minute sessions, no buffer — regular slots end 50 min after they start.
  assert.deepStrictEqual(mon.sessions.map((s) => s.end), ["14:00", "15:00", "15:50", "16:40", "17:30", "18:20", "19:10", "20:00"]);
  assert.deepStrictEqual(
    mon.sessions.map((s) => s.label || null),
    ["College/Pro Only", "College/Pro Only", null, null, null, null, null, null]
  );
  // Alternating types: College/Pro slots first, then skill/iPitch slot by slot.
  assert.deepStrictEqual(
    mon.sessions.map((s) => s.sessionType),
    ["college_pro", "college_pro", "skill", "ipitch", "skill", "ipitch", "skill", "ipitch"]
  );
  // Call slots: weekdays 10:00 AM–12:00 PM + Monday evening 8:00–10:00 PM.
  assert.deepStrictEqual(
    mon.calls.map((s) => s.start),
    ["10:00", "10:30", "11:00", "11:30", "20:00", "20:30", "21:00", "21:30"]
  );
  assert.ok(mon.calls.every((s) => s.kind === "call" && s.capacity === 1 && s.end));
  const tue = days10.days[1];
  assert.deepStrictEqual(
    tue.calls.map((s) => s.start),
    ["10:00", "10:30", "11:00", "11:30"],
    "Tuesday has morning call slots only (no evening calls)"
  );
  const sat = days10.days.find((d) => d.date === "2026-12-05");
  assert.strictEqual(sat.sessions.length, 4, "Saturday should have 4 sessions");
  assert.deepStrictEqual(sat.sessions.map((s) => s.start), ["09:00", "09:50", "10:40", "11:30"]);
  assert.deepStrictEqual(sat.sessions.map((s) => s.end), ["09:50", "10:40", "11:30", "12:20"], "Saturday sessions are 50 minutes");
  assert.deepStrictEqual(
    sat.sessions.map((s) => s.sessionType),
    ["skill", "ipitch", "skill", "ipitch"]
  );
  assert.deepStrictEqual(
    sat.calls.map((s) => s.start),
    ["15:00", "15:30", "16:00", "16:30"],
    "Saturday call slots are 3:00–5:00 PM"
  );
  const sun6 = days10.days.find((d) => d.date === "2026-12-06");
  assert.strictEqual(sun6.sessions.length, 4, "Dec 6 Sunday one-off should have 4 sessions");
  const sun13 = (await db.getDays(pool, "2026-12-07", 7)).days.find((d) => d.date === "2026-12-13");
  assert.strictEqual(sun13.sessions.length, 0, "Dec 13 Sunday must stay closed in the rolling window too");
  // getDays matches getWeek for the same days.
  const weekDays = (await db.getWeek(pool, "2026-11-30")).days;
  for (const wd of weekDays) {
    const match = days10.days.find((d) => d.date === wd.date);
    assert.ok(match, `getDays should include ${wd.date}`);
    assert.strictEqual(match.sessions.length, wd.sessions.length, `${wd.date} session count should match getWeek`);
  }
  console.log("getDays rolling window ok");

  // 12. Blocked day shows up in the rolling window.
  await db.blockDay(pool, "2026-12-05", "Lab opens Saturday, Dec 5");
  const blockedDays = await db.getDays(pool, "2026-12-04", 3);
  const blockedSat = blockedDays.days.find((d) => d.date === "2026-12-05");
  assert.strictEqual(blockedSat.blockedReason, "Lab opens Saturday, Dec 5");
  assert.ok(blockedSat.sessions.every((s) => s.closedReason === "blocked"));
  await db.unblockDay(pool, "2026-12-05");
  console.log("getDays blocked day ok");

  // 13. Push subscriptions: save/list/remove round-trip + upsert.
  const push = require("../lib/push");
  await db.savePushSubscription(pool, { endpoint: "https://push.example/ep1", p256dh: "key1", auth: "auth1" });
  await db.savePushSubscription(pool, { endpoint: "https://push.example/ep2", p256dh: "key2", auth: "auth2" });
  assert.strictEqual(await db.countPushSubscriptions(pool), 2);
  let subs = await db.listPushSubscriptions(pool);
  assert.deepStrictEqual(subs.map((s) => s.endpoint), ["https://push.example/ep1", "https://push.example/ep2"]);
  assert.deepStrictEqual(subs[0].keys, { p256dh: "key1", auth: "auth1" });
  // Upsert overwrites keys for the same endpoint, no duplicate row.
  await db.savePushSubscription(pool, { endpoint: "https://push.example/ep1", p256dh: "key1b", auth: "auth1b" });
  assert.strictEqual(await db.countPushSubscriptions(pool), 2);
  assert.strictEqual((await db.listPushSubscriptions(pool))[0].keys.p256dh, "key1b");
  await db.removePushSubscription(pool, "https://push.example/ep2");
  assert.strictEqual(await db.countPushSubscriptions(pool), 1);
  console.log("push subscriptions db ok");

  // 14. Push payload text for book/cancel/forfeit/reschedule — includes the
  // session type.
  const pb = { firstName: "Test", lastName: "Family", date: "2026-12-05", start: "09:00", forfeited: false, sessionType: "skill", kind: "lab" };
  assert.deepStrictEqual(push.buildPayload(pb, "booked"), {
    title: "New lab booking",
    body: "Test F. — Skill Dev — Sat Dec 5, 9:00 AM",
  });
  assert.deepStrictEqual(push.buildPayload(pb, "cancelled"), {
    title: "Lab booking cancelled",
    body: "Test F. — Skill Dev — Sat Dec 5, 9:00 AM",
  });
  assert.deepStrictEqual(push.buildPayload({ ...pb, forfeited: true }, "cancelled"), {
    title: "Lab booking cancelled",
    body: "Test F. — Skill Dev — Sat Dec 5, 9:00 AM (forfeited)",
  });
  assert.deepStrictEqual(
    push.buildPayload(pb, "rescheduled", { ...pb, start: "09:50" }),
    { title: "Lab booking moved", body: "Test F. — Skill Dev — now Sat Dec 5, 9:00 AM (was Sat Dec 5, 9:50 AM)" }
  );
  assert.deepStrictEqual(push.buildPayload({ ...pb, sessionType: "ipitch", start: "09:50" }, "booked"), {
    title: "New lab booking",
    body: "Test F. — iPitch — Sat Dec 5, 9:50 AM",
  });
  assert.deepStrictEqual(push.buildPayload({ ...pb, kind: "call", sessionType: null, start: "10:00" }, "booked"), {
    title: "New lab booking",
    body: "Test F. — Call — Sat Dec 5, 10:00 AM",
  });
  assert.deepStrictEqual(push.buildPayload({ ...pb, combinedGroup: "abc123" }, "booked"), {
    title: "New lab booking",
    body: "Test F. — Combined — Sat Dec 5, 9:00 AM",
  });
  console.log("push payload text ok");

  // 15. Push endpoint handlers + send with a mocked sender (no real push).
  await push.subscribe(pool, {
    endpoint: "https://push.example/ep3",
    keys: { p256dh: "k3", auth: "a3" },
  });
  let st = await push.status(pool);
  assert.strictEqual(st.count, 2); // ep1 (from 13) + ep3
  assert.strictEqual(st.subscribed, true);
  await assert.rejects(push.subscribe(pool, { endpoint: "https://push.example/bad" }), /encryption keys/);
  await assert.rejects(push.subscribe(pool, { keys: { p256dh: "k", auth: "a" } }), /endpoint/);
  await assert.rejects(push.unsubscribe(pool, ""), /endpoint/);
  // Mock sender: records calls; 410 for ep1 (expired -> row deleted), generic
  // error for ep3 (counted failed, no throw).
  const calls = [];
  const mockSender = async (sub, payload) => {
    calls.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    if (sub.endpoint === "https://push.example/ep1") {
      const err = new Error("Gone");
      err.statusCode = 410;
      throw err;
    }
    if (sub.endpoint === "https://push.example/ep3") throw new Error("boom");
  };
  const sendRes = await push.sendToAll(pool, push.buildPayload(pb, "booked"), { sender: mockSender });
  assert.strictEqual(sendRes.sent, 0);
  assert.strictEqual(sendRes.failed, 1);
  assert.strictEqual(sendRes.removed, 1);
  assert.strictEqual(await db.countPushSubscriptions(pool), 1, "expired 410 subscription must be deleted");
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].payload.title, "New lab booking");
  // notifyBooking never throws, even when the sender throws synchronously.
  const nb = await push.notifyBooking(pool, pb, "booked", null, {
    sender: () => {
      throw new Error("sync boom");
    },
  });
  assert.strictEqual(nb.failed, 1);
  console.log("push handlers + mock send ok");

  // 16. Alternating types + 50-minute ends on a fresh future week, and the
  // Dec 6 one-off Sunday maps the same way (Saturday starts).
  const futureWeek = await db.getWeek(pool, futureDate);
  const futureMon = futureWeek.days.find((d) => d.date === futureDate);
  assert.deepStrictEqual(
    futureMon.sessions.map((s) => [s.start, s.end, s.sessionType]),
    [
      ["13:00", "14:00", "college_pro"],
      ["14:00", "15:00", "college_pro"],
      ["15:00", "15:50", "skill"],
      ["15:50", "16:40", "ipitch"],
      ["16:40", "17:30", "skill"],
      ["17:30", "18:20", "ipitch"],
      ["18:20", "19:10", "skill"],
      ["19:10", "20:00", "ipitch"],
    ]
  );
  const dec6 = (await db.getWeek(pool, "2026-11-30")).days.find((d) => d.date === "2026-12-06");
  assert.deepStrictEqual(
    dec6.sessions.map((s) => [s.start, s.end, s.sessionType]),
    [
      ["09:00", "09:50", "skill"],
      ["09:50", "10:40", "ipitch"],
      ["10:40", "11:30", "skill"],
      ["11:30", "12:20", "ipitch"],
    ],
    "Dec 6 one-offs are 50 minutes with alternating types"
  );
  assert.deepStrictEqual(dec6.calls, [], "No call slots on Sunday");
  console.log("alternating types + 50-min ends ok");

  // 17. Combined booking: books both slots atomically, counts as 2, and a
  // 3rd booking in the same week is NOT blocked (guidance only).
  const combo = await db.bookCombined(pool, {
    firstName: "Combo",
    lastName: "Family",
    email: "combo@example.com",
    phone: "630-555-0100",
    date: futureDate,
    start: "15:00",
  });
  assert.strictEqual(combo.bookings.length, 2);
  assert.strictEqual(combo.bookings[0].start, "15:00");
  assert.strictEqual(combo.bookings[0].end, "15:50");
  assert.strictEqual(combo.bookings[0].sessionType, "skill");
  assert.strictEqual(combo.bookings[1].start, "15:50");
  assert.strictEqual(combo.bookings[1].end, "16:40");
  assert.strictEqual(combo.bookings[1].sessionType, "ipitch");
  assert.strictEqual(combo.bookings[0].combinedGroup, combo.bookings[1].combinedGroup);
  assert.ok(combo.combinedGroup);
  const comboUsage = await db.weeklyUsage(pool, "combo@example.com", futureDate);
  assert.strictEqual(comboUsage.used, 2, "combined counts as 2 weekly sessions");
  assert.strictEqual(comboUsage.remaining, 0);
  // Third booking in the same week is allowed — the 2-per-week limit is
  // guidance, not enforced.
  const third = await db.book(pool, {
    firstName: "Combo",
    lastName: "Family",
    email: "combo@example.com",
    phone: "630-555-0100",
    date: futureDate,
    start: "16:40",
    sessionType: "skill",
  });
  assert.strictEqual(third.status, "confirmed");
  assert.strictEqual((await db.weeklyUsage(pool, "combo@example.com", futureDate)).used, 3);
  console.log("combined booking + no weekly enforcement ok");

  // 17b. Combined is unavailable when either slot is full.
  // Fill the 15:50 iPitch slot (1 combo leg already there) to capacity 4.
  for (let i = 1; i <= 3; i++) {
    await db.book(pool, {
      firstName: `Filler${i}`,
      lastName: "Family",
      email: `filler${i}@example.com`,
      phone: "630-555-0100",
      date: futureDate,
      start: "15:50",
      sessionType: "ipitch",
    });
  }
  await assert.rejects(
    () =>
      db.bookCombined(pool, {
        firstName: "Late",
        lastName: "Family",
        email: "late@example.com",
        phone: "630-555-0100",
        date: futureDate,
        start: "15:00",
      }),
    /not available/
  );
  // And a combined starting at a non-skill slot is rejected.
  await assert.rejects(
    () =>
      db.bookCombined(pool, {
        firstName: "Late",
        lastName: "Family",
        email: "late@example.com",
        phone: "630-555-0100",
        date: futureDate,
        start: "15:50",
      }),
    /not available/
  );
  console.log("combined availability ok");

  // 18. Calls: book a call, capacity 1, no effect on weekly usage, and no
  // call slot exists outside call hours.
  const call = await db.book(pool, {
    firstName: "Caller",
    lastName: "Family",
    email: "caller@example.com",
    phone: "630-555-0100",
    date: futureDate,
    start: "10:00",
    kind: "call",
  });
  assert.strictEqual(call.kind, "call");
  assert.strictEqual(call.start, "10:00");
  assert.strictEqual(call.end, "10:30");
  assert.strictEqual((await db.weeklyUsage(pool, "caller@example.com", futureDate)).used, 0, "calls never count toward weekly sessions");
  await assert.rejects(
    () =>
      db.book(pool, {
        firstName: "Second",
        lastName: "Caller",
        email: "second@example.com",
        phone: "630-555-0100",
        date: futureDate,
        start: "10:00",
        kind: "call",
      }),
    /taken|full/
  );
  await assert.rejects(
    () =>
      db.book(pool, {
        firstName: "Off",
        lastName: "Hours",
        email: "offhours@example.com",
        phone: "630-555-0100",
        date: futureDate,
        start: "12:30",
        kind: "call",
      }),
    /does not exist/
  );
  // Calls cancel any time with no forfeit.
  const callCancel = await db.cancelBooking(pool, call.id, "caller@example.com");
  assert.strictEqual(callCancel.needsForfeitConfirm, false);
  console.log("call booking ok");

  // 19. Roster ages: matched by email (case-insensitive), siblings sharing
  // a family email match by first name, unmatched bookers show no age.
  await db.seedRoster(pool, [
    { firstName: "Test", lastName: "Family", email: "test-family@example.com", dob: "2010-06-15" },
    { firstName: "Zane", lastName: "Judeh", email: "melissa@jemmedspa.com", dob: "2014-07-28" },
    { firstName: "Cade", lastName: "Judeh", email: "melissa@jemmedspa.com", dob: "2012-12-04" },
  ]);
  assert.strictEqual((await db.listRoster(pool)).length, 3);
  const futureSat = t.addDays(futureDate, 5); // Saturday of that week
  await db.book(pool, {
    firstName: "Test",
    lastName: "Family",
    email: "TEST-FAMILY@example.com",
    phone: "630-555-0100",
    date: futureSat,
    start: "09:00",
    sessionType: "skill",
  });
  await db.book(pool, {
    firstName: "Zane",
    lastName: "Judeh",
    email: "melissa@jemmedspa.com",
    phone: "630-555-0100",
    date: futureSat,
    start: "09:00",
    sessionType: "skill",
  });
  await db.book(pool, {
    firstName: "Stranger",
    lastName: "NoRoster",
    email: "stranger@example.com",
    phone: "630-555-0100",
    date: futureSat,
    start: "09:00",
    sessionType: "skill",
  });
  const satDay = (await db.getWeek(pool, futureSat)).days.find((d) => d.date === futureSat);
  const nine = satDay.sessions.find((s) => s.start === "09:00");
  assert.strictEqual(nine.filled, 3);
  const byName = Object.fromEntries(nine.roster.map((r) => [r.firstName, r]));
  assert.strictEqual(byName.Test.age, 16, "Test (b. 2010-06-15) is 16 on 2026-12-19");
  assert.strictEqual(byName.Zane.age, 12, "shared family email matches by first name (Zane, b. 2014-07-28)");
  assert.strictEqual(byName.Stranger.age, null, "unmatched booker shows no age");
  console.log("roster ages ok");

  // 20. End-time migration: a booking stored with the old 45-minute end
  // moves to the 50-minute end; nothing is cancelled or moved.
  // (No `kind` in the column list: pg-mem trips on INSERTs that name the
  // ALTER-added `kind` column; it defaults to 'lab' anyway.)
  const oldEnd = await pool.query(
    `INSERT INTO bookings (date, start_time, end_time, first_name, last_name, email, phone, status, ics_token)
     VALUES ($1, '17:30', '18:15', 'Old', 'End', 'old-end@example.com', '630-555-0100', 'confirmed', 'tok-old') RETURNING *`,
    [futureDate]
  );
  const movedCount = await db.migrateBookingEndTimes(pool);
  assert.ok(movedCount >= 1);
  const migrated = await db.getBooking(pool, oldEnd.rows[0].id);
  assert.strictEqual(migrated.end, "18:20");
  assert.strictEqual(migrated.start, "17:30");
  assert.strictEqual(migrated.status, "confirmed");
  // Second run is a no-op (idempotent).
  assert.strictEqual(await db.migrateBookingEndTimes(pool), 0);
  console.log("end-time migration ok");

  // 21. Cancelling a combined booking cancels both legs; forfeit rules apply
  // per leg. The combo from section 18 is far in the future (no forfeit).
  const cancelCombo = await db.cancelBooking(pool, combo.bookings[0].id, "combo@example.com");
  assert.strictEqual(cancelCombo.needsForfeitConfirm, false);
  const legsAfter = await db.getCombinedLegs(pool, combo.combinedGroup);
  assert.ok(legsAfter.every((l) => l.status === "cancelled"));
  assert.strictEqual(
    (await db.getWeek(pool, futureDate)).days.find((d) => d.date === futureDate).sessions.find((s) => s.start === "15:00").filled,
    3,
    "combined cancel frees its leg (kid2–kid4 from section 4 remain)"
  );
  // Forfeit path for a combined pair: both legs inside 12h. Book a real
  // combined pair, then move its legs to ~2h from now (direct UPDATEs —
  // pg-mem trips on INSERTs naming the ALTER-added columns).
  const soonComboDate = t.nowChicago().toISODate();
  const soonComboStart = t.nowChicago().plus({ hours: 2 }).toFormat("HH:mm");
  const soonComboStart2 = t.nowChicago().plus({ hours: 2, minutes: 50 }).toFormat("HH:mm");
  const soonComboEnd2 = t.nowChicago().plus({ hours: 3, minutes: 40 }).toFormat("HH:mm");
  const comboSoon = await db.bookCombined(pool, {
    firstName: "Soon",
    lastName: "Combo",
    email: "soon-combo@example.com",
    phone: "630-555-0100",
    date: futureDate,
    start: "15:00",
  });
  await pool.query("UPDATE bookings SET date = $1, start_time = $2, end_time = $3 WHERE id = $4", [
    soonComboDate, soonComboStart, soonComboStart2, comboSoon.bookings[0].id,
  ]);
  await pool.query("UPDATE bookings SET date = $1, start_time = $2, end_time = $3 WHERE id = $4", [
    soonComboDate, soonComboStart2, soonComboEnd2, comboSoon.bookings[1].id,
  ]);
  const group2 = comboSoon.combinedGroup;
  const forfeitCombo = await db.cancelBooking(pool, comboSoon.bookings[0].id, "soon-combo@example.com");
  assert.strictEqual(forfeitCombo.needsForfeitConfirm, true);
  assert.strictEqual(forfeitCombo.forfeitCount, 2, "both legs inside 12h forfeit");
  const doneCombo = await db.confirmForfeitCancel(pool, comboSoon.bookings[0].id, "soon-combo@example.com");
  assert.strictEqual(doneCombo.legs.length, 2);
  const legsForfeited = await db.getCombinedLegs(pool, group2);
  assert.ok(legsForfeited.every((l) => l.status === "cancelled" && l.forfeited));
  console.log("combined cancel + forfeit ok");

  // 22. Rescheduling a combined booking moves the pair; a call reschedules
  // to another call slot, never to a lab slot.
  const combo2 = await db.bookCombined(pool, {
    firstName: "Move",
    lastName: "Combo",
    email: "move-combo@example.com",
    phone: "630-555-0100",
    date: futureDate,
    start: "18:20",
  });
  const nextMonday = t.addDays(futureDate, 7);
  const movedCombo = await db.rescheduleBooking(pool, combo2.bookings[0].id, "move-combo@example.com", nextMonday, "15:00");
  assert.strictEqual(movedCombo.booking.date, nextMonday);
  assert.strictEqual(movedCombo.booking.start, "15:00");
  assert.strictEqual(movedCombo.legs.length, 2);
  assert.strictEqual(movedCombo.legs[1].start, "15:50");
  await assert.rejects(
    () => db.rescheduleBooking(pool, movedCombo.booking.id, "move-combo@example.com", nextMonday, "19:10"),
    /not available/
  );
  const call2 = await db.book(pool, {
    firstName: "Move",
    lastName: "Call",
    email: "move-call@example.com",
    phone: "630-555-0100",
    date: futureDate,
    start: "10:30",
    kind: "call",
  });
  const movedCall = await db.rescheduleBooking(pool, call2.id, "move-call@example.com", futureDate, "11:00");
  assert.strictEqual(movedCall.booking.start, "11:00");
  assert.strictEqual(movedCall.booking.kind, "call");
  await assert.rejects(
    () => db.rescheduleBooking(pool, movedCall.booking.id, "move-call@example.com", futureDate, "15:00"),
    /not available|does not exist/
  );
  console.log("combined + call reschedule ok");

  // 23. College and Pro sessions: 60-minute slots, weekdays 1:00–3:00 PM,
  // booked only via the college_pro type; capacity 4 like everything else.
  const college = await db.book(pool, {
    firstName: "College",
    lastName: "Kid",
    email: "college-kid@example.com",
    phone: "630-555-0100",
    date: futureDate,
    start: "13:00",
    sessionType: "college_pro",
  });
  assert.strictEqual(college.sessionType, "college_pro");
  assert.strictEqual(college.start, "13:00");
  assert.strictEqual(college.end, "14:00", "college sessions stay 60 minutes");
  await assert.rejects(
    () =>
      db.book(pool, {
        firstName: "Wrong",
        lastName: "Type",
        email: "wrong-type@example.com",
        phone: "630-555-0100",
        date: futureDate,
        start: "13:00",
        sessionType: "skill",
      }),
    /not the type you picked/
  );
  for (let i = 2; i <= 4; i++) {
    await db.book(pool, {
      firstName: `College${i}`,
      lastName: "Kid",
      email: `college${i}@example.com`,
      phone: "630-555-0100",
      date: futureDate,
      start: "13:00",
      sessionType: "college_pro",
    });
  }
  await assert.rejects(
    () =>
      db.book(pool, {
        firstName: "College5",
        lastName: "Kid",
        email: "college5@example.com",
        phone: "630-555-0100",
        date: futureDate,
        start: "13:00",
        sessionType: "college_pro",
      }),
    /full/
  );
  console.log("college/pro sessions ok");

  // 24. Real HTTP tests: boot the server with a FRESH pg-mem pool on an
  // ephemeral port and exercise the admin push + change-password endpoints.
  // (Fresh pool because pg-mem cannot re-run CREATE TABLE IF NOT EXISTS on
  // tables that already exist; boot() initializes the schema itself.)
  process.env.PORT = "0";
  const bcrypt = require("bcryptjs");
  const { boot } = require("../server");
  const mem2 = newDb();
  const { Pool: Pool2 } = mem2.adapters.createPg();
  const pool2 = new Pool2();
  const server = await boot(pool2);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const jfetch = async (path, opts = {}) => {
    const res = await fetch(base + path, {
      ...opts,
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    });
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      // Non-JSON response.
    }
    return { status: res.status, data };
  };
  // Public key endpoint is public; no VAPID keys in the test env.
  assert.deepStrictEqual((await jfetch("/api/push-public-key")).data, { publicKey: null });
  // Change-password rejects unauthenticated calls.
  assert.strictEqual(
    (await jfetch("/api/admin/change-password", { method: "POST", body: JSON.stringify({ newPassword: "new-password-456" }) })).status,
    401
  );
  // Push subscribe rejects unauthenticated calls.
  assert.strictEqual(
    (await jfetch("/api/admin/push-subscribe", { method: "POST", body: JSON.stringify({ subscription: { endpoint: "https://push.example/x", keys: { p256dh: "k", auth: "a" } } }) })).status,
    401
  );
  // Set up an admin password and sign in.
  await db.setSetting(pool2, "admin_password_hash", await bcrypt.hash("old-password-123", 10));
  const login = await jfetch("/api/admin/login", { method: "POST", body: JSON.stringify({ password: "old-password-123" }) });
  assert.strictEqual(login.status, 200);
  assert.ok(login.data.token);
  const auth = { Authorization: "Bearer " + login.data.token };
  // Change-password rejects short passwords.
  assert.strictEqual(
    (await jfetch("/api/admin/change-password", { method: "POST", headers: auth, body: JSON.stringify({ newPassword: "short" }) })).status,
    400
  );
  // Change-password works with a valid password.
  const changed = await jfetch("/api/admin/change-password", { method: "POST", headers: auth, body: JSON.stringify({ newPassword: "new-password-456" }) });
  assert.strictEqual(changed.status, 200);
  assert.deepStrictEqual(changed.data, { ok: true });
  // Old password no longer works; new password does.
  assert.strictEqual(
    (await jfetch("/api/admin/login", { method: "POST", body: JSON.stringify({ password: "old-password-123" }) })).status,
    401
  );
  const login2 = await jfetch("/api/admin/login", { method: "POST", body: JSON.stringify({ password: "new-password-456" }) });
  assert.strictEqual(login2.status, 200);
  const auth2 = { Authorization: "Bearer " + login2.data.token };
  // Push subscribe/status/unsubscribe over HTTP.
  assert.strictEqual(
    (await jfetch("/api/admin/push-subscribe", { method: "POST", headers: auth2, body: JSON.stringify({ subscription: { endpoint: "https://push.example/x" } }) })).status,
    400
  );
  const subbed = await jfetch("/api/admin/push-subscribe", {
    method: "POST",
    headers: auth2,
    body: JSON.stringify({ subscription: { endpoint: "https://push.example/http1", keys: { p256dh: "k", auth: "a" } } }),
  });
  assert.strictEqual(subbed.status, 200);
  const pushStatus = await jfetch("/api/admin/push-status", { headers: auth2 });
  assert.strictEqual(pushStatus.status, 200);
  assert.strictEqual(pushStatus.data.count, 1); // fresh pool: only http1
  assert.strictEqual(pushStatus.data.subscribed, true);
  assert.strictEqual(pushStatus.data.configured, false);
  // Push test over HTTP returns 200 even with no VAPID keys (sends fail, counted).
  const pushTest = await jfetch("/api/admin/push-test", { method: "POST", headers: auth2 });
  assert.strictEqual(pushTest.status, 200);
  assert.strictEqual(pushTest.data.count, 1);
  const unsubbed = await jfetch("/api/admin/push-unsubscribe", {
    method: "POST",
    headers: auth2,
    body: JSON.stringify({ endpoint: "https://push.example/http1" }),
  });
  assert.strictEqual(unsubbed.status, 200);
  assert.strictEqual((await jfetch("/api/admin/push-status", { headers: auth2 })).data.count, 0);
  // New booking flows over HTTP (fresh pool2).
  const httpMonday = t.mondayOf(t.addDays(t.todayStr(), 14));
  const daysRes = await jfetch(`/api/days?start=${httpMonday}&days=2`);
  assert.strictEqual(daysRes.status, 200);
  const httpMon = daysRes.data.days[0];
  assert.deepStrictEqual(
    httpMon.sessions.map((s) => s.sessionType),
    ["college_pro", "college_pro", "skill", "ipitch", "skill", "ipitch", "skill", "ipitch"]
  );
  assert.ok(httpMon.calls.length > 0, "days endpoint includes call slots");
  assert.strictEqual(httpMon.sessions[2].end, "15:50", "50-minute lab sessions over HTTP");
  // Combined booking over HTTP.
  const comboHttp = await jfetch("/api/book", {
    method: "POST",
    body: JSON.stringify({
      firstName: "Http", lastName: "Combo", email: "http-combo@example.com", phone: "630-555-0100",
      date: httpMonday, start: "15:00", kind: "lab", sessionType: "skill", combined: true,
    }),
  });
  assert.strictEqual(comboHttp.status, 200);
  assert.strictEqual(comboHttp.data.bookings.length, 2);
  assert.strictEqual(comboHttp.data.usage.used, 2);
  assert.ok(comboHttp.data.icsUrl.includes("/api/ics/"));
  // Call booking over HTTP — does not touch weekly usage.
  const callHttp = await jfetch("/api/book", {
    method: "POST",
    body: JSON.stringify({
      firstName: "Http", lastName: "Call", email: "http-call@example.com", phone: "630-555-0100",
      date: httpMonday, start: "10:00", kind: "call",
    }),
  });
  assert.strictEqual(callHttp.status, 200);
  assert.strictEqual(callHttp.data.booking.kind, "call");
  assert.strictEqual(callHttp.data.usage.used, 0);
  // A third lab booking in the same week is NOT blocked over HTTP either.
  const thirdHttp = await jfetch("/api/book", {
    method: "POST",
    body: JSON.stringify({
      firstName: "Http", lastName: "Combo", email: "http-combo@example.com", phone: "630-555-0100",
      date: httpMonday, start: "16:40", kind: "lab", sessionType: "skill",
    }),
  });
  assert.strictEqual(thirdHttp.status, 200);
  assert.strictEqual(thirdHttp.data.usage.used, 3);
  // Wrong type into a slot is rejected over HTTP.
  const wrongType = await jfetch("/api/book", {
    method: "POST",
    body: JSON.stringify({
      firstName: "Http", lastName: "Wrong", email: "http-wrong@example.com", phone: "630-555-0100",
      date: httpMonday, start: "15:50", kind: "lab", sessionType: "skill",
    }),
  });
  assert.strictEqual(wrongType.status, 400);
  // My-bookings shows the combined pair sharing one group id.
  const mine = await jfetch("/api/my-bookings?email=http-combo@example.com");
  assert.strictEqual(mine.status, 200);
  const comboRows = mine.data.bookings.filter((b) => b.combinedGroup);
  assert.strictEqual(comboRows.length, 2);
  assert.strictEqual(comboRows[0].combinedGroup, comboRows[1].combinedGroup);
  // Cancel the combined pair over HTTP — both legs go.
  const cancelHttp = await jfetch("/api/cancel", {
    method: "POST",
    body: JSON.stringify({ bookingId: comboRows[0].id, email: "http-combo@example.com" }),
  });
  assert.strictEqual(cancelHttp.status, 200);
  assert.strictEqual(cancelHttp.data.legs.length, 2);
  const mineAfter = await jfetch("/api/my-bookings?email=http-combo@example.com");
  assert.ok(mineAfter.data.bookings.filter((b) => b.combinedGroup).every((b) => b.status === "cancelled"));
  // Admin roster import over HTTP.
  const rosterHttp = await jfetch("/api/admin/roster/import", {
    method: "POST",
    headers: auth2,
    body: JSON.stringify({ rows: [{ firstName: "Http", lastName: "Roster", email: "http-roster@example.com", dob: "2011-03-04" }] }),
  });
  assert.strictEqual(rosterHttp.status, 200);
  assert.strictEqual(rosterHttp.data.imported, 1);
  const rosterList = await jfetch("/api/admin/roster", { headers: auth2 });
  assert.strictEqual(rosterList.status, 200);
  assert.strictEqual(rosterList.data.roster.length, 1);
  assert.strictEqual((await jfetch("/api/admin/roster")).status, 401, "roster is admin-only");
  server.close();
  console.log("HTTP admin push + change-password endpoints ok");

  console.log("ALL LOCAL TESTS PASSED");
  process.exit(0);
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
