# Mailroom v2.2.0

Mailroom 2.2.0 turns the self-hosted sender into a complete newsletter
workspace: guided setup, a visual email editor, segments, team accounts, an
embeddable signup form, Amazon SES sending, a desktop app and provider presets.

## Highlights

- **Guided start:** the launcher checks Node.js and the port, `mailroom
  --doctor` reports readiness and the next step, and a first-run Recipients page
  offers a two-address example list.
- **Mail provider presets:** Settings fills host, port and TLS mode for Gmail /
  Google Workspace, Microsoft 365 / Outlook, Fastmail, Postmark, SendGrid,
  Mailgun and Amazon SES, with credential hints for each. Custom SMTP relays
  keep working as before.
- **Team accounts:** named administrator and editor accounts replace the single
  shared password. The existing `MAILROOM_PASSWORD` or
  `MAILROOM_PASSWORD_HASH` seeds the first administrator, `admin`, on first
  start. Administrators manage accounts and settings; editors prepare and send
  campaigns.
- **Audit log:** `audit.jsonl` records who started and finished each send,
  including scheduled and test sends, plus account changes.
- **Visual editor:** build emails from heading, text, image, button, divider and
  two-column blocks and save email-safe, table-based HTML with no tracking. The
  raw HTML Template studio remains available.
- **Segments and signup:** combine several saved lists with tag filters, and
  optionally serve an embeddable `/subscribe` form with double opt-in and
  signed 24-hour confirmation links.
- **Amazon SES:** `MAILROOM_SEND_PROVIDER=ses` sends through the SES API, and
  SES bounces and complaints arriving through SNS feed the suppression list.
- **Desktop app:** Electron packaging for macOS and Windows builds an unsigned
  installer from `desktop/`; signing and notarization steps are documented in
  the README.

## Upgrading

Back up the entire Mailroom state directory before upgrading, including
configuration, `users.json`, `audit.jsonl`, suppression, the schedule, the send
log and `sent.jsonl.pending`. The first start turns the existing password into
the `admin` account; later password changes happen in Settings. Client-specific
templates are no longer tracked in the repository, so copy any you still use
into your own `templates/` folder. Existing SMTP settings, lists, send logs and
schedules keep working unchanged.

## Verification

`npm run check`, `npm run typecheck`, `npm run lint` and `npm test` cover the
provider presets, resumed-send progress replay, accounts, segments, signup,
SES, templates and delivery behavior. Browser smoke tests and external SMTP /
SMTP over STARTTLS verification are described in
[docs/release-verification.md](release-verification.md).
