import "server-only";
import { cookies } from "next/headers";
import { gatewayUrl } from "./gateway";
import type { Me, OrgSummary } from "./types";

/** GET from the gateway on behalf of the signed-in browser (its cookies are forwarded). */
export async function gatewayGet(path: string): Promise<Response> {
  const jar = await cookies();
  const cookie = jar
    .getAll()
    .filter((c) => c.name.startsWith("__Host-tg_"))
    .map((c) => `${c.name}=${encodeURIComponent(c.value)}`)
    .join("; ");
  return fetch(`${gatewayUrl()}${path}`, { headers: { cookie, accept: "application/json" }, cache: "no-store" });
}

export type MeResult = { kind: "ok"; me: Me } | { kind: "signed_out" } | { kind: "unavailable" };

/** The real (server-side) session check: the gateway verifies the cookie with Firebase. */
export async function getMe(): Promise<MeResult> {
  let res: Response;
  try {
    res = await gatewayGet("/api/app/me");
  } catch {
    return { kind: "unavailable" };
  }
  if (res.status === 401 || res.status === 403) return { kind: "signed_out" };
  if (!res.ok) return { kind: "unavailable" };
  return { kind: "ok", me: (await res.json()) as Me };
}

export type OrgResult = { kind: "ok"; org: OrgSummary } | { kind: "not_found" } | { kind: "signed_out" } | { kind: "unavailable" };

export async function getOrg(orgId: string): Promise<OrgResult> {
  let res: Response;
  try {
    res = await gatewayGet(`/api/app/orgs/${encodeURIComponent(orgId)}`);
  } catch {
    return { kind: "unavailable" };
  }
  if (res.status === 404) return { kind: "not_found" };
  if (res.status === 401) return { kind: "signed_out" };
  if (!res.ok) return { kind: "unavailable" };
  return { kind: "ok", org: (await res.json()) as OrgSummary };
}
