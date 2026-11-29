# Changelog

## 2.1.0 (2026-11-29)

- Immediate campaigns require a fresh one-use review of the draft, sender and eligible recipients.
- Delivery refreshes send history under the lock and stops when suppression storage is unreadable.
- Paused startup lets operators inspect restored queues before scheduled delivery resumes.
- Bounce webhooks suppress confirmed permanent failures and complaints. Transient and unknown events are counted separately.
- SMTP settings focus invalid fields. Test messages report SMTP acceptance so operators know to check the receiving mailbox.
- The release includes MIT licensing, vulnerability reporting guidance and Compose configuration validation in CI.
