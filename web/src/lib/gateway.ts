import "server-only";

/** Where the gateway is, from the server's point of view (read at runtime). */
export function gatewayUrl(): string {
  const url = process.env.GATEWAY_URL ?? "http://127.0.0.1:8080";
  return url.replace(/\/+$/, "");
}
