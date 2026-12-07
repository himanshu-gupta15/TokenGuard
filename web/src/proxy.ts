/**
 * Fast, optimistic check: pages under /app and /admin need a session cookie. Without one the
 * browser goes to /signin straight away. This is not the authorization: the server layouts ask
 * the gateway (which verifies the cookie with Firebase), and every API call is checked again.
 */
import { NextResponse, type NextRequest } from "next/server";

const SESSION_COOKIE = "__Host-tg_session";

export function proxy(request: NextRequest) {
  if (!request.cookies.has(SESSION_COOKIE)) {
    const url = new URL("/signin", request.url);
    url.searchParams.set("next", `${request.nextUrl.pathname}${request.nextUrl.search}`);
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/app/:path*", "/admin/:path*"],
};
