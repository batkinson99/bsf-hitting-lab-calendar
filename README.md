# BSF Hitting Lab — Public Booking Site

Public, no-account booking page for BSF Hitting Performance coached hitting
lab sessions at Bo Jackson's Elite Sports, Lockport, IL.

Live: https://bsf-hitting-lab-calendar.onrender.com

## What it does

- Families pick a session and book with first name, last name, email, phone —
  one Confirm Booking button. No account, no signup, no approval.
- Sessions (America/Chicago): Mon–Fri 1:00–2:00, 2:00–3:00 PM **College/Pro Only**
  (1-hour sessions), then 3:00–3:45, 3:50–4:35, 4:40–5:25,
  5:30–6:15, 6:20–7:05, 7:10–7:55 PM (45 min); Sat 9:00–9:45, 9:50–10:35, 10:40–11:25,
  11:30 AM–12:15 PM; Sundays closed except **Sun Dec 6, 2026, 9 AM–1 PM**
  (one-off, four sessions) with a notice on the page.
- Capacity 4 per session. 2 sessions/week is guidance shown to families
  ("Weekly Sessions Remaining"), not a hard cap. 6-hour booking deadline.
  12-hour cancellation/forfeit rule. Families manage bookings with just
  their booking email, no password.
- Booking view starts at the current day; past days hidden; no paging back.
- Confirmation email to the booker with add-to-calendar links (.ics + Google
  Calendar); owner-copy email to batkinson@bsfperformance.com for every
  booking, cancellation and reschedule.
- Admin side (`/admin.html`, password-protected): calendar starting at the
  current day, rosters, add/remove one-off sessions, block dates, email
  delivery status, full CSV export.

## Stack

Node 20+ / Express, Postgres (`pg`), Luxon (Chicago time), nodemailer.
No build step: `node server.js`.

## Hosting — Render free tier

- Web service: `bsf-hitting-lab-calendar`, plan `free` (sleeps after
  inactivity — first load is slow; that is expected on the free tier).
- Database: **Neon serverless Postgres (free tier)** — NOT Render's
  Postgres. The service reads `DATABASE_URL` from the environment.
  Set it in the Render dashboard (Environment → `DATABASE_URL`) to the
  pooled connection string from the Neon console
  (e.g. `postgresql://user:pass@ep-xxx-pooler.us-east-2.aws.neon.tech/db?sslmode=require`).
  Until it is set, the site serves the booking page but the API returns
  503 "Database not connected yet" — bookings are paused, nothing is lost.
- The app retries the database every minute, so after `DATABASE_URL` is
  added it picks the database up without a redeploy.

## Environment variables

| Var | Purpose |
| --- | ------- |
| `DATABASE_URL` | Neon Postgres pooled connection string (required for bookings) |
| `ADMIN_PASSWORD` | Password for `/admin.html` (set once in Render; hashed in the DB on first boot). If unset, the admin page offers a one-time setup form. |
| `RELAY_KEY` | Shared key for the outbox relay (`ops/relay-outbox.sh`) |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | Optional direct SMTP sending. Leave unset to use the outbox relay. |
| `BASE_URL` | Public base URL (defaults to the request host) |
| `PORT` | Render sets this |

## Email

Emails are queued in the `deliveries` outbox (visible in admin delivery
status) and sent when a sender is available:

1. **Outbox relay (current):** a scheduled job on the assistant VM polls
   `GET /api/relay/outbox` with `RELAY_KEY` and sends queued mail from
   batkinson@bsfperformance.com via the connected Outlook mailbox.
   See `ops/relay-outbox.sh`.
2. **Direct SMTP:** set `SMTP_*` env vars and the app sends directly with
   nodemailer.

Sending from batkinson@bsfperformance.com directly from Render would need a
Microsoft app registered in the bsfperformance.com tenant (the dome's IT) —
that is the known blocker; the relay is the workaround that keeps the
correct sender without it.

## Backup & upgrade path

- **Daily backup:** download the full bookings CSV from the admin Export
  tab (`/api/admin/export.csv`). A public CSV without emails/phones is at
  `/api/export.csv`.
- **If the database is ever reset:** re-create it from the CSV (import the
  bookings back or re-enter them) — the CSV is the record.
- **When the lab outgrows the free tier:** upgrade the Render web service
  to Starter ($7/mo) so it never sleeps, and move the database to a paid
  Neon plan if usage passes the free tier (Neon free: 1 project, 0.25 CU,
  512 MB storage). Nothing in the code changes — only the plan and
  `DATABASE_URL` if the host changes.

## Local development

```sh
npm install
# point at a Postgres (Neon dev branch or local Postgres):
DATABASE_URL=postgresql://user:pass@host/db?sslmode=require \
ADMIN_PASSWORD=dev-password RELAY_KEY=dev-key node server.js
# then open http://localhost:3000
```

Local tests (in-memory Postgres via pg-mem, no server needed):

```sh
npm test
```
