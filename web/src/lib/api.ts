/**
 * Browser client for the gateway's web-app API (same origin, proxied). Sends the CSRF header the
 * gateway requires on state-changing requests, and turns error bodies into ApiError.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly param: string | null = null,
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const CSRF_COOKIE = "__Host-tg_csrf";

export function csrfToken(): string {
  if (typeof document === "undefined") return "";
  for (const part of document.cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === CSRF_COOKIE) return decodeURIComponent(rest.join("="));
  }
  return "";
}

export async function errorFrom(res: Response): Promise<ApiError> {
  let message = `Request failed (${res.status}).`;
  let code = "http_error";
  let param: string | null = null;
  try {
    const body = (await res.json()) as { error?: { message?: string; code?: string; param?: string | null } };
    if (body.error?.message) message = body.error.message;
    if (body.error?.code) code = body.error.code;
    param = body.error?.param ?? null;
  } catch {
    // not JSON
  }
  const retry = Number(res.headers.get("retry-after"));
  return new ApiError(res.status, code, message, param, Number.isFinite(retry) && retry > 0 ? retry : null);
}

export function apiFetch(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<Response> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = { accept: "application/json" };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET") headers["x-csrf-token"] = csrfToken();
  return fetch(path, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    credentials: "same-origin",
    cache: "no-store",
    signal: init.signal,
  });
}

/** JSON request; throws ApiError for non-2xx. 204 returns undefined. */
export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await apiFetch(path, init);
  if (!res.ok) throw await errorFrom(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const isApiError = (e: unknown, status?: number): e is ApiError => e instanceof ApiError && (status === undefined || e.status === status);
