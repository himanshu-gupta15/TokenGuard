import { describe, expect, it } from "vitest";
import { buildCsp, newNonce } from "@/lib/csp";

const base = { nonce: "abc123==", dev: false, firebaseAuthDomain: "tg-prod.firebaseapp.com", emulatorHost: null, sentryDsn: null };
const directive = (csp: string, name: string) => csp.split("; ").find((d) => d.startsWith(`${name} `) || d === name);

describe("buildCsp", () => {
  it("allows scripts only with the nonce, and nothing inline or eval in production", () => {
    const csp = buildCsp(base);
    expect(directive(csp, "script-src")).toBe("script-src 'self' 'nonce-abc123==' 'strict-dynamic'");
    expect(csp).not.toContain("unsafe-eval");
    expect(directive(csp, "frame-ancestors")).toBe("frame-ancestors 'none'");
    expect(directive(csp, "object-src")).toBe("object-src 'none'");
    expect(directive(csp, "upgrade-insecure-requests")).toBeDefined();
  });

  it("lets the page reach Firebase Auth and frame only the auth domain", () => {
    const csp = buildCsp(base);
    expect(directive(csp, "connect-src")).toBe("connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com");
    expect(directive(csp, "frame-src")).toBe("frame-src https://tg-prod.firebaseapp.com");
  });

  it("adds the emulator (and no upgrade) in development, and eval only for next dev", () => {
    const csp = buildCsp({ ...base, dev: true, emulatorHost: "127.0.0.1:9099" });
    expect(directive(csp, "connect-src")).toContain("http://127.0.0.1:9099");
    expect(directive(csp, "script-src")).toContain("'unsafe-eval'");
    expect(directive(csp, "upgrade-insecure-requests")).toBeUndefined();
  });

  it("adds only the Sentry host, never the DSN's key", () => {
    const csp = buildCsp({ ...base, sentryDsn: "https://publickey123@o42.ingest.sentry.io/77" });
    expect(directive(csp, "connect-src")).toContain("https://o42.ingest.sentry.io");
    expect(csp).not.toContain("publickey123");
  });

  it("ignores values that could inject directives", () => {
    const csp = buildCsp({ ...base, firebaseAuthDomain: "evil.com; script-src *", emulatorHost: "x; default-src *", sentryDsn: "not a url" });
    expect(csp).not.toContain("evil.com");
    expect(csp).not.toContain("default-src *");
    expect(directive(csp, "frame-src")).toBe("frame-src 'none'");
  });

  it("makes a different nonce every time", () => {
    const a = newNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(newNonce()).not.toBe(a);
  });
});
