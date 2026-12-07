# Security

Do not put vulnerabilities, credentials, customer data or private deployment
information in public issues, pull requests, commits or CI logs.

## Report privately

Use [GitHub private vulnerability reporting](https://github.com/humansinstitute/nostr-stack/security/advisories/new)
for this repository. Sign in to GitHub and submit a private report with affected
versions, reproduction steps, impact and redacted supporting evidence. Do not
include usable credentials or customer records. The repository API confirmed
private reporting enabled on 2026-12-07; this route was verified without submitting
a test vulnerability. No response-time guarantee is established.

If the private form becomes unavailable, keep evidence private and ask maintainers
to restore reporting without putting sensitive details in a public issue.

## Support and prevention

Published launcher builds are experimental prereleases. There is no promised
security maintenance window or supported-version matrix. Review the
[platform status](docs/status.md) before deployment.

Run `bun run privacy:check` before publishing. It checks tracked files and available
Git history with redacted output. Keep local denylist markers and audit evidence
ignored. Checks cannot validate credential revocation, private forks, external
logs, remote artifacts or every form of personal data. Discovery of a committed
secret requires private maintainer review for revocation and history response;
removing it from the current tree does not remove historical exposure.
