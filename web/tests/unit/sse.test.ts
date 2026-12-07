import { describe, expect, it } from "vitest";
import { SseParser } from "@/lib/sse";

describe("SseParser", () => {
  it("joins events split across chunks, at any byte", () => {
    const stream = 'data: {"a":1}\n\nevent: tokenguard\ndata: {"b":2}\n\ndata: [DONE]\n\n';
    for (let cut = 0; cut <= stream.length; cut++) {
      const p = new SseParser();
      const events = [...p.push(stream.slice(0, cut)), ...p.push(stream.slice(cut))];
      expect(events).toEqual([
        { event: "message", data: '{"a":1}' },
        { event: "tokenguard", data: '{"b":2}' },
        { event: "message", data: "[DONE]" },
      ]);
    }
  });

  it("handles CRLF, comments, multi-line data and blocks without data", () => {
    const p = new SseParser();
    expect(p.push(": heartbeat\r\n\r\ndata: one\r\ndata: two\r\n\r\nevent: ping\n\n")).toEqual([{ event: "message", data: "one\ntwo" }]);
  });

  it("keeps an incomplete event until it ends", () => {
    const p = new SseParser();
    expect(p.push("data: partial")).toEqual([]);
    expect(p.push("\n\n")).toEqual([{ event: "message", data: "partial" }]);
  });
});
