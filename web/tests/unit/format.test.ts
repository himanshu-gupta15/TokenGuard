import { describe, expect, it } from "vitest";
import { authErrorMessage } from "@/lib/auth-errors";
import { ApiError } from "@/lib/api";
import { compact, ms, num, pct, usd } from "@/lib/format";

describe("format", () => {
  it("shows money with more digits only for sub-cent values", () => {
    expect(usd(1234.5)).toBe("$1,234.50");
    expect(usd(0.00123)).toBe("$0.0012");
    expect(usd(0.0000053)).toBe("$0.0000053");
    expect(usd(0)).toBe("$0.00");
    expect(usd(null)).toBe("—");
    expect(usd(0.5, 6)).toBe("$0.500000");
  });

  it("formats counts, rates and durations", () => {
    expect(num(1234567)).toBe("1,234,567");
    expect(compact(15300)).toBe("15.3K");
    expect(pct(0.527)).toBe("52.7%");
    expect(pct(undefined)).toBe("—");
    expect(ms(42.4)).toBe("42 ms");
    expect(ms(1530)).toBe("1.53 s");
  });
});

describe("authErrorMessage", () => {
  it("maps Firebase codes and never shows raw ones", () => {
    expect(authErrorMessage({ code: "auth/invalid-credential" })).toBe("That email and password don't match.");
    expect(authErrorMessage({ code: "auth/something-new" })).toBe("Something went wrong. Please try again.");
    expect(authErrorMessage(new Error("boom"))).toBe("Something went wrong. Please try again.");
  });

  it("maps gateway codes, falling back to the gateway's message", () => {
    expect(authErrorMessage(new ApiError(409, "email_in_use", "x"))).toMatch(/Another account/);
    expect(authErrorMessage(new ApiError(400, "invalid_request", "Name is required."))).toBe("Name is required.");
  });
});
