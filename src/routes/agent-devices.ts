import { Hono, type Context } from 'hono';
import { requireNip98AuthResolved, verifyStrictNip98Mutation } from '../auth';
import { resolveWsKeyNpub } from '../services/user-workspace-keys';
import {
  AgentDeviceError, attestAgentDevice, createAgentDeviceChallenge, listAgentDevices, registerAgentDevice,
  revokeAgentDevice, selfAgentDevice, transferAgentDevice,
} from '../services/agent-devices';

/**
 * Agent-to-device registration and explicit transfer (docs/contract/agent-devices-v1.md).
 * Mounted under /api/v4/flightdeck-pg. Records which device hosts an agent; grants nothing.
 */
export const agentDevicesRouter = new Hono();
const BASE = '/workspaces/:workspaceId/agent-devices';

function errorResponse(c: Context, error: unknown) {
  if (error instanceof AgentDeviceError) {
    return c.json({ error: error.code, code: error.code, message: error.message, ...(error.fields ? { fields: error.fields } : {}) }, error.status);
  }
  console.error('[agent-devices] request failed:', error instanceof Error ? error.message : String(error));
  return c.json({ error: 'internal_error', code: 'internal_error', message: 'Agent device request failed' }, 500);
}

/** Mutations bind the exact URL, method and body bytes with a fresh payload-tagged NIP-98 event. */
async function mutation(c: Context) {
  const rawBody = await c.req.text();
  const verified = await verifyStrictNip98Mutation(c.req.header('authorization') ?? null, c.req.raw, rawBody);
  if (!verified.ok) return { response: c.json({ error: 'nip98 auth required', code: verified.reasonCode }, 401) };
  let body: unknown;
  try { body = rawBody ? JSON.parse(rawBody) : {}; } catch { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { response: c.json({ error: 'validation_error', code: 'validation_error', message: 'Body must be a JSON object' }, 400) };
  }
  return { userNpub: verified.userNpub, body: body as Record<string, unknown> };
}

/** Device and agent proofs of identity must come from the key itself, never a delegated user workspace key. */
async function directSigner(c: Context) {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  if (auth.signerNpub !== auth.userNpub || await resolveWsKeyNpub(auth.signerNpub)) {
    return { signerNpub: auth.signerNpub, userNpub: '' };
  }
  return auth;
}

agentDevicesRouter.post(`${BASE}/challenge`, async (c) => {
  try {
    const request = await mutation(c); if ('response' in request) return request.response;
    if (Object.keys(request.body).length) throw new AgentDeviceError(400, 'validation_error', 'Body must be {}');
    return c.json(await createAgentDeviceChallenge(c.req.param('workspaceId'), request.userNpub), 201);
  } catch (error) { return errorResponse(c, error); }
});

agentDevicesRouter.post(BASE, async (c) => {
  try {
    const request = await mutation(c); if ('response' in request) return request.response;
    return c.json(await registerAgentDevice(c.req.param('workspaceId'), request.userNpub, request.body), 201);
  } catch (error) { return errorResponse(c, error); }
});

agentDevicesRouter.post(`${BASE}/:registrationId/transfer`, async (c) => {
  try {
    const request = await mutation(c); if ('response' in request) return request.response;
    return c.json(await transferAgentDevice(c.req.param('workspaceId'), c.req.param('registrationId'), request.userNpub, request.body), 201);
  } catch (error) { return errorResponse(c, error); }
});

agentDevicesRouter.post(`${BASE}/:registrationId/revoke`, async (c) => {
  try {
    const request = await mutation(c); if ('response' in request) return request.response;
    return c.json(await revokeAgentDevice(c.req.param('workspaceId'), c.req.param('registrationId'), request.userNpub, request.body));
  } catch (error) { return errorResponse(c, error); }
});

agentDevicesRouter.get(`${BASE}/attest`, async (c) => {
  try {
    const auth = await directSigner(c); if (auth instanceof Response) return auth;
    return c.json(await attestAgentDevice(c.req.param('workspaceId'), auth, c.req.query('agent_npub')));
  } catch (error) { return errorResponse(c, error); }
});

agentDevicesRouter.get(`${BASE}/self`, async (c) => {
  try {
    const auth = await directSigner(c); if (auth instanceof Response) return auth;
    return c.json(await selfAgentDevice(c.req.param('workspaceId'), auth));
  } catch (error) { return errorResponse(c, error); }
});

agentDevicesRouter.get(BASE, async (c) => {
  try {
    const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth;
    const includeRevoked = c.req.query('include_revoked');
    if (includeRevoked !== undefined && includeRevoked !== 'true' && includeRevoked !== 'false') {
      throw new AgentDeviceError(400, 'validation_error', 'include_revoked must be true or false');
    }
    return c.json(await listAgentDevices(c.req.param('workspaceId'), auth.userNpub,
      { agentNpub: c.req.query('agent_npub'), includeRevoked: includeRevoked === 'true' }));
  } catch (error) { return errorResponse(c, error); }
});
