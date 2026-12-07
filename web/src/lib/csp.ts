/**
 * The web app's Content-Security-Policy, built per request with a fresh nonce (see proxy.ts).
 * Scripts run only with the nonce ('strict-dynamic' lets those scripts load the chunks and the
 * Firebase sign-in helper they need). Network access is limited to this origin, Firebase Auth,
 * the Auth Emulator in development, and the Sentry ingest host when error reporting is on.
 */
export interface CspOptions {
  nonce: string;
  /** next dev needs 'unsafe-eval' (React's dev tooling); production never does. */
  dev: boolean;
  /** e.g. "tokenguard-prod.firebaseapp.com": hosts the sign-in helper iframe. */
  firebaseAuthDomain: string | null;
  /** e.g. "127.0.0.1:9099" in development and tests. */
  emulatorHost: string | null;
  /** A Sentry DSN; only its host is used. */
  sentryDsn: string | null;
  /** The billing page: Razorpay Checkout's script, iframe and telemetry (that page only). */
  razorpay?: boolean;
}

const hostOf = (value: string | null): string | null => {
  if (!value) return null;
  try {
    return new URL(value).host || null;
  } catch {
    return null;
  }
};

const RZP_CHECKOUT = "https://checkout.razorpay.com";
const RZP_API = "https://api.razorpay.com";

/** Pages that open Razorpay Checkout. */
export const RAZORPAY_PAGE = /^\/app\/[^/]+\/billing\/?$/;

export function buildCsp(o: CspOptions): string {
  const authDomain = o.firebaseAuthDomain && /^[a-z0-9.-]+$/i.test(o.firebaseAuthDomain) ? o.firebaseAuthDomain : null;
  const emulator = o.emulatorHost && /^[a-z0-9.:[\]-]+$/i.test(o.emulatorHost) ? `http://${o.emulatorHost}` : null;
  const sentry = hostOf(o.sentryDsn);
  const directives: [string, ...string[]][] = [
    ["default-src", "'self'"],
    // Host sources are ignored next to 'strict-dynamic' (Checkout is loaded by a nonced script); kept for older browsers.
    ["script-src", "'self'", `'nonce-${o.nonce}'`, "'strict-dynamic'", ...(o.razorpay ? [RZP_CHECKOUT] : []), ...(o.dev ? ["'unsafe-eval'"] : [])],
    // Inline style attributes come from Radix positioning and the charts; style injection cannot run code.
    ["style-src", "'self'", "'unsafe-inline'"],
    ["img-src", "'self'", "data:", "blob:", ...(o.razorpay ? ["https://cdn.razorpay.com"] : [])],
    ["font-src", "'self'"],
    [
      "connect-src",
      "'self'",
      "https://identitytoolkit.googleapis.com",
      "https://securetoken.googleapis.com",
      ...(emulator ? [emulator] : []),
      ...(sentry ? [`https://${sentry}`] : []),
      ...(o.razorpay ? [RZP_API, "https://lumberjack.razorpay.com"] : []),
    ],
    (() => {
      const frames = [...(authDomain ? [`https://${authDomain}`] : []), ...(emulator ? [emulator] : []), ...(o.razorpay ? [RZP_API, RZP_CHECKOUT] : [])];
      return ["frame-src", ...(frames.length > 0 ? frames : ["'none'"])] as [string, ...string[]];
    })(),
    ["worker-src", "'self'", "blob:"],
    ["object-src", "'none'"],
    ["base-uri", "'self'"],
    ["form-action", "'self'"],
    ["frame-ancestors", "'none'"],
  ];
  // Upgrading would break plain-http development (and the emulator).
  if (!o.dev && !emulator) directives.push(["upgrade-insecure-requests"]);
  return directives.map((d) => d.join(" ")).join("; ");
}

/** A random nonce, base64 (works in any runtime). */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}
