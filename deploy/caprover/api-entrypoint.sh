#!/bin/sh
set -eu
# Fixed initialization of this replica's private named volume only. Never mount an old installation.
mkdir -p /run/nstack
chown -hR 1000:1000 /run/nstack
chmod 0700 /run/nstack
find /run/nstack -type f -exec chmod 0600 {} +
exec /usr/sbin/runuser -u bun -- bun /app/src/installation/caprover-runtime.ts
