// Email content + delivery for the lab booking site.
// Emails are queued in the deliveries outbox. If SMTP_* env vars are set,
// nodemailer sends them directly; otherwise they stay queued for the
// outbox relay (or manual send from the admin panel) and are visible in
// admin delivery status. Nothing is silently dropped.
const nodemailer = require("nodemailer");
const t = require("./time");

const SITE_NAME = "BSF Hitting Lab";
const VENUE = "Bo Jackson's Elite Sports, Lockport, IL";

const PREP_MESSAGE =
  "All hitters must be fully warmed up, prepped and ready to hit at the start of their scheduled session. " +
  "Please arrive early enough to complete your individual preparation. " +
  "Your scheduled session is training time, not warm-up time.";

const CANCEL_POLICY =
  "Cancellations made at least 12 hours before a scheduled session restore your weekly session. " +
  "Cancellations inside 12 hours forfeit that session for the week and it cannot be rescheduled.";

// Short label for a booking's type, used in subjects, emails and push copy.
function typeLabel(booking) {
  if (booking.kind === "call") return "Call with Bobby";
  if (booking.combinedGroup) return "Combined Hitting Session";
  switch (booking.sessionType) {
    case "skill":
      return "Skill Development Session";
    case "ipitch":
      return "iPitch Performance Session";
    case "college_pro":
      return "College/Pro Only Session";
    default:
      return "Lab session";
  }
}

function googleCalLink(booking) {
  const start = t.toUtcIcs(t.sessionStart(booking.date, booking.start));
  const end = t.toUtcIcs(t.sessionEnd(booking.date, booking.end));
  const text = encodeURIComponent(`${SITE_NAME} — ${typeLabel(booking)} — ${booking.firstName} ${booking.lastName}`);
  const details = encodeURIComponent(
    `${typeLabel(booking)} at ${VENUE}. Booked for ${booking.firstName} ${booking.lastName} (${booking.email}, ${booking.phone}).`
  );
  const location = encodeURIComponent(`${VENUE} (17130 Prime Blvd, Lockport, IL)`);
  return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${text}&dates=${start}/${end}&details=${details}&location=${location}`;
}

function icsContent(booking, baseUrl) {
  const start = t.toUtcIcs(t.sessionStart(booking.date, booking.start));
  const end = t.toUtcIcs(t.sessionEnd(booking.date, booking.end));
  const stamp = t.toUtcIcs(t.nowChicago());
  const uid = `lab-booking-${booking.id}@bsf-hitting-lab-calendar.onrender.com`;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//BSF Hitting Performance//Lab Booking//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${stamp}`,
    `DTSTART:${start}`,
    `DTEND:${end}`,
    `SUMMARY:${SITE_NAME} — ${typeLabel(booking)} — ${booking.firstName} ${booking.lastName}`,
    `DESCRIPTION:${typeLabel(booking)} at ${VENUE}. Booked for ${booking.firstName} ${booking.lastName} (${booking.email}\\, ${booking.phone}).`,
    `LOCATION:${VENUE} (17130 Prime Blvd\\, Lockport\\, IL)`,
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.join("\r\n");
}

function sessionLine(booking) {
  return `${t.formatDay(booking.date)}, ${t.formatTime(booking.start)} – ${t.formatTime(booking.end)} CT`;
}

// A combined booking is two rows (skill + iPitch). Build one view spanning
// both so the family gets a single confirmation covering the whole visit.
function combinedView(firstLeg, secondLeg) {
  return {
    ...firstLeg,
    end: secondLeg.end,
    combinedGroup: firstLeg.combinedGroup,
    sessionType: "combined",
    secondLeg,
  };
}

