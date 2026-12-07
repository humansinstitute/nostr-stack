#!/usr/bin/env python3
"""Scan tracked working bytes; emit category/path/line only, never matched text."""
import os
from pathlib import Path
import re
import subprocess
import sys

PATTERNS = {
    'nostr-secret': rb'nsec1[023456789acdefghjklmnpqrstuvwxyz]{20,}',
    'private-key': rb'BEGIN (?:[A-Z ]+ )?PRIVATE KEY',
    'credential-url': rb'https?://[^/@\s]+:[^/@\s]+@',
    'personal-path': rb'/(?:Users|home)/[^/\s]+',
    'provider-token': rb'(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,}|AKIA[A-Z0-9]{16}|sk_live_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{20,})',
}
EMAIL = re.compile(rb'[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})')
SAFE_EMAIL = re.compile(rb'(?:example\.(?:com|org|net|invalid|test)|users\.noreply\.github\.com)$', re.I)
FORBIDDEN = re.compile(r'(^|/)(?:\.mcp\.json|ecosystem\.config\.(?:cjs|js)|.*\.pm2\.json)$')


def scan(data):
    for label, pattern in PATTERNS.items():
        for match in re.finditer(pattern, data):
            yield label, data[:match.start()].count(b'\n') + 1
    for match in EMAIL.finditer(data):
        if not SAFE_EMAIL.fullmatch(match[1]):
            yield 'non-placeholder-email', data[:match.start()].count(b'\n') + 1


def main():
    paths = subprocess.check_output(['git', 'ls-files', '-z']).split(b'\0')
    denylist = Path(os.environ.get('PUBLIC_SOURCE_DENYLIST', '.public-source-denylist'))
    markers = [x for x in denylist.read_bytes().splitlines() if x and not x.startswith(b'#')] if denylist.exists() else []
    failed = False
    for raw in paths:
        if not raw:
            continue
        path = Path(os.fsdecode(raw))
        if not path.is_file():
            continue
        data = path.read_bytes()
        hits = set(scan(data))
        if (FORBIDDEN.search(path.as_posix())
                or (path.name.startswith('.env') and not path.name.endswith('.example'))
                or re.search(r'(^|/)(?:tmp|docs/handoffs)/|\.(?:log|sqlite3?|dump|backup)$', path.as_posix())
                or re.fullmatch(r'nstack-.*-setup\.txt', path.name)):
            hits.add(('generated-process-state', 0))
        if any(x in data for x in markers):
            hits.add(('local-denylist', 0))
        for label, line in sorted(hits):
            print(f'{label}: {ascii(str(path))}:{line}', file=sys.stderr)
            failed = True
    return int(failed)


if __name__ == '__main__':
    sys.exit(main())
