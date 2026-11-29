# Mailroom release verification

## Local SMTP and browser

The checks ran against a disposable state directory, a loopback HTTPS Mailroom
instance with a test certificate, Mailpit 1.34.0 as an independent SMTP server,
and Google Chrome through Playwright. All addresses used the reserved
`example.test` domain.

| Flow | Observed result |
| --- | --- |
| SMTP settings | An invalid port reopened its collapsed section, highlighted and focused Port, and cleared the error after editing. The corrected connection reached Mailpit. |
| Template studio | Arrow Right opened the studio tab. Editing and saving changed the stored HTML. |
| Test and overview | Mailpit captured the test message. The Send view reported SMTP acceptance and the Overview checklist reflected the current draft's test. |
| Bounce webhook | An authenticated hard bounce submitted without an admin cookie added the address to suppression. The review showed one eligible and one held recipient. Mailpit received no message for the held address. |
| Immediate send | Confirming the browser review started the send and Mailpit captured the eligible message. Replaying the same request after the send completed returned HTTP 409. |
| Unsubscribe | The captured message contained the RFC 8058 one-click header and a signed HTTPS unsubscribe URL. The public confirmation page opened and the one-click POST added the address to suppression. |
| Scheduled send | A due campaign reached Mailpit and its schedule status became `sent`. |
| Restore | Paused startup kept the queue bytes intact and blocked Run now with HTTP 409. No restored mail arrived while paused. Restarting with the pause removed delivered the due campaign. |

No Mailroom defect was reproduced in these flows. The first Mailpit launch
attempts returned `bad CPU type in executable` and
`Error: unknown flag: --version`. The successful run used the checksum-verified
amd64 archive and the `version` subcommand. Initial browser assertions also
timed out on a port field that the test itself had collapsed, read the studio
before its load finished, and assumed the review count and label rendered on the
same line. Adjusting the harness resolved these failures without product changes.

The run did not exercise external SMTP authentication, provider STARTTLS,
public certificate trust, or delivery beyond the local SMTP inbox.

## Firefox and WebKit smoke test

On 2026-11-29, Playwright 1.65.1 ran the smoke test on macOS 26.7.3 against
Mailroom on loopback HTTP with disposable state and the repository's SMTP sink.
Both Firefox 159.0 and WebKit 27.2 passed. Each browser rendered a personalized
preview, added a suppression, queued a future campaign, sent a test message,
and completed a reviewed immediate send. The sink captured exactly the two
expected messages and none for the suppressed address. All addresses used
`example.test`.

```bash
npm ci
npx playwright install --no-remove firefox webkit
npm run test:browser
```

On Linux, add `--with-deps` to the install command if the browser system
dependencies are missing.

## Manual release checks

### Real SMTP provider with authentication and STARTTLS

**Status:** pending, not run.

1. Start a disposable Mailroom instance with an empty `MAILROOM_STATE_DIR` and
   keep it on loopback. Use a dedicated test mailbox you control as both sender
   and recipient.
2. In Settings, enter the provider's authenticated SMTP submission host and
   STARTTLS port (usually 587), the username and password or app password, and
   the provider-approved From address. Select **STARTTLS**. Mailroom requires
   the TLS upgrade for non-loopback SMTP in this mode.
3. Check the connection, save the settings, and compose a message with a unique
   subject. Under Send, use **Send test** once to your dedicated test mailbox.
4. Verify that Mailroom reports SMTP acceptance and that the message appears in
   the mailbox with the expected sender and subject. Record the date, provider,
   port, and outcome. Keep credentials and message contents out of the record.

### Reverse proxy with TLS

**Status:** pending, not run.

1. Start a disposable Mailroom instance on loopback with a password hash and
   `MAILROOM_TRUST_PROXY=1`. Use a proxy with a certificate trusted by the test
   client and set the upstream to Mailroom's loopback HTTP port. If the proxy is
   in another container, keep the upstream on a private network and set
   `MAILROOM_ALLOW_INSECURE=1` for that hop.
2. Configure the proxy to overwrite the forwarded scheme, host, and client IP
   headers with trusted values. Open the public HTTPS URL and check that the
   certificate is trusted for the hostname. If HTTP is enabled at the edge,
   confirm that it redirects to HTTPS.
3. Sign in and open Settings. In browser developer tools, verify the session
   cookie has `Secure`, `HttpOnly`, and `SameSite=Strict` and the HTTPS response
   includes `Strict-Transport-Security`. Check that `/api/ready` returns HTTP 200
   through the proxy and that the upstream port is unreachable from outside its
   private network. Sign out and verify a protected page requires sign-in again.
4. Record the date, proxy type, certificate trust, and results. Keep cookie
   values and credentials out of the record.

## Keyboard and narrow screens

Chrome rendered all seven primary views at 320, 375, and 1280 CSS pixels
without page-level or main-content horizontal overflow. At 320 × 640 the
send review fit within the viewport. The keyboard activated the skip link, which
moved focus to the main landmark, and primary navigation moved focus to the
new view heading. The focused skip link displayed an outline. The send review
focused its confirmation checkbox, left the action disabled until confirmation,
and returned focus to the trigger when dismissed with Escape.

The Port field was reachable by its accessible name. An invalid value moved
focus to the field, marked it invalid and displayed the inline error. The empty
campaign history and schedule states were visible. No UI defect was reproduced
in these scenarios. The first keyboard run reused a page whose focus had
already moved and received `Check connection` instead of `Skip to content`.
Using a fresh page for the first-Tab check resolved the harness failure.
Screen readers and browsers other than Chrome were outside this pass.

## Scheduled sends across downtime

Both campaigns became due with the Mailroom process stopped. After restart
with a three-second grace window, Mailpit captured the recent campaign and
Mailroom marked it `sent`. The older campaign became `missed` and Mailpit
received no message for it. An initial harness run reused a signed-out session
and received HTTP 401 (`Sign in required`). Signing in on each restart resolved
that test setup error.

With a zero grace window, the original code marked a campaign due while the
process was running as `missed` and returned `The server was not running at the
scheduled time`. The automated regression reproduced two missed sends. The
scheduler now calculates the grace cutoff once per startup. The automated
regression passed, and a repeat of the real SMTP run verified that the online
campaign was delivered with zero grace, alongside the same restart behavior.

## Docker Compose

Docker Engine 29.8.0 and Compose 5.5.1 validated the configuration and built
and started a separate project from a clean copy of the release files. Compose
reported the container healthy. From the host, both `/api/health` and
`/api/ready` returned HTTP 200. Readiness reported templates, logs, storage,
and the scheduler healthy. The smoke-test container was stopped afterward.

The initial engine check returned `connect: no such file or directory` for the
Docker Desktop socket. Opening Docker Desktop brought the socket online. An
initial config check also rejected the generated project name because it
contained uppercase characters. A lowercase test project name passed.
