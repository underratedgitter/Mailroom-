# Changelog

## Unreleased

- The pre-send review and the CLI warn when the From domain does not match the sign-in domain, so DMARC would likely fail, and when 5,000 or more messages would go out without one-click unsubscribe.
- Node.js 22 or later is required. Node.js 20 reached end of life in April 2026.
- Policy refusals (SMTP `5.7.x`) now stop a campaign instead of failing every remaining recipient, and a full mailbox (`4.2.2`) is retried 30 minutes and 2 hours later instead of three times within seconds.
- Long campaigns are spread across the hour to stay under `MAX_PER_HOUR` instead of reaching it and stalling, gaps between messages vary slightly, and a `421` reply pauses the run for 1 and then 5 minutes.
- The CLI's resume instructions for a campaign started without `--campaign` no longer suggest adding a name, which mailed everyone again.
- A scheduled campaign refuses to send if its images changed after it was scheduled, and an image replaced during the run does not reach later recipients.
- A scheduled campaign with no confirmed delivery is marked failed instead of sent.
- Missed scheduled campaigns stay on the Schedule page until you send, reschedule or discard them, and sending one clears its earlier error.
- Campaign reports show unconfirmed deliveries, and sends without a campaign name are kept apart from a campaign named `(untagged)`. Exporting unnamed sends through the API now needs `untagged=1`.
- Choosing a step while the page is still loading no longer jumps back to the first unfinished step.
- Mailroom refuses to start when `MAILROOM_SIGNUP_LIST` is the suppression list. Signups now work with quoted, semicolon and tab separated lists and CR line endings, and an interrupted write cannot damage the list.
- New signup lists record `consent_source` and `consent_notice`. Set `MAILROOM_SIGNUP_NOTICE` to show consent text on the signup and confirmation pages. Only the text a person was shown is recorded, and the site a form was on is marked `(unverified)`.
- If the suppression list becomes a link to the signup list while Mailroom runs, unsubscribes, bounces and manual changes now fail with an error instead of being saved in the wrong file. Removing an address keeps a linked suppression list linked, and the list cannot be deleted or replaced under another spelling of its name.
- Mailroom mails nobody unless it can trust the suppression list. Campaigns, scheduled and resumed runs, `--send` and test sends refuse with an error, and a running campaign stops before its next message, when the list is the same file as the signup list or a list being mailed, is not UTF-8 text, or has a row that is not a comment, the header or a row starting with one address. The error names the line. Lists written by earlier versions, and quoted notes that span lines, are read as CSV and keep working. The Suppression page shows the error instead of an empty list, and a campaign stopped this way reports what it had sent.
- A campaign keeps to the suppression list it started with: if the path leads to another file during the run, the campaign stops, and a hard bounce already on its way is not saved in the other file. Unsubscribes, bounces and manual changes are never written to a list the server has mailed since it started, or has queued.
- Campaigns scheduled with 2.2.0 or earlier do not record their recipient lists, so they are marked failed when they are due, even if interrupted halfway. Review them on the Send page and send or schedule them again under the same name; people already mailed are skipped.
- An address that opts out just before its signup confirmation goes out gets no mail.
- An address damaged by a text conversion (with `�` in it) counts as invalid and is not mailed, because its opt-out could not be saved. An unsubscribe link for one shows an error instead of a confirmation.
- A new `MAILROOM_STATE_DIR` gets only the bundled example templates. Mailroom used to copy everything in the install's `templates/` folder, including your own, and could fail to start with `ENOENT` if another Mailroom was saving templates there. Copy your own templates over yourself when you move to a state directory; the first start prints a reminder if the install folder has any.
- The Unsubscribe and Confirm buttons on the public pages work in browsers that send `Origin: null` under a no-referrer policy, such as Chrome. They were refused with an error.
- The desktop installers now contain the mail library. They were built without it, so the installed app could not start.
- The desktop build is ready for code signing: see `docs/desktop-signing.md`.
- The bounce webhook checks Amazon's signature on every SNS message before acting on it, and `MAILROOM_SNS_TOPIC_ARNS` can limit which topics are accepted. The server needs outbound HTTPS to `sns.<region>.amazonaws.com`. Existing SNS set-ups keep working without new settings.

