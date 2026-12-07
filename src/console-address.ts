// Startup hint for the browser console. The server binds every interface, so only
// the configured public origin (SUPERBASED_DIRECT_HTTPS_URL) is a trustworthy
// browser address; without it, name the path and listening port instead of guessing.
export function consoleAddressLine(publicOrigin: string, port: number): string {
  let origin = '';
  try {
    const url = new URL(publicOrigin.trim());
    const bindAll = url.hostname === '0.0.0.0' || url.hostname === '[::]';
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !bindAll) origin = url.origin;
  } catch { /* unset or malformed: fall through to the path-only hint */ }
  if (origin) return `[nstack] console: ${origin}/ui`;
  return `[nstack] console: open /ui at this server's address (listening on port ${port}); set SUPERBASED_DIRECT_HTTPS_URL to print the full URL`;
}
