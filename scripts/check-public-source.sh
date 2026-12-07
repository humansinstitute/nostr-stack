#!/bin/sh
set -eu
# Required: do not silently downgrade the publication gate on another machine.
command -v gitleaks >/dev/null 2>&1 || { echo 'Install Gitleaks 8.30.x before privacy:check' >&2; exit 1; }
python3 scripts/check-public-files.py
# Suppress scanner findings on stdout: even file names/commit messages can be private.
# Detailed audit evidence belongs only in verified ignored storage, with redaction.
if ! gitleaks git --log-opts="--all --full-history -p" --redact=100 --no-banner --log-level error . >/dev/null 2>&1; then
  echo 'History secret scan failed; review privately with redaction enabled' >&2
  exit 1
fi
if ! git diff --cached --quiet; then
  if ! gitleaks git --staged --redact=100 --no-banner --log-level error . >/dev/null 2>&1; then
    echo 'Staged secret scan failed; review privately with redaction enabled' >&2
    exit 1
  fi
fi
bun test ./tests/deployment-security.test.ts >/dev/null
printf '%s\n' 'public-source check passed'
