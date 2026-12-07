import { describe, expect, it } from "vitest";
import { safeNext } from "@/lib/redirect";

describe("safeNext", () => {
  it("keeps same-site paths with their query and hash", () => {
    expect(safeNext("/app/org_1/keys")).toBe("/app/org_1/keys");
    expect(safeNext("/invite?x=1#token=abc")).toBe("/invite?x=1#token=abc");
  });

  it.each([
    ["missing", null],
    ["empty", ""],
    ["absolute URL", "https://evil.example/app"],
    ["protocol-relative", "//evil.example"],
    ["backslash", "/\\evil.example"],
    ["tab inside //", "/\t/evil.example"],
    ["newline inside //", "/\n/evil.example"],
    ["javascript:", "javascript:alert(1)"],
    ["relative", "app"],
  ])("falls back for %s", (_name, value) => {
    expect(safeNext(value)).toBe("/app");
    expect(safeNext(value, "/admin")).toBe("/admin");
  });

  it("normalises dot segments without leaving the site", () => {
    expect(safeNext("/app/../admin")).toBe("/admin");
    expect(safeNext("/..//evil.example")).toBe("/app");
    expect(safeNext("/app/..//evil.example")).toBe("/app");
    expect(safeNext("/%2F%2Fevil.example")).toBe("/%2F%2Fevil.example");
  });
});
