#!/usr/bin/env python3
"""Refresh the explicit workspace snapshot; never read signing keys or restart services."""
import datetime
import json
import os
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parent
# Explicit operator binding; never infer a production workspace from examples.
def required(name):
    value = os.environ.get(name)
    if not value:
        raise RuntimeError('Explicit ' + name + ' required')
    return value


def main():
    WORKSPACE = required('GRASP_WORKSPACE_ID')
    APP = required('GRASP_APP_NPUB')
    OWNER = required('GRASP_OWNER_NPUB')
    SERVICE = required('GRASP_WORKSPACE_SERVICE_NPUB')
    origin = required('GRASP_TOWER_ORIGIN')
    evidence = ROOT.parent.parent / 'tmp/docs/handoffs/grasp-membership.json'
    subprocess.run(['git', 'check-ignore', '--quiet', str(evidence)], cwd=ROOT, check=True)
    if subprocess.check_output(['git', 'ls-files', '--', str(evidence)], cwd=ROOT).strip():
        raise RuntimeError('Membership evidence must be untracked')
    command = ['bun', 'clis/wingman.ts', 'flightdeck', 'members', 'list',
               '--tower-url', origin, '--app-npub', APP,
               '--workspace', WORKSPACE, '--bot-crypto', '--json']
    result = json.loads(subprocess.check_output(command,
        cwd=os.environ.get('AUTOPILOT_REPO', str(Path.home() / 'code/wm/autopilot')), timeout=30))
    identity = result['identity']
    expected = {'workspace_id': WORKSPACE, 'app_npub': APP,
                'workspace_owner_npub': OWNER, 'workspace_service_npub': SERVICE}
    if any(identity.get(k) != v for k, v in expected.items()):
        raise RuntimeError('Workspace binding changed; snapshot was not updated')
    if result.get('next_cursor') or result.get('has_more'):
        raise RuntimeError('Incomplete member page; snapshot was not updated')
    members = sorted({entry['actor']['npub'] for entry in result['members']})
    if not members or OWNER not in members or any(
        not re.fullmatch(r'npub1[023456789acdefghjklmnpqrstuvwxyz]{58}', m) for m in members
    ):
        raise RuntimeError('Invalid member list; snapshot was not updated')
    env_path = ROOT / 'local.env'
    # This file contains only PoC public routing and npubs, never credentials.
    lines = env_path.read_text().splitlines()
    if sum(line.startswith('GRASP_PRIVATE_MEMBERS=') for line in lines) != 1:
        raise RuntimeError('Expected exactly one GRASP_PRIVATE_MEMBERS setting')
    updated = '\n'.join('GRASP_PRIVATE_MEMBERS=' + ','.join(members)
        if line.startswith('GRASP_PRIVATE_MEMBERS=') else line for line in lines) + '\n'
    result['captured_at'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    temporary = env_path.with_suffix('.env.tmp')
    temporary.write_text(updated)
    os.chmod(temporary, 0o600)
    temporary.replace(env_path)
    evidence.parent.mkdir(parents=True, exist_ok=True)
    evidence.write_text(json.dumps(result, indent=2) + '\n')
    os.chmod(evidence, 0o600)
    print(f'Snapshotted {len(members)} members; service is unchanged until the documented recreation.')

if __name__ == '__main__':
    main()