## 2.2.0 (2026-12-18)

- SMTP provider presets in Settings: choosing Gmail / Google Workspace, Microsoft 365 / Outlook, Fastmail, Postmark, SendGrid, Mailgun or Amazon SES fills in the host, port and TLS mode, with provider-specific credential hints. Custom hosts keep working as before.
- Reconnecting to a running campaign replays the progress ledger once, so sent, failed, skipped and uncertain counts no longer double.
- The README reflects the visual editor and no longer describes the template editor as raw HTML only.
- Amazon SES API sending: `MAILROOM_SEND_PROVIDER=ses` (with `SES_REGION` and AWS keys) sends through SES instead of SMTP, for lists beyond what a mailbox allows. Off by default; SMTP is unchanged. SES bounces and complaints arriving through an SNS topic now feed the suppression list: the bounce webhook unwraps SNS envelopes, accepts HTTP Basic auth, and confirms SNS subscriptions at `https` SNS addresses only.
- Signup form: set `MAILROOM_SIGNUP_LIST` and `/subscribe` serves an embeddable form with double opt-in. A signed, 24-hour link is emailed; confirming adds the address to the list unless it is suppressed. The reply never reveals whether an address is already known, and submissions are rate limited. Off by default.
- Segments: combine several saved lists and keep only recipients with a chosen tag (a `tags` column), in the browser, the API (`csvs`, `tags`) and the CLI (repeated `--csv`, `--tag`). Existing single-list files work unchanged.
- A desktop app (`desktop/`, Electron) packages Mailroom as a macOS `.dmg` and a Windows installer, so no Node or Docker is needed. A new workflow builds unsigned installers as artifacts; signing and notarization steps are documented in the README.
- A visual editor in Compose builds emails from heading, text, image, button, divider and column blocks and saves email-safe, table-based HTML with no tracking. The raw HTML Template studio is unchanged.
- Team accounts with administrator and editor roles replace the single shared password. The existing `MAILROOM_PASSWORD` or `MAILROOM_PASSWORD_HASH` becomes the first administrator, `admin`, on the first start; sign-in without a username still works as `admin`. Administrators manage accounts and settings; editors send. Settings shows the team, a change-password form and an activity log.
- An audit log (`audit.jsonl`) records who started and finished each send, including scheduled and test sends, and account changes.
- The repository ships only the generic example templates. Client-specific templates and their images are removed. Copy any you still use into your `templates/` folder.
- The launcher stops with a clear message on Node.js older than 20.6, and its startup banner says whether SMTP is set up and what to do next.
- `npm start` and `node src/gui.mjs` give the same clear message on Node.js older than 20.6.
- `docker compose up` stops with a clear message when no password is set, instead of restarting in a loop.
- A first-run Recipients page offers a two-address example list (`data/recipients.example.csv`, now included in the npm package and Docker image).
- `mailroom --doctor` reports whether the port is free and names the next step.
- The refusal to bind beyond loopback without a password shows how to create a hash.

## 2.1.0 (2026-11-29)

- Immediate campaigns require a fresh one-use review of the draft, sender and eligible recipients.
- Delivery refreshes send history under the lock and stops when suppression storage is unreadable.
- Paused startup lets operators inspect restored queues before scheduled delivery resumes.
- Bounce webhooks suppress confirmed permanent failures and complaints. Transient and unknown events are counted separately.
- SMTP settings focus invalid fields. Test messages report SMTP acceptance so operators know to check the receiving mailbox.
- The release includes MIT licensing, vulnerability reporting guidance and Compose configuration validation in CI.

### Fixed

- The scheduler applies the catch-up window at startup. Campaigns that become due while Mailroom is running remain eligible to send, even when the window is zero.
- `UNSUBSCRIBE_URL` and `MAILROOM_PUBLIC_URL` reject embedded usernames and passwords.
