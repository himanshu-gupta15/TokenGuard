import { describe, expect, it } from "vitest";
import { FALLBACK_PLANS, inr, STATUS_LABEL } from "@/lib/billing";
import { buildCsp, RAZORPAY_PAGE } from "@/lib/csp";

const base = { nonce: "abc123==", dev: false, firebaseAuthDomain: "tg-prod.firebaseapp.com", emulatorHost: null, sentryDsn: null };
const directive = (csp: string, name: string) => csp.split("; ").find((d) => d.startsWith(`${name} `) || d === name);

describe("Razorpay in the CSP", () => {
  it("only the billing page may frame and reach Razorpay", () => {
    const off = buildCsp(base);
    expect(off).not.toContain("razorpay");
    const on = buildCsp({ ...base, razorpay: true });
    expect(directive(on, "frame-src")).toBe("frame-src https://tg-prod.firebaseapp.com https://api.razorpay.com https://checkout.razorpay.com");
    expect(directive(on, "connect-src")).toContain("https://lumberjack.razorpay.com");
    expect(directive(on, "script-src")).toContain("'strict-dynamic'");
    expect(directive(on, "img-src")).toContain("https://cdn.razorpay.com");
    expect(directive(buildCsp({ ...base, firebaseAuthDomain: null, razorpay: true }), "frame-src")).not.toContain("'none'");
    expect(directive(buildCsp({ ...base, firebaseAuthDomain: null }), "frame-src")).toBe("frame-src 'none'");
  });

  it("matches the billing page path only", () => {
    expect(RAZORPAY_PAGE.test("/app/abc/billing")).toBe(true);
    expect(RAZORPAY_PAGE.test("/app/abc/billing/")).toBe(true);
    for (const p of ["/app/abc/settings", "/app/abc/billing/x", "/billing", "/app/billing/extra"]) expect(RAZORPAY_PAGE.test(p), p).toBe(false);
  });
});

describe("billing helpers", () => {
  it("formats paise as rupees with Indian grouping", () => {
    expect(inr(149_900)).toBe("₹1,499");
    expect(inr(1_499_000)).toBe("₹14,990");
    expect(inr(10_000_000_00)).toBe("₹1,00,00,000");
    expect(inr(5)).toBe("₹0.05");
    expect(inr(0)).toBe("₹0");
  });

  it("fallback plans mirror the gateway defaults", () => {
    expect(FALLBACK_PLANS.plans.map((p) => p.id)).toEqual(["free", "team", "enterprise"]);
    const team = FALLBACK_PLANS.plans[1];
    expect(team?.prices).toEqual({ monthly_paise: 149_900, yearly_paise: 1_499_000 });
    expect(team?.yearly_saving).toEqual({ paise: 149_900 * 12 - 1_499_000, percent: 16 });
    expect(Object.keys(STATUS_LABEL)).toHaveLength(10);
  });
});
