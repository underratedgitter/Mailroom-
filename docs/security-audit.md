# Mailroom release security review

The review covered the changes from merge base `e5a930f` through release
hygiene commit `823456b` and the surrounding controls they rely on. Evidence
came from source inspection, the local SMTP and Chrome run, and defensive
regression checks. The review excluded live provider and proxy deployments,
exploit proof-of-concept development, and secret files.

## Finding

**MR-01 · Low (CVSS 3.1 2.2) · Confirmed by regression test**
`src/lib/mailer.mjs:183` and `src/lib/mailer.mjs:196`

The two unsubscribe URL settings accepted embedded credentials. If an
administrator accidentally configured such a URL, the generated message could
disclose those credentials to its recipients. The regression test supplies
synthetic settings to the shared validator and expects a field-specific error.
Before the fix it returned `null`. Both URL validators now reject credentials
and the test passes.

Vector `CVSS:3.1/AV:N/AC:H/PR:H/UI:N/S:U/C:L/I:N/A:N`.

## Controls reviewed

| Area | Evidence |
| --- | --- |
| Access control and authentication | Session and host checks gate administrative routes. Passwords use scrypt and the session cookie is HttpOnly and SameSite=Strict. The local Chrome run used authenticated admin routes. See `src/gui.mjs:223` and `src/gui.mjs:513`. |
| Campaign approval | The server stores a bounded review set, consumes each review before dispatch, checks the revision and delay, and applies a ten-minute expiry. Existing tests exercise draft and recipient changes. A completed send rejected replay in the local run. Expiry was reviewed in source. See `src/routes/recipients.mjs:186` and `src/routes/send.mjs:263`. |
| Webhooks and unsubscribe | Bounce authentication checks configured bearer or HMAC credentials, and uses constant-time comparisons. The local run exercised authenticated bounce suppression and the signed one-click unsubscribe. See `src/routes/bounces.mjs:19` and `src/lib/mailer.mjs:25`. |
| Injection and XSS | The review covered merge-value escaping, structured SMTP addresses, CSV export handling, CSP, and the sandboxed message preview. See `src/lib/core.mjs:316`, `src/gui.mjs:248`, and `public/index.html:315`. |
| CSRF and SSRF | Administrative browser writes pass same-origin checks. Network operations inspected were administrative SMTP configuration and DNS lookups. A production proxy and private-network egress controls were outside the local run. See `src/gui.mjs:263` and `src/routes/settings.mjs`. |
| Secrets and paths | Settings use a redacted response and the writable configuration is created with mode 0600. Template and upload routes use contained paths, realpath checks and file type checks. Existing tests cover template and recipient file boundaries. See `src/routes/settings.mjs:133`, `src/lib/config.mjs:141`, and `src/routes/templates.mjs:32`. |
| Dependencies | Both `npm audit --json` and `npm audit --omit=dev --json` completed with zero reported advisories. The results reflect the registry at the time of the review. |
