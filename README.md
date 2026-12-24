# Mailroom

Send a newsletter to your list from **your own mailbox**. Pick a template, paste
or load recipients, preview the real message, send. Runs on your machine or your
own server — no accounts, no tracking pixels, no rewritten links, no third party
between you and your recipients.

```
        ┌──────────────┐
        │  your SMTP   │  Gmail · Fastmail · Postmark · your own relay
        └──────┬───────┘
               │
   template ───┼─── Mailroom (one small Node process)
   recipients ─┘        │
                        └── logs/sent.jsonl   (who got what, resumable)
```

## Requirements

Mailroom **2.2.0** requires Node.js 22 or later (`node -v` to check; the
launcher stops with an explanation on an older one), or Docker. You also need
SMTP details for a mailbox you own, such as a Gmail app password.

## Quick start

```bash
git clone https://github.com/underratedgitter/Mailroom-.git mailroom
cd mailroom
npm ci
npx mailroom
```

It prints `http://127.0.0.1:4173/`, whether SMTP is set up yet, and the next
step, then opens the page. On first run Mailroom asks for your SMTP details,
tests the connection, and saves them — no file editing. Then pick a template,
add recipients, send yourself a test, and send. To check the setup without
starting the server (storage, config, and whether the port is free), run
`npx mailroom --doctor`. If the port is taken, use `--port 4300`.

Global install:

```bash
npm install -g .
export MAILROOM_STATE_DIR="$HOME/.local/share/mailroom"
mailroom --doctor
mailroom                  # --port 5000, --no-open, --help
```

Docker:

```bash
docker build -t mailroom .
docker run -d --name mailroom \
  -e MAILROOM_PASSWORD_HASH='scrypt:...' \
  -e MAILROOM_TLS_CERT=/certs/fullchain.pem \
  -e MAILROOM_TLS_KEY=/certs/privkey.pem \
  -p 4173:4173 \
  -v "$PWD/certs:/certs:ro" \
  -v mailroom-config:/home/node/.mailroom \
  -v "$PWD/data:/app/data" \
  -v "$PWD/templates:/app/templates" \
  -v "$PWD/logs:/app/logs" \
  mailroom
```

The container binds `0.0.0.0`, so it needs the TLS pair (or the opt-out
described below) as well as a password. With the command above the app
is at `https://localhost:4173`.

The image runs as the unprivileged `node` user (uid 1000), not root. Named
volumes just work; a bind mount (`./data`, `./logs`, ...) must be writable by
uid 1000. Create the hash for `MAILROOM_PASSWORD_HASH` with:

```bash
docker run --rm -it mailroom node src/lib/auth.mjs
```

The standalone image uses unauthenticated `GET /api/health` to check that the
server responds. The Compose service uses unauthenticated `GET /api/ready` to
check storage and scheduler readiness as well. It returns HTTP 503 when the
service is unready, and reports whether scheduling is intentionally paused.

If TLS ends at a reverse proxy, keep the container on a private network and
allow plain HTTP only for that hop:

```bash
docker run -d --name mailroom \
  -e MAILROOM_PASSWORD_HASH='scrypt:...' \
  -e MAILROOM_ALLOW_INSECURE=1 \
  -e MAILROOM_TRUST_PROXY=1 \
  -p 127.0.0.1:4173:4173 \
  -v mailroom-config:/home/node/.mailroom \
  -v "$PWD/data:/app/data" \
  -v "$PWD/templates:/app/templates" \
  -v "$PWD/logs:/app/logs" \
  mailroom
```

A password (`MAILROOM_PASSWORD_HASH` or `MAILROOM_PASSWORD`) is required for any
non-loopback bind, including every Docker setup above: Mailroom refuses to
start without one, even with `MAILROOM_ALLOW_INSECURE=1`.

**Upgrading an existing container:** the config volume moved from
`/root/.mailroom` to `/home/node/.mailroom`. Mount the same volume at the new
path and make it writable by uid 1000 once, e.g.
`docker run --rm -v mailroom-config:/c alpine chown -R 1000:1000 /c`.

Docker Compose publishes HTTP on `127.0.0.1` and checks `GET /api/ready`:

```bash
MAILROOM_PASSWORD='choose-a-strong-password' docker compose up -d --build
```

You can also supply `MAILROOM_PASSWORD_HASH`. Without either, Compose stops
immediately and says so, instead of starting a container that keeps restarting.
Every `docker compose` command needs one of them set (a host `.env` file
works), including `down` and `logs`. For remote access, put a trusted
TLS reverse proxy in front of the loopback port and set `MAILROOM_TRUST_PROXY=1`
(Compose passes it through; it defaults to `0`). Without it every visitor looks
like the proxy, so one client's failed logins lock out everyone. Only enable it when a proxy you control always sets `X-Forwarded-For`.

## HTTPS and network exposure

Loopback HTTP (`http://127.0.0.1:4173`) is the default and needs no setup.
Binding anywhere else requires encryption, because the login request and the
stored SMTP credentials would otherwise cross the network in plain text:

