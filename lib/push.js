// Web Push notifications for the BSF Hitting lab booking site.
//
// Bobby (the admin) subscribes from /admin.html. When a booking is created,
// cancelled, or rescheduled, a push goes to every stored subscription.
// Push is best-effort: it can never fail a booking/cancel/reschedule request,
// and it never touches the email/outbox flow.
//
// VAPID keys come from the environment (never committed):
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (e.g. mailto:batkinson@bsfperformance.com)
// The public key is served to the frontend via GET /api/push-public-key.
const webpush = require("web-push");
const { DateTime } = require("luxon");
const t = require("./time");
const db = require("./db");

let vapidReady = false;

function vapidDetails() {
  const publicKey = process.env.VAPID_PUBLIC_KEY || "";
  const privateKey = process.env.VAPID_PRIVATE_KEY || "";
  const subject = process.env.VAPID_SUBJECT || "";
  if (!publicKey || !privateKey || !subject) return null;
  return { publicKey, privateKey, subject };
}

function configured() {
  return vapidDetails() !== null;
}

function getPublicKey() {
  const d = vapidDetails();
  return d ? d.publicKey : null;
}

function ensureVapid() {
  if (vapidReady) return true;
  const d = vapidDetails();
  if (!d) return false;
  webpush.setVapidDetails(d.subject, d.publicKey, d.privateKey);
  vapidReady = true;
  return true;
}

// ---- Payload ----------------------------------------------------------------
// Pure function (no I/O) so tests can check the exact text.
function whenStr(booking) {
  const day = DateTime.fromISO(booking.date, { zone: t.ZONE }).toFormat("EEE MMM d");
  return `${day}, ${t.formatTime(booking.start)}`;
}

// Short type label for push copy.
function pushTypeLabel(booking) {
  if (booking.kind === "call") return "Call";
  if (booking.combinedGroup) return "Combined";
  switch (booking.sessionType) {
    case "skill":
      return "Skill Dev";
    case "ipitch":
      return "iPitch";
    case "college_pro":
      return "College/Pro";
    default:
      return "Lab";
  }
}

function buildPayload(booking, kind, oldBooking) {
  const name = `${booking.firstName} ${(booking.lastName || "?").charAt(0)}.`;
  const when = whenStr(booking);
  const type = pushTypeLabel(booking);
  if (kind === "cancelled") {
    return {
      title: "Lab booking cancelled",
      body: `${name} — ${type} — ${when}${booking.forfeited ? " (forfeited)" : ""}`,
    };
  }
  if (kind === "rescheduled") {
    const from = oldBooking ? ` (was ${whenStr(oldBooking)})` : "";
    return {
      title: "Lab booking moved",
      body: `${name} — ${type} — now ${when}${from}`,
    };
  }
  // "booked" (default)
  return {
    title: "New lab booking",
    body: `${name} — ${type} — ${when}`,
  };
}

// ---- Sending ---------------------------------------------------------------
async function sendPayload(subscription, payload, sender) {
  const send = sender || webpush.sendNotification;
  await send(subscription, JSON.stringify(payload));
}

// Send one payload to every stored subscription. A 404/410 means the
// subscription expired — delete that row. Any other failure is logged and
// counted, never thrown. Returns {sent, failed, removed}.
// opts.sender injects a fake sender (tests); when provided, the VAPID
// configured() gate is bypassed.
async function sendToAll(pool, payload, opts = {}) {
  const subs = await db.listPushSubscriptions(pool);
  let sent = 0;
  let failed = 0;
  let removed = 0;
  if (!subs.length) return { sent, failed, removed };
  if (!opts.sender && !ensureVapid()) {
    console.error("web-push not configured (VAPID keys missing) — skipping push");
    return { sent, failed: subs.length, removed };
  }
  for (const sub of subs) {
    try {
      await sendPayload(sub, payload, opts.sender);
      sent += 1;
    } catch (err) {
      const code = err && err.statusCode;
      if (code === 404 || code === 410) {
        try {
          await db.removePushSubscription(pool, sub.endpoint);
          removed += 1;
        } catch (_) {
          // Row already gone — nothing to do.
        }
      } else {
        failed += 1;
        console.error("web-push send failed:", err && err.message ? err.message : err);
      }
    }
  }
  return { sent, failed, removed };
}

// Fire-and-forget entry point for booking events. Never throws.
async function notifyBooking(pool, booking, kind, oldBooking, opts = {}) {
  try {
    if (!opts.sender && !configured()) return { sent: 0, failed: 0, removed: 0, skipped: true };
    const payload = buildPayload(booking, kind, oldBooking);
    return await sendToAll(pool, payload, opts);
  } catch (err) {
    console.error("web-push notify failed:", err && err.message ? err.message : err);
    return { sent: 0, failed: 0, removed: 0, error: String(err && err.message ? err.message : err) };
  }
}

// ---- Admin endpoint handlers (thin logic over db; server.js wires them) ----
function validateSubscription(subscription) {
  if (!subscription || typeof subscription !== "object") throw new Error("A push subscription is required.");
  if (typeof subscription.endpoint !== "string" || !subscription.endpoint)
    throw new Error("The subscription is missing its endpoint.");
  const keys = subscription.keys || {};
  if (typeof keys.p256dh !== "string" || !keys.p256dh || typeof keys.auth !== "string" || !keys.auth)
    throw new Error("The subscription is missing its encryption keys.");
  return {
    endpoint: subscription.endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
  };
}

async function subscribe(pool, subscription) {
  const clean = validateSubscription(subscription);
  await db.savePushSubscription(pool, clean);
  return { ok: true };
}

async function unsubscribe(pool, endpoint) {
  if (typeof endpoint !== "string" || !endpoint) throw new Error("An endpoint is required.");
  await db.removePushSubscription(pool, endpoint);
  return { ok: true };
}

async function status(pool) {
  const count = await db.countPushSubscriptions(pool);
  return { subscribed: count > 0, count, configured: configured() };
}

async function sendTest(pool, opts = {}) {
  const payload = {
    title: "BSF Hitting Lab — test notification",
    body: "Push notifications are working. New bookings will show up here.",
  };
  const result = await sendToAll(pool, payload, opts);
  return { ...result, count: await db.countPushSubscriptions(pool) };
}

module.exports = {
  configured,
  getPublicKey,
  buildPayload,
  sendToAll,
  notifyBooking,
  subscribe,
  unsubscribe,
  status,
  sendTest,
};
