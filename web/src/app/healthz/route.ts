/**
 * Uptime check for the web app: 200 when this server is up and can reach the gateway's /health,
 * 503 otherwise. It says nothing about users or data, and it is not cached.
 */
import { gatewayUrl } from "@/lib/gateway";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  let gateway: "ok" | "unreachable" = "unreachable";
  try {
    const res = await fetch(`${gatewayUrl()}/health`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) gateway = "ok";
  } catch {
    // stays unreachable
  }
  return Response.json({ status: gateway === "ok" ? "ok" : "degraded", gateway }, { status: gateway === "ok" ? 200 : 503, headers: { "cache-control": "no-store" } });
}
