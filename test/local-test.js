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
  assert.deepStrictEqual(
    mon.sessions.map((s) => s.label || null),
    ["College/Pro Only", "College/Pro Only", null, null, null, null, null, null]
  );
  const sat = days10.days.find((d) => d.date === "2026-12-05");
  assert.strictEqual(sat.sessions.length, 4, "Saturday should have 4 sessions");
  assert.deepStrictEqual(sat.sessions.map((s) => s.start), ["09:00", "09:50", "10:40", "11:30"]);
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

  // 14. Push payload text for book/cancel/forfeit/reschedule.
  const pb = { firstName: "Test", lastName: "Family", date: "2026-12-05", start: "09:00", forfeited: false };
  assert.deepStrictEqual(push.buildPayload(pb, "booked"), {
    title: "New lab booking",
    body: "Test F. — Sat Dec 5, 9:00 AM",
  });
  assert.deepStrictEqual(push.buildPayload(pb, "cancelled"), {
    title: "Lab booking cancelled",
    body: "Test F. — Sat Dec 5, 9:00 AM",
  });
  assert.deepStrictEqual(push.buildPayload({ ...pb, forfeited: true }, "cancelled"), {
    title: "Lab booking cancelled",
    body: "Test F. — Sat Dec 5, 9:00 AM (forfeited)",
  });
  assert.deepStrictEqual(
    push.buildPayload(pb, "rescheduled", { ...pb, start: "09:50" }),
    { title: "Lab booking moved", body: "Test F. — now Sat Dec 5, 9:00 AM (was Sat Dec 5, 9:50 AM)" }
  );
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

  // 16. Real HTTP tests: boot the server with a FRESH pg-mem pool on an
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
  server.close();
  console.log("HTTP admin push + change-password endpoints ok");

  console.log("ALL LOCAL TESTS PASSED");
  process.exit(0);
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
