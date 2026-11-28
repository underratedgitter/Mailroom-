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
public certificate trust, or delivery beyond the local SMTP inbox. Browser
verification covered Chrome only.
