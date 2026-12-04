// Email content + delivery for the lab booking site.
// Emails are queued in the deliveries outbox. If SMTP_* env vars are set,
// nodemailer sends them directly; otherwise they stay queued for the
// outbox relay (or manual send from the admin panel) and are visible in
// admin delivery status. Nothing is silently dropped.
const nodemailer = require("nodemailer");
const t = require("./time");

const SITE_NAME = "BSF Hitting Lab";
const VENUE = "Bo Jackson's Elite Sports, Lockport, IL";

function googleCalLink(booking) {
  const start = t.toUtcIcs(t.sessionStart(booking.date, booking.start));
  const end = t.toUtcIcs(t.sessionEnd(booking.date, booking.end));
  const text = encodeURIComponent(`${SITE_NAME} session — ${booking.firstName} ${booking.lastName}`);
  const details = encodeURIComponent(
    `Coached hitting lab session at ${VENUE}. Booked for ${booking.firstName} ${booking.lastName} (${booking.email}, ${booking.phone}).`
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
    `SUMMARY:${SITE_NAME} session — ${booking.firstName} ${booking.lastName}`,
    `DESCRIPTION:Coached hitting lab session at ${VENUE}. Booked for ${booking.firstName} ${booking.lastName} (${booking.email}\\, ${booking.phone}).`,
    `LOCATION:${VENUE} (17130 Prime Blvd\\, Lockport\\, IL)`,
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.join("\r\n");
}

function sessionLine(booking) {
  return `${t.formatDay(booking.date)}, ${t.formatTime(booking.start)} – ${t.formatTime(booking.end)} CT`;
}

function confirmationEmail(booking, baseUrl) {
  const icsUrl = `${baseUrl}/api/ics/${booking.id}?token=${booking.icsToken}`;
  const subject = `Lab session booked: ${sessionLine(booking)}`;
  const labelLine = booking.label ? `This session is ${booking.label}.` : null;
  const text = [
    `${booking.firstName} ${booking.lastName} is booked into the coached hitting lab session on ${sessionLine(booking)} at ${VENUE}.`,
    ...(labelLine ? [labelLine] : []),
    ``,
    `Add it to your phone's calendar:`,
    icsUrl,
    `Google Calendar: ${googleCalLink(booking)}`,
    ``,
    `Manage or cancel this booking from the booking page using the email ${booking.email}.`,
    `Cancellations inside 12 hours of the session forfeit the session.`,
    ``,
    `BSF Hitting Performance — batkinson@bsfperformance.com`,
  ].join("\n");
  const html = [
    `<p>${booking.firstName} ${booking.lastName} is booked into the coached hitting lab session on <strong>${sessionLine(booking)}</strong> at ${VENUE}.</p>`,
    ...(labelLine ? [`<p><strong>${labelLine}</strong></p>`] : []),
    `<p><a href="${icsUrl}">Add to your phone's calendar (.ics)</a><br><a href="${googleCalLink(booking)}">Add to Google Calendar</a></p>`,
    `<p>Manage or cancel this booking from the booking page using the email ${booking.email}. Cancellations inside 12 hours of the session forfeit the session.</p>`,
    `<p>BSF Hitting Performance</p>`,
  ].join("\n");
  return { subject, text, html };
}

function ownerEmail(booking, verb) {
  const subject = `[Copy] ${verb}: ${sessionLine(booking)}`;
  const labelSuffix = booking.label ? ` (${booking.label})` : "";
  const text = [
    `${booking.firstName} ${booking.lastName} (${booking.email}, ${booking.phone}) — ${verb.toLowerCase()} the coached hitting lab session on ${sessionLine(booking)}${labelSuffix} at ${VENUE}.`,
    ``,
    `Add it to your phone's calendar:`,
    googleCalLink(booking),
  ].join("\n");
  const html = `<p>${booking.firstName} ${booking.lastName} (${booking.email}, ${booking.phone}) — ${verb.toLowerCase()} the coached hitting lab session on <strong>${sessionLine(booking)}</strong>${labelSuffix} at ${VENUE}.</p>`;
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
  googleCalLink,
  icsContent,
  sessionLine,
  confirmationEmail,
  ownerEmail,
  getTransporter,
  trySendDirect,
};
