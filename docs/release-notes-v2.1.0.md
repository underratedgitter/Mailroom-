# Mailroom v2.1.0

Mailroom 2.1.0 adds a final review before immediate sends and makes it easier
to inspect the delivery queue, troubleshoot SMTP settings, and respond to
permanent bounces and complaints.

## Highlights

- Review the sender, first personalized subject, and eligible recipient count
  before starting a campaign. Each immediate send requires a fresh confirmation.
- Delivery refreshes send history under the lock and stops if suppression
  storage is unreadable. Provider webhooks suppress confirmed permanent bounces
  and complaints and report transient and unknown events separately.
- Start with scheduling paused to inspect a restored queue. The startup
  catch-up window now applies only to downtime, so campaigns that become due
  while Mailroom is running stay eligible to send.
- SMTP settings focus invalid fields. A test send reports SMTP acceptance so
  you can verify arrival in the receiving mailbox. Unsubscribe URLs reject
  embedded usernames and passwords.
- Docker Compose checks application readiness, including storage and the
  scheduler. The image carries an OCI version label.

## Upgrading

Back up the Mailroom state directory, including configuration, suppression,
the schedule, and the send log, before replacing the installation. Keep
`sent.jsonl.pending` with the send log if present. After restoring a queue, set
`MAILROOM_PAUSE_SCHEDULER=1` for the first startup so you can review pending
campaigns before resuming delivery.

Browser smoke tests passed in Firefox and WebKit against the local SMTP sink.
External SMTP authentication with STARTTLS and TLS termination at a reverse
proxy remain pending.
