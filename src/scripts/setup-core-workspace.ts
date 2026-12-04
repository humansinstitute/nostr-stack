import { config } from '../config';
import { closeDb } from '../db';
import { createCoreWorkspace } from '../services/core-workspaces';

// Installer-only bootstrap from the explicitly configured administrator.
// Creates shared authority without registering or approving an application.
const owner = process.env.ADMIN_NPUB;
if (!owner || owner !== process.env.FD_PG_CREATOR_NPUB) throw new Error('Configured administrator must equal workspace creator');
try {
  const result = await createCoreWorkspace(owner, config.service.npub, {
    workspace_id: process.argv[2],
    name: process.env.FD_PG_WORKSPACE_NAME || 'My workspace',
    description: process.env.FD_PG_WORKSPACE_DESCRIPTION || '',
  });
  console.log(JSON.stringify({ workspace_id: result.workspace.workspace_id, replayed: result.replayed }));
} finally {
  await closeDb();
}
