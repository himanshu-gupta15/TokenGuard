/**
 * The client address for the gateway's per-IP limits: only the last X-Forwarded-For entry, the
 * one added by the proxy in front of this server (Vercel sets it; behind nginx or a load
 * balancer it is the address that proxy saw). Earlier entries are whatever the client sent.
 */
export function clientAddress(xff: string | null): string | null {
  const last = xff?.split(",").at(-1)?.trim();
  return last && /^[0-9a-fA-F:.]{2,45}$/.test(last) ? last : null;
}
