// Harness HTTP-layer fault injection for the failure scenarios (labelled as injection in evidence, never
// as UI actions). Applied with Playwright context.route on the client's own traffic only.
import type { BrowserContext, Route } from 'playwright';
import { fetchAllowedDirect, upstreamErrorCode, type DirectResponse } from './direct-transport';
import { alterUuidFirstHex } from './route-retention';

export const TAMPER_VARIANTS = ['ciphertext', 'author', 'route', 'metadata'] as const;
export type TamperVariant = typeof TAMPER_VARIANTS[number];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function isE1Row(value: Json): value is { [key: string]: Json } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const metadata = value.metadata;
  return !!metadata && typeof metadata === 'object' && !Array.isArray(metadata) && !!(metadata as { [key: string]: Json }).e1;
}

function flip(text: string): string {
  // Change one character in the middle of a base64url/hex string, keeping its alphabet and length.
  const i = Math.floor(text.length / 2);
  const c = text[i]!;
  return `${text.slice(0, i)}${c === 'A' ? 'B' : c === '0' ? '1' : /[a-z]/.test(c) ? 'A' : '0'}${text.slice(i + 1)}`;
}

/**
 * Pure: tampers the first E1 row found anywhere in a pulled JSON body. Returns the record id that was
 * tampered (or null when the body has no E1 row). The rest of the body is untouched.
 */
export function tamperFirstE1Row(body: unknown, variant: TamperVariant, otherAuthorHex: string): { body: unknown; recordId: string | null } {
  let recordId: string | null = null;
  const visit = (value: Json): Json => {
    if (recordId !== null) return value;
    if (isE1Row(value)) {
      const row = structuredClone(value) as { [key: string]: any };
      recordId = typeof row.id === 'string' ? row.id : typeof row.record_id === 'string' ? row.record_id : 'unknown';
      const e1 = row.metadata.e1;
      if (variant === 'ciphertext' && typeof e1.container_b64url === 'string') e1.container_b64url = flip(e1.container_b64url);
      else if (variant === 'author' && e1.m_event && typeof e1.m_event === 'object') e1.m_event.pubkey = otherAuthorHex;
      // H58: a VALID UUID differing only in its first hex digit (flip() hit the hyphen at index 18 and produced a malformed id).
      else if (variant === 'route') { if (typeof row.channel_id === 'string') row.channel_id = alterUuidFirstHex(row.channel_id); if (typeof row.workspace_id === 'string') row.workspace_id = alterUuidFirstHex(row.workspace_id); }
      else if (variant === 'metadata') delete row.metadata.e1;
      else recordId = null; // nothing to tamper for this shape
      return row;
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as { [key: string]: Json }).map(([k, v]) => [k, visit(v)]));
    return value;
  };
  const tampered = visit(body as Json);
  return { body: tampered, recordId };
}

/**
 * Tampers JSON responses of pulls matching `pattern` until the returned stop function is called. H53: the browser's exact request is sent
 * directly to an allowlisted run origin (fetchAllowedDirect), never via route.fetch (deny proxy). A transport refusal or a non-2xx upstream is
 * pushed to `failures` (status + sanitized code only) so the caller fails fast; the browser then sees that status (or a network failure).
 */
export async function tamperPulls(context: BrowserContext, pattern: RegExp, variant: TamperVariant, otherAuthorHex: string, seen: string[], allowed: ReadonlySet<string>, failures: string[]): Promise<() => Promise<void>> {
  const handler = async (route: Route) => {
    if (route.request().method() !== 'GET') return route.continue();
    let upstream: DirectResponse;
    try { upstream = await fetchAllowedDirect(route, allowed); } catch (error) { failures.push((error as Error).message.slice(0, 160)); return route.abort('failed'); }
    if (upstream.status < 200 || upstream.status >= 300) {
      failures.push(`upstream ${upstream.status} ${upstreamErrorCode(upstream.body)}`);
      return route.fulfill({ status: upstream.status, headers: upstream.headers, body: upstream.body });
    }
    const text = upstream.body.toString('utf8');
    let json: Json;
    try { json = JSON.parse(text); } catch { return route.fulfill({ status: upstream.status, headers: upstream.headers, body: upstream.body }); }
    const result = tamperFirstE1Row(json, variant, otherAuthorHex);
    if (result.recordId) seen.push(result.recordId);
    return route.fulfill({ status: upstream.status, headers: upstream.headers, body: JSON.stringify(result.body) });
  };
  await context.route(pattern, handler);
  return async () => { await context.unroute(pattern, handler); };
}

/**
 * Lost accepted response: the request reaches the server (H53: sent directly to the allowlisted run origin, never route.fetch) but the
 * browser sees a network failure. Applies to the first matching POST only. Resolves with the upstream status (0 when the direct transport
 * refused/failed) and that request's body bytes.
 */
export async function loseFirstAcceptedResponse(context: BrowserContext, pattern: RegExp, allowed: ReadonlySet<string>): Promise<{ done: Promise<{ status: number; body: Buffer | null }> }> {
  let fired = false;
  let resolve!: (value: { status: number; body: Buffer | null }) => void;
  const done = new Promise<{ status: number; body: Buffer | null }>((r) => { resolve = r; });
  const handler = async (route: Route) => {
    if (fired || route.request().method() !== 'POST') return route.continue();
    fired = true;
    const body = route.request().postDataBuffer();
    const status = await fetchAllowedDirect(route, allowed).then((upstream) => upstream.status, () => 0);
    await route.abort('failed');
    resolve({ status, body });
    await context.unroute(pattern, handler);
  };
  await context.route(pattern, handler);
  return { done };
}