function confirmationEmail(booking, baseUrl) {
  const icsUrl = `${baseUrl}/api/ics/${booking.id}?token=${booking.icsToken}`;
  const label = typeLabel(booking);
  const subject = `${label} booked: ${sessionLine(booking)}`;
  const labelLine = booking.label ? `This session is ${booking.label}.` : null;
  const slotLines =
    booking.secondLeg != null
      ? [
          `Skill Development: ${t.formatDay(booking.date)}, ${t.formatTime(booking.start)} – ${t.formatTime(booking.secondLeg.start)} CT`,
          `iPitch Performance: ${t.formatDay(booking.date)}, ${t.formatTime(booking.secondLeg.start)} – ${t.formatTime(booking.secondLeg.end)} CT`,
          `Total reserved time: 100 minutes (two 50-minute sessions, back-to-back). Uses both weekly sessions.`,
        ]
      : [];
  const isCall = booking.kind === "call";
  const text = [
    `${booking.firstName} ${booking.lastName} is booked for a ${label.toLowerCase()} on ${sessionLine(booking)} at ${VENUE}.`,
    ...(labelLine ? [labelLine] : []),
    ...slotLines,
    ``,
    ...(isCall
      ? []
      : [PREP_MESSAGE, ``]),
    `Add it to your phone's calendar:`,
    icsUrl,
    `Google Calendar: ${googleCalLink(booking)}`,
    ``,
    `Manage or cancel this booking from the booking page using the email ${booking.email}.`,
    ...(isCall ? [] : [CANCEL_POLICY]),
    ``,
    `BSF Hitting Performance — batkinson@bsfperformance.com`,
  ].join("\n");
  const html = [
    `<p>${booking.firstName} ${booking.lastName} is booked for a <strong>${label}</strong> on <strong>${sessionLine(booking)}</strong> at ${VENUE}.</p>`,
    ...(labelLine ? [`<p><strong>${labelLine}</strong></p>`] : []),
    ...(slotLines.length ? [`<p>${slotLines.join("<br>")}</p>`] : []),
    ...(isCall ? [] : [`<p>${PREP_MESSAGE}</p>`]),
    `<p><a href="${icsUrl}">Add to your phone's calendar (.ics)</a><br><a href="${googleCalLink(booking)}">Add to Google Calendar</a></p>`,
    `<p>Manage or cancel this booking from the booking page using the email ${booking.email}.${isCall ? "" : " " + CANCEL_POLICY}</p>`,
    `<p>BSF Hitting Performance</p>`,
  ].join("\n");
  return { subject, text, html };
}

function ownerEmail(booking, verb) {
  const label = typeLabel(booking);
  const subject = `[Copy] ${verb}: ${sessionLine(booking)}`;
  const labelSuffix = booking.label ? ` (${booking.label})` : "";
  const slotSuffix =
    booking.secondLeg != null
      ? ` — combined: skill ${t.formatTime(booking.start)}–${t.formatTime(booking.secondLeg.start)}, iPitch ${t.formatTime(booking.secondLeg.start)}–${t.formatTime(booking.secondLeg.end)}`
      : "";
  const text = [
    `${booking.firstName} ${booking.lastName} (${booking.email}, ${booking.phone}) — ${verb.toLowerCase()} the ${label.toLowerCase()} on ${sessionLine(booking)}${labelSuffix}${slotSuffix} at ${VENUE}.`,
    ``,
    `Add it to your phone's calendar:`,
    googleCalLink(booking),
  ].join("\n");
  const html = `<p>${booking.firstName} ${booking.lastName} (${booking.email}, ${booking.phone}) — ${verb.toLowerCase()} the ${label.toLowerCase()} on <strong>${sessionLine(booking)}</strong>${labelSuffix}${slotSuffix} at ${VENUE}.</p>`;
  return { subject, text, html };
}

let transporter = null;
function getTransporter() {
  if (transporter) return transporter;
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) return null;
  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT || 587),
    secure: Number(SMTP_PORT) === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
  transporter._from = SMTP_FROM || SMTP_USER;
  return transporter;
}

async function trySendDirect(delivery) {
  const tx = getTransporter();
  if (!tx) return false;
  await tx.sendMail({
    from: tx._from,
    to: delivery.to_email,
    subject: delivery.subject,
    text: delivery.body_text,
    html: delivery.body_html,
  });
  return true;
}

module.exports = {
  SITE_NAME,
  VENUE,
  PREP_MESSAGE,
  CANCEL_POLICY,
  typeLabel,
  combinedView,
  googleCalLink,
  icsContent,
  sessionLine,
  confirmationEmail,
  ownerEmail,
  getTransporter,
  trySendDirect,
};
