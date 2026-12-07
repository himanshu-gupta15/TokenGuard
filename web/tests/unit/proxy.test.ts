import { describe, expect, it } from "vitest";
import { clientAddress } from "@/lib/client-address";

describe("clientAddress", () => {
  it("keeps only the entry the nearest proxy added", () => {
    expect(clientAddress("6.6.6.6, 203.0.113.7")).toBe("203.0.113.7");
    expect(clientAddress("203.0.113.7")).toBe("203.0.113.7");
    expect(clientAddress("2001:db8::1")).toBe("2001:db8::1");
  });

  it("drops anything that is not an address", () => {
    expect(clientAddress(null)).toBeNull();
    expect(clientAddress("")).toBeNull();
    expect(clientAddress("1.2.3.4, evil<script>")).toBeNull();
    expect(clientAddress("1.2.3.4, ")).toBeNull();
  });
});