```bash
MAILROOM_TLS_CERT=/etc/mailroom/fullchain.pem \
MAILROOM_TLS_KEY=/etc/mailroom/privkey.pem \
GUI_HOST=0.0.0.0 \
MAILROOM_PASSWORD='a-long-passphrase' \
npm start
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `MAILROOM_PASSWORD_HASH` | unset | Salted scrypt hash of the first administrator's password (see below); preferred over `MAILROOM_PASSWORD` and wins if both are set |
| `MAILROOM_PASSWORD` | unset | Plaintext password for the first administrator; still supported, hashed before it is stored |
| `MAILROOM_USERS_FILE` | `users.json` next to the send log | Accounts (name, role, scrypt hash), written with mode 0600 |
| `AUDIT_LOG` | `audit.jsonl` next to the send log | Audit log of who sent what and who changed accounts, written with mode 0600 |
| `MAILROOM_SESSION_TTL_SECONDS` | `43200` (12 h) | How long a login lasts; the cookie and the server-side session both expire then |
| `MAILROOM_TRUST_PROXY` | unset | Set to `1` behind a reverse proxy you control: honours `X-Forwarded-Proto` (Secure cookie, HSTS), `X-Forwarded-Host` and `X-Forwarded-For` (per-client login throttling; the last address in the header is used) |
| `MAILROOM_TLS_CERT` | unset | Path to a PEM certificate (chain included if needed) |
| `MAILROOM_STATE_DIR` | package directory for data, templates and logs | Absolute path to a durable service directory, shared by the CLI and browser |
| `MAILROOM_TLS_KEY` | unset | Path to the matching PEM private key |
| `MAILROOM_ALLOW_INSECURE` | unset | Set to `1` to permit a non-loopback plain-HTTP bind |
| `GUI_HOST` | `127.0.0.1` | Network interface to bind (CLI: `--host`) |
| `GUI_PORT` | `4173` | Port to listen on (CLI: `--port`) |
| `GUI_ALLOWED_HOSTS` | unset | Comma-separated list of additional allowed `Host` headers |
| `SEND_LOG` | `logs/sent.jsonl` | Send log (the resume state), shared by the browser and the CLI (CLI: `--log`). Relative paths of `SEND_LOG` resolve against the folder you start from; the default is the install folder |
| `SEND_LOG_MAX_BYTES` | `10485760` | Size at which `logs/sent.jsonl` is rotated (`0` turns rotation off) |
| `SEND_LOG_KEEP` | `5` | Rotated archives kept (`sent.jsonl.1` is the newest); at least 1 |

Startup is validated before the port opens: a bad `GUI_PORT` / `--port`, a
non-numeric `SMTP_PORT`, `SMTP_SECURE` other than `true`/`false`, a bad
`SCHEDULE_GRACE_MS`, `SCHEDULER_INTERVAL_MS`, `SEND_LOG_MAX_BYTES` or
`SEND_LOG_KEEP`, a missing or unreadable `templates/` folder, or a `logs/`
folder that cannot be written all stop the process with one message listing
every problem. A missing SMTP user or password is not fatal for the browser
(you set it up there) and is shown in the startup banner; the CLI names the
missing variables and exits 1 for `--test` and `--send`.

### Hashing the password

A hash keeps the passphrase itself out of your config file, shell history,
`docker inspect` and process list:

```bash
node src/lib/auth.mjs            # prompts without echo; or pipe the password on stdin
# MAILROOM_PASSWORD_HASH=scrypt:32768:8:1:<salt>:<key>
```

Put that line in `.env` / `~/.mailroom/config.env` or pass it as an environment
variable. The hash is salted scrypt (N=32768, r=8, p=1) and is compared in
constant time. A malformed hash stops startup rather than leaving the app open.

**Migrating an existing install:** `MAILROOM_PASSWORD` keeps working unchanged
(Mailroom prints a reminder at startup). To switch, generate a hash for the same
passphrase, add `MAILROOM_PASSWORD_HASH=...` and delete the `MAILROOM_PASSWORD`
line; the passphrase people type does not change.

### Accounts and roles

Mailroom has named accounts with two roles. **Administrators** manage settings,
accounts and read the activity log. **Editors** prepare, preview, schedule and
send campaigns. Accounts need `MAILROOM_PASSWORD_HASH` (or `MAILROOM_PASSWORD`)
to be set, so the app is never open.

**Upgrading:** on the first start the existing password becomes the account
`admin`, stored as a scrypt hash in `users.json`. Sign in as `admin` with the
same password (the username box on the sign-in page is prefilled; clients that
send only a password are signed in as `admin`). From then on the variable is
only used to seed an empty `users.json` and is ignored, so change passwords in
Settings, not in the environment. Administrators add, edit and remove accounts
in Settings, which also shows the activity log. Passwords are at least 10
characters. Removing an account, resetting its password or changing your own
ends its sessions. You cannot remove yourself or the last administrator.

If every administrator is locked out, stop Mailroom, delete `users.json` and
start again with `MAILROOM_PASSWORD_HASH` set: the password becomes `admin`
again (other accounts are lost). A damaged `users.json` stops startup instead
of guessing.

The activity log (`audit.jsonl`, one JSON line per event) records the account,
campaign, template, subject and counts for every send start and finish
(including scheduled and test sends) and account changes. It holds no message
bodies or passwords; test sends do list the address they went to.

Set both TLS variables together; Mailroom refuses to start if only one is
present or if either file cannot be read. When TLS is active the session cookie
is marked `Secure`, so it is never sent over a plain-HTTP connection.

A non-loopback host over plain HTTP is refused at startup unless
`MAILROOM_ALLOW_INSECURE=1` is set. Use that opt-out only when a trusted reverse
proxy terminates TLS on the same private network; if you need the `Secure`
cookie flag, also set `MAILROOM_TRUST_PROXY=1` (and have the proxy send
`X-Forwarded-Proto: https`) or let Mailroom terminate TLS itself. `--host` and `GUI_HOST` keep
working exactly as before — they are just checked against this rule.

Upgrading: an existing Docker or LAN install that ran plain HTTP on
`0.0.0.0` must now add the TLS pair or `MAILROOM_ALLOW_INSECURE=1`, and must set
`MAILROOM_PASSWORD`. Startup fails with a message naming the missing setting
rather than silently serving credentials in the clear or an open relay.

## How it works

1. Connect a mailbox or SMTP relay in **Settings**.
2. Upload or choose an HTML template on **Template**, add recipients from a CSV
   or pasted list, and preview the personalized message.
3. Send yourself a test, then review and send the campaign or schedule it for
   later. Mailroom filters suppressed addresses and records outcomes locally.

![Compose showing a personalized newsletter preview beside the draft](docs/screenshots/compose.png)

<details>
<summary>Send review, schedule, and suppression screenshots</summary>

![Send review showing eligible recipients, one suppressed address, and the confirmation checkbox](docs/screenshots/send-review.png)

![Schedule showing a future campaign and its pending queue entry](docs/screenshots/schedule.png)

![Suppression list showing addresses held back for unsubscribe, bounce, and manual reasons](docs/screenshots/suppression.png)

</details>

## What it does

The **Send email** page is a four-step flow — **Mailbox**, **Message**,
**Recipients**, **Send** — that shows one step at a time and opens on the first
step that still needs attention. Each step says what it needs before you can
continue, and **Send** repeats the checks with exact counts before anything goes
out. **More** contains the full pages for deep work: **Template**, **Recipients**,
**Send**, **SMTP**, **Overview** (mailbox status and campaign reports),
**Schedule**, and **Suppression**. It uses light colors and works on a
phone-sized screen. DNS checks cannot guarantee inbox
placement or verify that the SMTP provider signs the actual message; send a test
and inspect its authentication results with the receiving provider.

**Settings** — choose a mail provider preset (Gmail / Google Workspace,
Microsoft 365 / Outlook, Fastmail, Postmark, SendGrid, Mailgun, Amazon SES
SMTP, or Custom), enter your mailbox and SMTP password, then select **Test and
save**. A preset fills the host, port and connection mode and shows
provider-specific credential hints; for a local relay or other server, choose
**Custom** and expand **SMTP server and security** to set them yourself. The
form selects implicit TLS for port 465 and STARTTLS for ports 587 and 25.
Expand **Delivery options** for the optional settings (Reply-To `EMAIL_REPLY_TO`, external unsubscribe link
`UNSUBSCRIBE_URL` with `{email}` replaced, public unsubscribe base URL
`MAILROOM_PUBLIC_URL`, `MAX_PER_HOUR`, `MAX_PER_DOMAIN_PER_HOUR`, and rolling
24-hour `MAX_PER_DAY` cap), a **Sender DNS** card to inspect MX, SPF, DMARC and
DKIM (`POST /api/settings/dns`) for your From domain, and server readiness /
bounce webhook status in **About**. Delivery settings are validated like the
environment variables and a blank field removes the setting.

**Template** — upload an HTML file up to 1 MB or choose an existing `templates/*.html` file.
Uploads create a new template; an existing name is not overwritten. You can also
create, duplicate, delete, or edit template HTML and upload/delete inline
images (PNG, JPG, GIF, WEBP up to 5 MB) directly in the Template studio tab. A
folder next to a template named `<template>-assets/` (for example,
`newsletter-assets/`) is picked up automatically and its images attached
inline with `cid:` (Gmail blocks `data:` URIs). The package and the Docker image
bundle only two generic examples, `example-newsletter.html` and
`example-announcement.html`. Your own templates stay in your `templates/`
folder: `package.json` `files` and `.dockerignore` leave out everything except
`templates/example-*`, so they are never published or baked into an image. With
Compose or `docker run`, mount your folder at `/app/templates` as shown above.

**Visual editor** — in **More template options**, the **Visual editor** tab builds an
email from blocks (heading, text, image, button, divider, two columns) without
writing HTML. It saves table-based, inline-styled HTML that renders in Gmail and
Outlook. Everything you type is escaped, links must be `https://`, `http://` or
`mailto:`, and images are an uploaded `cid:` image or an `https://` address. An
Unsubscribe link is always added below the footer text, and the email contains no
tracking pixels or rewritten links. The design is stored in a comment in the
template, so it reopens in the editor; the Template studio tab still shows and
edits the raw HTML. HTML edited by hand is replaced only if you reopen the design
and save it, and plain-HTML templates are untouched unless you start a design.

**Recipients** — a saved `data/*.csv`, a CSV you upload, or addresses pasted straight in:

```
priya@example.com, Priya Shah, Sunrise Chemicals
Raj Patel <raj@patel.in>
ops@example.com	Ops Desk	Example Co
```

Invalid and duplicate lines are dropped as you type, **Save as list** writes
the list into `data/` for next time, and saved lists can be removed with
**Delete**. **Upload** checks a CSV before saving it and
shows how each column is used: the email column, `name` and `company` (with their
common aliases), and every other column as a `{{merge field}}` for the subject and
template. The roster supports live search and server-side pagination for large
lists, surfaces custom field values alongside `sent` and `suppressed` badges,
and the Template page flags any `{{field}}` the list cannot fill.

**Segments** — every saved list is a list, and nothing about existing files
changes. To send to a segment, add a `tags` column (tags separated by `;`, `,`
or `|`, case-insensitive) and open **Segment** under the list picker: tick more
lists to combine them (an address on several lists is mailed once and keeps the
tags from each) and tick tags to keep only recipients carrying at least one.
Suppression, already-sent checks, the recipient limit and the fresh review
apply to the segment exactly as to a single list. API clients send `csv` plus
`csvs` (more saved list paths) and `tags`; the CLI repeats `--csv` and `--tag`.
A `tags` column that held free text before is still a `{{tags}}` merge field.

**Signup form** — off until you set `MAILROOM_SIGNUP_LIST` (a file name such as
`subscribers.csv`, kept in `data/`) and `MAILROOM_PUBLIC_URL`. Then
`https://your-host/subscribe` serves a form, and any page can post to it:

```html
<form method="POST" action="https://your-host/subscribe">
  <input type="email" name="email" required>
  <input type="text" name="name" placeholder="Name (optional)">
  <input type="text" name="website" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" aria-hidden="true">
  <button type="submit">Subscribe</button>
</form>
```

Signup is double opt-in. The form emails a link through your SMTP account (valid
24 hours, signed with the unsubscribe secret), and the address joins the list
only when its owner opens the link and presses **Confirm**, so mail scanners
that open links cannot subscribe anyone. Suppressed addresses are checked again
at that moment and never added. The reply is the same whether the address is
new, already listed or suppressed, and the mail is sent after replying, so the
form cannot be used to find out who is on the list. Submissions are limited
(5 per client per 10 minutes, 200 confirmation mails an hour in all, 2 an hour
to any one inbox, counting `+tag` and Gmail dot variants as one). These
confirmation mails go through your SMTP account but are not counted by
`MAX_PER_HOUR` and the other sending limits. Behind a reverse proxy set `MAILROOM_TRUST_PROXY=1` so the limit sees
the real client. New lists get `email,name,subscribed,consent_source,consent_notice`
columns: when consent was confirmed, the site the form was on, and the
`MAILROOM_SIGNUP_NOTICE` text on the confirmation page they agreed to; if the notice or
list changes first, the page asks again. The site is marked `(unverified)`, or is
`unknown`: it is what the request claimed, and anything other than a browser can claim
any site, so do not use it as proof of where someone signed up. An existing list keeps
its own columns and separator. Run one server per data folder: two sharing one can lose
a confirmation. Nothing in these pages tracks visitors.

**Preview** — the actual rendered HTML for the selected recipient, images
included, with arrows to page through the list, **Mobile**, **Dark** and
**Plain text** (`text/plain`) inspection toggles, rendered HTML size with a
102 KB Gmail clipping warning, and per-row selection (also used by **Send a
test**). The **Links and unsubscribe** check on the Send page warns (without
blocking) about links that go nowhere (`href="#…"` or empty), unsafe schemes
(`javascript:` / `vbscript:` / `data:`), relative links such as `/unsubscribe`,
and a message with no unsubscribe link.

**Unsubscribe link** — put `{{unsubscribe_url}}` in a template's footer
(`href="{{unsubscribe_url}}"`). It is the same target as the List-Unsubscribe
header: `UNSUBSCRIBE_URL` with `{email}` replaced when that is set, otherwise
a signed `MAILROOM_PUBLIC_URL` `/unsubscribe?token=…` link when set (confirmations
add the address to `suppressed.csv` without requiring a login), otherwise
`mailto:` the unsubscribe mailbox (`UNSUBSCRIBE_MAILTO`, else Reply-To, else From)
with the subject `unsubscribe`. All bundled templates use it; people who opt
out via `mailto:` or an external endpoint still need adding to the suppression list.

**Send** — review the current sender, subject, eligible recipients and holds,
then follow per-recipient progress over a live stream. Draft, recipient, inline
asset or sender changes require a fresh review. A later opt-out is still
honoured. Re-running a campaign skips everyone it already mailed. Close the tab
and the send continues. Reopen it and the page re-attaches.

API clients request a one-use review with `POST /api/preview` and
`review: true`, then submit the same draft and delay to `POST /api/send` with
`confirm: true` and the returned `reviewId`. Reviews expire after 10 minutes
or when the service restarts. Request a new review after a rejection.

**Schedule** — the **Schedule** page queues the same campaign for a later date
and time (in your machine's time zone). The queue lives in `logs/schedule.json`,
so it survives restarts; the page lists what is waiting, with *Send now*,
*Reschedule*, and *Cancel* on each entry. The recipient list is snapshotted at the
moment you schedule it. Mailroom must be running when the time arrives — if it
was down, anything more than 30 minutes late is parked as **missed** in the
queue rather than going out stale, and you decide what to do with it. If the
process dies mid-send, that entry is put back in line on the next start. Only
one campaign runs at a time, so a scheduled send waits for any manual run to finish.

## Desktop app (macOS and Windows)

`desktop/` packages Mailroom as an installable app so a non-technical user needs neither Node nor Docker. It is Electron: the same server runs inside the app, bound to `127.0.0.1` only, and the window shows it. Your workspace (settings, templates, lists, send log) lives in the app's user-data folder (`~/Library/Application Support/Mailroom/workspace` on macOS, `%APPDATA%\Mailroom\workspace` on Windows), seeded once with the example template and example list. Scheduled sends only run while the app is open; closing the window quits it, after the message in flight finishes.

Build an unsigned installer on the matching OS:

```bash
cd desktop
npm ci
npm run dist:mac   # dist/*.dmg (x64 and arm64)
npm run dist:win   # dist/*.exe
```

The "Desktop app" workflow does the same on GitHub-hosted macOS and Windows runners and keeps the unsigned installers as workflow artifacts. It uses no secrets. `desktop/` has its own `package.json`, so the Electron download does not affect the main package, its audit or the Docker image.

Unsigned builds work but show an operating-system warning. macOS: right-click the app and choose Open; if it says the app is damaged, run `xattr -cr /Applications/Mailroom.app`. Windows: SmartScreen shows "unknown publisher"; choose More info, then Run anyway.

To ship installers without the "unidentified developer" and "unknown publisher" warnings, buy the two signing accounts and add their secrets; the "Desktop release" workflow then signs, notarizes and checks the installers. See [docs/desktop-signing.md](docs/desktop-signing.md).

## Command line

```bash
npm run send -- \
  --csv data/recipients.example.csv \
  --html templates/example-newsletter.html \
  --subject "Monthly update | November" \
  --campaign monthly-update-nov-2026 \
  --send
```

`--test you@example.com` sends one message, `--dump out.html` renders without
sending, `--limit 100` caps the run, `--delay 4000` sets the gap.
`--suppress a@x.com,b@x.com` adds addresses to the [suppression
list](#deliverability-and-compliance) and exits. Scheduling is driven from the
browser, where the queue and its history can be seen.

## Sending a lot of mail

- **Gap between messages is 4 s** on the CLI, the browser and the API alike — a
  request that omits `delay` gets 4 s, not an unthrottled burst. `delay: 0` is
  honoured when you deliberately want the fastest run your provider allows.
- **Throughput is tamed by design**: one message at a time, one campaign at a
  time, and a rolling **500 messages/hour ceiling** (`MAX_PER_HOUR`, see
  [below](#deliverability-and-compliance)) that pauses the run instead of
  exceeding it. Measured against a local SMTP sink with this repo's template, a
  500 recipient run takes about 9 s with no gap and no ceiling. Your provider's
  rate limits still apply on top.
- **Provider daily caps still apply.** A free Gmail account stops at roughly 500
  recipients a day, and Google Workspace at 2 000 (1 500 in mail-merge mode;
  new accounts and some SMTP paths start lower). Mailroom stops the run when the
  server reports a quota or `5.4.5` error, and the campaign resumes where it
  stopped the next day. For lists beyond a few hundred, use a provider built for
  bulk (Postmark, SES, SendGrid, Mailgun) rather than a mailbox.
- **Keep messages small.** Inline images travel with every message; templates
  with inlined images can reach ~800 KB per recipient, so
  large runs add up in upload bandwidth. Cut image weight (or host them) before
  a big run.
- **A broken link stops the run.** After 10 consecutive connection-level
  failures (network down, IP blocked, provider refusing) Mailroom stops instead
  of burning three retries per address down the list; the rest stay unsent and
  the campaign is resumable.
- **Resume is per campaign.** Re-running `campaign-x` skips everyone already
  logged as sent for `campaign-x`, so use a new campaign name for a new
  newsletter. The default name is the current month, which is right for a
  monthly send and wrong for two different mails in the same month.
- **Disk and memory**: the send log grows by ~100 bytes per recipient and is
  rotated by size (see below), so `logs/` stays bounded. A long-lived process
  settles at roughly 170 MB RSS after a few thousand large messages (it does
  not keep growing). Reloading the log at start is linear in its size.

### Sending through Amazon SES

For lists beyond what a mailbox allows, Mailroom can send through the Amazon SES
API instead of SMTP. It is off until you choose it: set
`MAILROOM_SEND_PROVIDER=ses` together with `SES_REGION` (for example
`eu-west-1`), `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (plus
`AWS_SESSION_TOKEN` for temporary credentials). Everything else behaves as
before: the rate ceilings, suppression, `List-Unsubscribe`, resume and the send
log. No AWS SDK is installed; requests are signed by Mailroom itself.

What you need on the AWS side (Mailroom cannot do these for you):

1. An AWS account with SES set up in one region, the sender domain or address
   verified there (SES stays in its sandbox until AWS grants production access).
2. An IAM user whose only permissions are `ses:SendEmail` and
   `ses:GetAccount`. Put its keys in the environment, never in a list or
   template.
3. For bounces and complaints, an SNS topic that SES publishes to (a
   configuration set with an event destination, named in `SES_CONFIGURATION_SET`,
   or notifications on the verified identity). Subscribe an HTTPS endpoint
   `https://mailroom:<MAILROOM_WEBHOOK_SECRET>@your-host/api/webhooks/bounces`;
   Mailroom confirms the subscription itself. Permanent bounces and complaints
   then land in the suppression list; transient bounces are only counted.
4. Set `MAILROOM_SNS_TOPIC_ARNS` to the exact ARN of that topic, and switch the
   topic to signature version 2 (below). Until you list your topics, a
   message from any Amazon SNS topic, in any AWS account, is accepted if it
   carries the shared secret. Existing set-ups keep working, and the startup
   output and the log say that the list is open.

Mailroom checks Amazon's signature on every SNS message before acting on it.

- The signing certificate and the confirmation link must be at the topic's own
  `https://sns.<region>.amazonaws.com` address (`.amazonaws.com.cn` in China), so
  the server needs outbound HTTPS to it. Mailroom checks the certificate's name,
  key size and dates, but not its chain of issuers, because Amazon serves it
  without them. That it is Amazon's rests on the HTTPS connection to that address.
- If the certificate cannot be fetched or is not valid at this moment, or the
  message is dated more than 15 minutes in the future, Mailroom answers 503 so that
  Amazon tries again. The log says when to check this computer's clock. Amazon's
  tries are finite, and a topic's delivery policy can set them to zero, so a
  bounce can still be lost if the problem lasts.
- Signature versions 1 (SHA-1) and 2 (SHA-256) are both accepted, because SNS
  topics use version 1 unless you change them. Version 2 is stronger
  and recommended:
  `aws sns set-topic-attributes --topic-arn <arn> --attribute-name SignatureVersion --attribute-value 2`.
- Messages more than 24 hours old are refused for good, so a clock running far
  ahead loses bounces.
- A repeated message is answered but not applied twice. Mailroom remembers the
  last 10,000 SNS messages, in memory only. After a restart, or that many newer
  messages, a repeat less than 24 hours old is applied again, which can put back
  an address you removed from the suppression list.
- Leave raw message delivery off. Raw messages have no signature or topic; they
  are refused once `MAILROOM_SNS_TOPIC_ARNS` is set.

The signature does not replace the shared secret: anyone who has the secret can
still post events in the other formats the webhook accepts. Serve the endpoint
over HTTPS and keep the secret long.

Addresses SES refuses because they are on its own suppression list are added to
yours. `SES_ENDPOINT` overrides the API address (a VPC endpoint, or a local
fake while testing; plain `http` is accepted only for `localhost`).

## Deliverability and compliance

What Mailroom does on every message, from the CLI, the browser and scheduled
sends alike:

- **Unsubscribe headers.** `List-Unsubscribe: <mailto:...?subject=unsubscribe>`
  on the Reply-To address (else the From address). Set `UNSUBSCRIBE_URL` to
  an `https://` endpoint **you host** and Mailroom also sends the RFC 8058
  one-click pair (`List-Unsubscribe: <https://...>` plus
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click`), with `{email}` replaced
  by the URL-encoded recipient. Without a URL there is no `-Post` header,
  because one-click is only valid with HTTPS. The pre-send review warns when a
  list of 5,000 or more would go out without it, since Gmail and Yahoo require
  it from senders of that size.
- **Sender alignment.** The pre-send review and the CLI warn when the From domain
  differs from the domain you sign in with, or is a mailbox provider's own
  domain sent through another service: DMARC then usually fails. This is a check
  of your settings, not of the DKIM signature your provider adds.
- **To line.** When the list has a name for a recipient, the To header reads
  `Priya Shah <priya@example.com>` (quoted and encoded as needed; a name cannot
  add headers); otherwise just the address.
- **Plain-text part.** Every message is `multipart/alternative`: the text part
  is generated from the rendered HTML (links keep their address, entities are
  decoded, `<style>`/`<script>` dropped).
- **Message-ID and Date.** Each message gets a unique
  `<uuid@your-from-domain>` Message-ID, written to `logs/sent.jsonl` as
  `messageId` so a bounce can be traced to a recipient, and an RFC 5322 Date.
- **Suppression list.** `data/suppressed.csv` (`email,reason,added`; a plain
  one-address-per-line file also works). It is checked before every message, so
  an address added during a run is skipped by the next send. It applies to
  campaigns, scheduled sends (at fire time) and `--test` / test sends; it is not
  a per-campaign setting. Skipped addresses are logged as `skipped` with
  `reason: "suppressed"` and counted in the preview, the confirmation dialog
  and the run summary. No file yet means nobody is on it. A link to a separate
  file works, but nothing is sent, and a running campaign stops before its next
  message, if the file is not readable UTF-8 text, is also the signup list or a
  list being mailed, or leads to another file than at the start of the run.
  Every CSV row must be a `#` comment, the header, or start with one address;
  any other row stops sending too, because it may be somebody who opted out.
  Extra columns and quoted notes that span lines are fine, unless a line inside
  the quotes starts with an address. A list with nobody on it needs a header
  such as `email`. The error names the line: fix the file, then run the campaign
  again under the same name to resume it. A list the server has mailed cannot
  become the suppression list until Mailroom restarts.
- **Hard bounces at send time.** When the recipient's server refuses the
  address while Mailroom is still connected (a permanent `5.1.x` reply such as
  `550 5.1.1 user unknown`, or `5.2.1` mailbox disabled), the address is added
  to the suppression list with reason `hard-bounce`, and the failed entry in
  the log carries the SMTP `responseCode`. Other refusals (policy, spam, full or
  busy mailbox) are logged but not suppressed.
- **Rate ceilings.** Rolling one-hour (`MAX_PER_HOUR`), per-domain one-hour
  (`MAX_PER_DOMAIN_PER_HOUR`), and rolling 24-hour (`MAX_PER_DAY`) windows
  across all runs, rebuilt from the send log, so a restart or a second run
  cannot reset them. When full, the run waits (and says so) until the oldest
  send ages out; Ctrl+C or *Stop* ends the wait and the campaign resumes later.
  Two Mailroom processes cannot send from the same log at the same moment (see
  *How it behaves*), so windows are never counted twice.
- **Bounce and complaint webhooks.** `POST /api/webhooks/bounces` accepts
  Mailroom events and direct Postmark, Resend, Amazon SES and SendGrid event
  payloads.
  Use a logged-in admin session or configure `MAILROOM_WEBHOOK_SECRET` and
  send `Authorization: Bearer <secret>`, HTTP Basic with the secret as the
  password (what Amazon SNS sends for a `https://user:secret@host/...` URL), or
  `X-Mailroom-Signature: sha256=<hmac-hex>`. Amazon SNS envelopes around SES
  events are [verified](#sending-through-amazon-ses) and unwrapped; for other providers a forwarding service can unwrap the
  outer envelope and add Mailroom's credentials. Confirmed permanent bounces and complaints are added to
  suppression. The response counts transient bounces in `ignoredSoft` and
  events that cannot be classified or applied in `ignoredUnknown`.
- **Sender DNS pre-flight.** Settings checks MX, SPF (including the RFC 7208
  10-lookup limit and `+all` rejection), DMARC policy, and DKIM selector TXT
  records via `POST /api/settings/dns`.

Add addresses to the suppression list:

```bash
npm run send -- --suppress "gone@example.com, other@example.com"

curl -X POST http://127.0.0.1:4173/api/suppress \
  -H 'content-type: application/json' \
  -d '{"emails": ["gone@example.com"], "reason": "unsubscribe"}'   # reason is optional
curl -X POST http://127.0.0.1:4173/api/unsuppress \
  -H 'content-type: application/json' \
  -d '{"email": "gone@example.com"}'
curl http://127.0.0.1:4173/api/suppression                         # path, count, emails, entries
```

(With `MAILROOM_PASSWORD` set, send the session cookie as for any other API
call.) You can also remove suppressed addresses in the **Suppression list** view.

| Variable | Default | Purpose |
| --- | --- | --- |
| `EMAIL_REPLY_TO` | unset | Reply-To header; also the default unsubscribe mailbox |
| `UNSUBSCRIBE_MAILTO` | Reply-To, else From | Mailbox that receives "unsubscribe" mail |
| `UNSUBSCRIBE_URL` | unset | External `https://` one-click endpoint you host; `{email}` is replaced (overrides `MAILROOM_PUBLIC_URL`) |
| `MAILROOM_PUBLIC_URL` | unset | Public `https://` origin of this Mailroom server for signed one-click `/unsubscribe` links (works without logging in) |
| `MAILROOM_SIGNUP_LIST` | unset (signup off) | List file in `data/` that confirmed signups from `/subscribe` are added to; needs `MAILROOM_PUBLIC_URL` and must not be the suppression list |
| `MAILROOM_SIGNUP_NOTICE` | unset | Plain consent text shown above the Subscribe and Confirm buttons and saved with each subscriber on new signup lists |
| `MAILROOM_UNSUBSCRIBE_SECRET` | generated in `logs/.unsubscribe-secret` | Explicit HMAC secret for signing `/unsubscribe` tokens across CLI and server restarts |
| `MAILROOM_UNSUBSCRIBE_PREVIOUS_SECRET` | unset | Comma-separated previous HMAC secret(s) accepted during `/unsubscribe` secret rotation |
| `UNSUBSCRIBE_SECRET_FILE` | `<log dir>/.unsubscribe-secret` | Override path where the generated HMAC signing secret is stored (`0600`) |
| `MAILROOM_WEBHOOK_SECRET` | unset | Shared Bearer / Basic-password / HMAC-SHA256 secret authorising `POST /api/webhooks/bounces` without a session cookie |
| `MAILROOM_SNS_TOPIC_ARNS` | unset (any topic) | Comma-separated Amazon SNS topic ARNs whose messages the bounce webhook accepts |
| `MAILROOM_SEND_PROVIDER` | `smtp` | `ses` sends through the Amazon SES API instead of SMTP (see [Sending through Amazon SES](#sending-through-amazon-ses)) |
| `SES_REGION` (or `AWS_REGION`) | unset | SES region, such as `eu-west-1`; required with `ses` |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | unset | IAM credentials for SES; the first two are required with `ses` |
| `SES_CONFIGURATION_SET` | unset | SES configuration set attached to every message (for event publishing) |
| `SES_ENDPOINT` | `https://email.<region>.amazonaws.com` | Override the SES API address (`https`, or `http` for localhost) |
| `DKIM_SELECTOR` | unset | Default DKIM selector tested by DNS pre-flight checks when none is entered |
| `SUPPRESSION_FILE` | `data/suppressed.csv` under the state directory | Suppression list location shared by the CLI and browser unless overridden (CLI: `--suppression-file`) |
| `SCHEDULE_FILE` | `logs/schedule.json` | Scheduled campaign queue file location |
| `SCHEDULE_GRACE_MS` | `1800000` (30 minutes) | Startup catch-up window for overdue pending campaigns |
| `SCHEDULER_INTERVAL_MS` | `15000` (15 seconds) | How often the running scheduler checks for due campaigns |
| `MAILROOM_PAUSE_SCHEDULER` | unset | Set to `1` to prevent scheduled delivery while inspecting restored state |
| `MAX_PER_HOUR` | `500` | Rolling messages-per-hour ceiling for all domains; `0` turns it off |
| `MAX_PER_DOMAIN_PER_HOUR` | `0` (off) | Same, per recipient domain (e.g. `gmail.com`); a full domain pauses the run |
| `MAX_PER_DAY` | `0` (off) | Rolling 24-hour messages ceiling across all campaigns; `0` turns it off |

A malformed value (`MAX_PER_HOUR=lots`, an `http://` `UNSUBSCRIBE_URL`, an
`EMAIL_FROM` without a domain) stops the send with a message before any mail goes out.

What stays with you, because it cannot be done from inside the app:

- **Publishing SPF, DKIM and DMARC DNS records.** Mailroom can inspect them in
  **Settings -> Sender DNS**, while the TXT/MX records themselves live at your
  DNS provider; Gmail and Yahoo require them for bulk senders.
- **Reading the unsubscribe/bounce mailbox directly.** Mailroom does not poll
  IMAP/POP3 mailboxes. Configure `MAILROOM_PUBLIC_URL` for automatic HTTP
  one-click `/unsubscribe` suppression and forward authenticated provider
  events to `POST /api/webhooks/bounces`. Add mailto requests manually with
  `--suppress` or the UI.
- **The one-click endpoint** must be public HTTPS; the Mailroom UI is not
  (and should not be) exposed that way.
- **Keep spam complaints under 0.3 %** (Google's threshold; watch your rate in
  [Google Postmaster Tools](https://postmaster.google.com)), a postal address in
  the template footer where your jurisdiction requires it (CAN-SPAM), and only
  mail people who asked for it.

## How it behaves

- One campaign at a time; a second start is refused rather than double-mailing.
  That holds across processes: a run holds `logs/sent.jsonl.lock` (the log's
  path plus `.lock`, containing its pid) for as long as it sends, so the CLI
  and the browser, or two CLIs, cannot send from the same log together. A lock
  left by a process that is gone is taken over automatically; if a pid is
  reused by something unrelated, delete the lock file named in the message.
- About 4 s between messages by default, varied by up to a quarter, one message
  in flight at a time over a pooled SMTP connection. After a first burst of a
  tenth of `MAX_PER_HOUR` (at least 10), messages are spread to stay under that ceiling
  (about 8 s apart at the default 500) instead of reaching it and stalling.
- Retries with backoff on transient errors. After a `421` reply, the server
  asking for less traffic, the retries wait 1 and then 5 minutes.
- Quota, `5.4.5` and authentication errors reported for the account (sign-in,
  sender or message stage) stop the run so the mailbox is not locked; a refusal
  of one recipient (an over-quota or disabled mailbox, an unknown user) only
  fails that recipient. 10 connection failures in a row stop the run too.
- Policy blocks (`5.7.x`: sender reputation, SPF, DKIM or DMARC, content) stop
  the run when your mail server reports them for the sender or the message, or
  when three recipient domains refuse on policy and none accepts in between. Fix
  the cause, then resume the campaign.
- A full mailbox (`4.2.2`) is retried after the rest of the list, 30 minutes and
  then 2 hours later. The campaign stays open while it waits; stop it to give up
  on those addresses, which a resume tries again.
- **Unconfirmed sends.** The SMTP socket timeout is 120 s. If the connection
  drops or times out after the message body was sent and before the server
  replied, the server may have accepted it, so Mailroom does not retry it: the
  address is logged as `uncertain`, shown as *unconfirmed* in the run summary
  (CLI exit code 1), and skipped on every resume of that campaign. Check your
  Sent folder, then mail it again with a new campaign name if it never went
  out. Mailroom records each SMTP attempt in `sent.jsonl.pending` before sending.
  If it cannot record the outcome, it holds the recipient as unconfirmed on
  resume. Keep this file alongside the send log when moving or restoring state.
- `Ctrl+C` (SIGINT) or SIGTERM during a campaign, in the CLI and in the
  browser server alike, finishes and logs the message in flight, starts no
  more, prints how many recipients were not attempted and how to resume, and
  exits non-zero (130 for SIGINT, 143 for SIGTERM). An idle server exits 0. A
  second signal exits immediately. A message still in flight is held as
  unconfirmed on resume. The server waits up to 8 s
  for the message in flight, so keep your supervisor's stop timeout above that
  (Docker's default 10 s is enough).
- A scheduled send interrupted by a shutdown goes back to `pending` and
  resumes on the next start, skipping whoever was already mailed, however
  long the campaign has been running (it is flagged `interrupted`, which the
  grace window does not apply to). An entry left `sending` by a crash gets the
  same treatment at startup. Only an entry that never started and is more than
  the grace window late is parked as `missed`; **Run now** sends it.
  Pressing Stop on a running scheduled send marks it `cancelled`.
- Every outcome is appended to `logs/sent.jsonl`; that log is the resume state.
  If it cannot be written the run stops rather than mail people it cannot record.
- **Log rotation**: when `sent.jsonl` reaches `SEND_LOG_MAX_BYTES` it is renamed
  to `sent.jsonl.1` (older archives shift to `.2`, `.3`, ...) and the oldest
  beyond `SEND_LOG_KEEP` is deleted. Resume and the campaign list read the live
  file and every archive, so nothing is lost until an archive is deleted; a send
  older than the kept history is no longer skipped on a re-run, so raise
  `SEND_LOG_KEEP` if you resume very old campaigns. `schedule.json` is bounded
  separately (finished entries are dropped after 60 days; missed ones stay until
  you send, reschedule or discard them).
- A scheduled send fixes its recipients and subject when it is scheduled, and
  stores a SHA-256 of the template and of the images it uses too. If either has
  changed by the time it fires, the entry fails with *Template changed since
  scheduling* or *Images changed since scheduling* (shown on the Schedule page)
  and nothing is sent; schedule it again after checking them. An entry from an
  older version that did not record its recipient lists fails as well, even if it
  was interrupted halfway: review it on the Send page and send or schedule it
  again under the same campaign name to skip people already mailed.
- A CSV with an unclosed quote is rejected (`Unclosed quote starting on line
  N`) instead of silently dropping every row after it. Lists Mailroom saves
  from the paste box prefix any name, company or address that starts with `=`,
  `+`, `-` or `@` with an apostrophe so a spreadsheet does not run it as a
  formula; the apostrophe is removed when the list is read back.
- A subject line is not HTML: `&` and apostrophes reach the recipient as typed,
  while the body is escaped so a name cannot break the markup.

## Operating a single-team instance

Run one Mailroom server per state directory under your service manager. For a
native install, set `MAILROOM_STATE_DIR` in the service environment to a
directory owned by its service user. Mailroom seeds bundled templates on first
start and preserves existing templates. Compose persists equivalent state in its
config volume and the `data/`, `templates/` and `logs/` mounts.

- Run `mailroom --doctor` with the service environment before starting. It
  checks startup configuration and storage, prepares missing directories and
  reports whether SMTP settings are present. It does not open a port or contact
  SMTP. Verify SMTP credentials in **Settings** after startup.
- Monitor `/api/ready` for storage and scheduler readiness. Check a real
  delivery to a mailbox your team controls before the first campaign.
- Stop the GUI and any CLI sends before copying state. Back up the entire
  `MAILROOM_STATE_DIR` or all four Compose mounts together. Include any
  separately configured paths and secret-manager entries. Protect backups as
  you would SMTP credentials and your recipient lists.
- Restore into a fresh directory with the same service owner. Keep the
  suppression list, send log and archives, `sent.jsonl.pending`, schedule and
  unsubscribe signing key together. Run `mailroom --doctor`, then start with
  `MAILROOM_PAUSE_SCHEDULER=1` in the service or Compose environment. Check
  that `/api/ready` reports `ready: true` and `schedulerPaused: true`, and
  verify campaigns and suppression totals. Review the Schedule page before
  removing the setting and restarting. Due campaigns within the grace window
  and interrupted campaigns can resume automatically after that restart.
- To move from a checkout to an external state directory, stop Mailroom and
  copy the existing `data/`, `templates/` and `logs/` folders into it. A new
  state directory gets only the bundled example templates, and the first start
  prints a reminder if the install folder has others. Point
  `MAILROOM_CONFIG` at the existing settings file, or copy it securely to
  `config.env` in the new directory. Keep the old state until the new instance
  has passed verification.

## Files

```
bin/mailroom.mjs        launcher (port, host, browser)
compose.yml             Docker Compose service definition with /api/ready healthcheck
scripts/                dev tooling (check-syntax.mjs, used by npm run check)
src/gui.mjs             HTTP/HTTPS server, auth, /api/health, /api/ready, /unsubscribe
src/send.mjs            command-line front end
src/lib/auth.mjs        scrypt password hashing/verification, session cookies, bounded login limiter
src/lib/config.mjs      settings file (read/write, 0600)
src/lib/core.mjs        public surface of the sending engine (re-exports src/lib/engine/)
src/lib/engine/         CSV, render, text part, cid: images, SMTP, send log, lock, suppression, rate ceilings, send loop
src/lib/dns.mjs         MX, SPF, DMARC and DKIM pre-flight checks via node:dns/promises
src/lib/errors.mjs      typed HTTP error helpers and safe error formatting
src/lib/mailer.mjs      SMTP rules (TLS, From, app-password cleanup), unsubscribe/Message-ID headers & token rotation
src/routes/             modular HTTP/SSE handlers (bounces, campaigns, recipients, schedule, send, settings, suppression, templates)
public/                 the browser UI (HTML, styles, and modular ES scripts in public/js/)
templates/              your HTML templates + image folders; only example-* ship in the package and image
data/                   recipient CSVs, suppressed.csv (data/recipients.example.csv tracked)
logs/                   send log (sent.jsonl) and schedule queue (schedule.json)
test/                   node:test suite (npm test)
```

Settings resolve in this order: `MAILROOM_CONFIG` →
`$MAILROOM_STATE_DIR/config.env` when a state directory is set → an existing
`./.env` in the working directory → `~/.mailroom/config.env`. Real environment variables always win, so Docker can
override the file.

Supported SMTP environment variables:
`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER` (or `GMAIL_USER`), `SMTP_PASS` (or `GMAIL_PASS`), `EMAIL_FROM` (or `SMTP_FROM`), `SMTP_SECURE`, `SMTP_ALLOW_SELF_SIGNED`. Compliance variables are listed under
[Deliverability and compliance](#deliverability-and-compliance).

## Security notes

- Binds to `127.0.0.1` by default. A non-loopback bind requires
  `MAILROOM_PASSWORD_HASH` or `MAILROOM_PASSWORD` along with either `MAILROOM_TLS_CERT` + `MAILROOM_TLS_KEY`
  or an explicit `MAILROOM_ALLOW_INSECURE=1` for a trusted TLS proxy; otherwise
  startup is refused before the port opens.
- Passwords are never compared in plaintext: each account is checked against its
  salted scrypt hash in `users.json` with a constant-time comparison (an unknown
  username costs the same time as a wrong password), and login attempts are throttled: 8 failures a
  minute per client address, and 60 across all addresses (during which even a
  correct password waits). Behind a reverse proxy, set `MAILROOM_TRUST_PROXY=1`
  so the per-client limit sees the real address instead of the proxy's.
- The session cookie is `HttpOnly`, `SameSite=Strict` and `Secure` whenever the
  browser connected over HTTPS (Mailroom's own TLS, or a trusted proxy with
  `MAILROOM_TRUST_PROXY=1`); on loopback HTTP it omits `Secure` so local use
  still works. Sessions expire after `MAILROOM_SESSION_TTL_SECONDS`, logging out
  destroys the session on the server, and logging in again retires the old one.
- Every response sends a Content-Security-Policy (scripts and connections only
  from Mailroom itself, no framing, no plugins), `X-Frame-Options`, a
  `Referrer-Policy`, cross-origin isolation headers and, over HTTPS, HSTS. The
  policy is `same-origin` on the public unsubscribe, signup and confirmation
  pages, so their forms can post back, and `no-referrer` everywhere else. The
  message preview is a sandboxed frame with no script access.
- Requests must carry a loopback `Host` header (or one configured in
  `GUI_ALLOWED_HOSTS`), which stops DNS-rebinding pages from driving the server.
- A request whose `Origin` is not the page's own host is refused, and so is any
  state-changing request the browser labels `Sec-Fetch-Site: cross-site` or
  `same-site`, so another website cannot POST a send here and spend the stored
  SMTP credentials.
- `data/` is ignored by git in full (except `data/recipients.example.csv`):
  pasted lists and saved CSVs are personal data and should never be committed.
- Only files inside `data/` and `templates/` can be selected.
- The settings file is written atomically with mode `0600`; passwords are never
  returned by the API.
- Sessions are in-memory: restarting the server signs everyone out.

## Tests

```bash
npm test            # node:test suite: parsing, rendering, resume, retries, scheduling, shutdown, log rotation, config validation, suppression, DNS, webhooks, headers, rate ceilings, CLI, API, template studio, auth, TLS, UI guards
npm run check       # parse every JS file in bin/, src/ and public/ without running it
npm run typecheck   # TypeScript checkJs strict validation across the codebase
npm run lint        # ESLint check across all source and test files
```

GitHub Actions runs syntax checks, type checking, lint, a runtime dependency
audit and tests on Node 22 and 24. The Node 24 job also checks a clean npm
package install, validates the Compose configuration and starts the service to
verify readiness.

The API tests boot the real server against an in-process SMTP sink, so no mail
leaves the machine.

## Limitations

- Delivery is via SMTP submission: your provider's daily caps and reputation
  apply, and "sent" means the server accepted it, not that it reached an inbox.
- Mailroom does not poll mailboxes directly; late bounces or complaints arriving
  only by email require your provider or webhook forwarder to call
  `POST /api/webhooks/bounces` (or manual suppression).
- The Mailroom process runs the scheduler. On startup it sends campaigns
  still within the grace window and marks older pending campaigns as missed
  for manual review. Interrupted campaigns resume separately. Use `systemd`,
  a Docker restart policy, or `launchd` to keep the process running.
- HTTP one-click unsubscribes work automatically when `MAILROOM_PUBLIC_URL` is
  configured, and bounce/complaint webhooks update `data/suppressed.csv` via
  `POST /api/webhooks/bounces`; `mailto:` opt-outs must still be added manually.
  For large, multi-tenant, or dedicated bulk IP setups, use an ESP.
- Templates are edited in the **Visual editor** (blocks) or as raw HTML with
  inline `cid:` images (PNG, JPG, GIF, or WEBP up to 5 MB) in the Compose
  **Template studio** tab; there is no freeform drag-and-drop canvas, and
  bundled templates are read-only (duplicate one to edit a copy).
