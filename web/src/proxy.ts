/**
 * Runs before every page:
 * - sets the Content-Security-Policy with a fresh nonce (Next.js reads it from the request
 *   header and applies it to its own scripts; the root layout passes it to next-themes);
 * - for /app and /admin, a fast, optimistic check: without a session cookie the browser goes to
 *   /signin straight away. This is not the authorization: the server layouts ask the gateway
 *   (which verifies the cookie with Firebase), and every API call is checked again.
 */
import { NextResponse, type NextRequest } from "next/server";
import { buildCsp, newNonce, RAZORPAY_PAGE } from "@/lib/csp";

const SESSION_COOKIE = "__Host-tg_session";
const PROTECTED = /^\/(app|admin)(\/|$)/;

export function proxy(request: NextRequest) {
  const nonce = newNonce();
  const csp = buildCsp({
    nonce,
    dev: process.env.NODE_ENV === "development",
    firebaseAuthDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN ?? null,
    emulatorHost: process.env.NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST ?? null,
    sentryDsn: process.env.NEXT_PUBLIC_SENTRY_DSN ?? null,
    razorpay: RAZORPAY_PAGE.test(request.nextUrl.pathname),
  });

  let response: NextResponse;
  if (PROTECTED.test(request.nextUrl.pathname) && !request.cookies.has(SESSION_COOKIE)) {
    const url = new URL("/signin", request.url);
    url.searchParams.set("next", `${request.nextUrl.pathname}${request.nextUrl.search}`);
    response = NextResponse.redirect(url);
  } else {
    const headers = new Headers(request.headers);
    headers.set("x-nonce", nonce);
    headers.set("content-security-policy", csp);
    response = NextResponse.next({ request: { headers } });
  }
  response.headers.set("content-security-policy", csp);
  return response;
}

export const config = {
  matcher: [
    {
      // Pages only: not the API proxy, build assets or static files.
      source: "/((?!api|_next/static|_next/image|favicon.ico|robots.txt|healthz).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
