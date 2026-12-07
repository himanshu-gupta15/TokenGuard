/**
 * Proxies /api/* to the gateway, so the browser talks to one origin and the gateway's __Host-
 * session cookies are first-party. Only the headers the API needs are forwarded each way; bodies
 * stream in both directions (the playground's server-sent events arrive as they are produced).
 */
import type { NextRequest } from "next/server";
import { clientAddress } from "@/lib/client-address";
import { gatewayUrl } from "@/lib/gateway";

export const dynamic = "force-dynamic";

const REQUEST_HEADERS = ["accept", "content-type", "cookie", "origin", "referer", "user-agent", "x-csrf-token", "x-request-id"];

const RESPONSE_HEADERS = /^(content-type|content-disposition|cache-control|retry-after|x-request-id|x-tokenguard-.+|x-ratelimit-.+)$/i;

async function proxy(req: NextRequest): Promise<Response> {
  const target = new URL(`${gatewayUrl()}${req.nextUrl.pathname}${req.nextUrl.search}`);
  const headers = new Headers();
  for (const name of REQUEST_HEADERS) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  const client = clientAddress(req.headers.get("x-forwarded-for"));
  if (client) {
    headers.set("x-forwarded-for", client);
    // With the shared secret the gateway takes this as the client IP (its per-IP limits would
    // otherwise see only this server). Never sent without the secret: it would be ignored.
    const secret = process.env.WEB_PROXY_SECRET;
    if (secret) {
      headers.set("x-tokenguard-proxy-secret", secret);
      headers.set("x-tokenguard-client-ip", client);
    }
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      // Required by Node's fetch to stream a request body.
      ...(hasBody ? { duplex: "half" } : {}),
      redirect: "manual",
      // No `cache` option: "no-store" makes fetch add Cache-Control: no-cache, which the gateway
      // reads as the client skipping the response cache.
      signal: req.signal,
    } as RequestInit);
  } catch {
    return Response.json(
      { error: { message: "The service is unavailable. Please retry.", type: "service_unavailable_error", code: "gateway_unreachable", param: null } },
      { status: 503 },
    );
  }
  const out = new Headers();
  upstream.headers.forEach((value, name) => {
    if (RESPONSE_HEADERS.test(name)) out.set(name, value);
  });
  for (const cookie of upstream.headers.getSetCookie()) out.append("set-cookie", cookie);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
