/**
 * Accepts either a hostname or a `host:port` — URL.host carries the port, and an
 * allowlist entry is a hostname, so the port is stripped before comparing.
 * Side-effect free (unlike config.ts), so adapters can use it.
 */
export function hostnameOf(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1) || h; // IPv6 literal
  const colon = h.indexOf(":");
  return colon === -1 ? h : h.slice(0, colon);
}
