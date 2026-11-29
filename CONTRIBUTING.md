# Contributing to Mailroom

Use Node.js 24 and npm for development. From a fresh checkout, install the
locked dependencies and run the project checks.

```bash
npm ci
npm run check
npm run typecheck
npm run lint
npm test
docker build -t mailroom-dev .
```

For browser changes, run the Firefox and WebKit smoke test against the local
SMTP sink. On Linux, add `--with-deps` if system dependencies are missing.

```bash
npx playwright install --no-remove firefox webkit
npm run test:browser
```

Keep changes focused and test behavior through the CLI, browser, or HTTP API.
For a bug fix, start with a failing regression test. Use the local SMTP sink
and synthetic `example.test` addresses for mail tests. Keep mailbox credentials,
recipient lists, and delivery logs out of issues, screenshots, and commits.

Describe the problem, change, and verification in the pull request. Report
security issues privately using the instructions in [SECURITY.md](SECURITY.md).
