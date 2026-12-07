import { csrfToken, errorFrom } from "./api";
import { SseParser } from "./sse";
import type { ChatMessage, Inspection } from "./types";

export interface PlaygroundHandlers {
  onDelta: (text: string) => void;
  onInspection: (inspection: Inspection) => void;
  /** An error reported inside the stream (after it started). */
  onStreamError: (message: string) => void;
}

export interface PlaygroundRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
}

export type PlaygroundStream = (body: PlaygroundRequest, handlers: PlaygroundHandlers, signal: AbortSignal) => Promise<void>;

/** Streams one playground request for an org (signed in). Throws ApiError if refused before streaming. */
export const streamPlayground = (orgId: string): PlaygroundStream => (body, handlers, signal) => streamChat(`/api/app/orgs/${orgId}/playground/chat`, { "x-csrf-token": csrfToken() }, body, handlers, signal);

/** Streams one request to the public demo (no sign-in). */
export const streamDemo: PlaygroundStream = (body, handlers, signal) => streamChat("/api/demo/chat", {}, body, handlers, signal);

async function streamChat(url: string, extraHeaders: Record<string, string>, body: PlaygroundRequest, handlers: PlaygroundHandlers, signal: AbortSignal): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream", ...extraHeaders },
    body: JSON.stringify(body),
    credentials: "same-origin",
    signal,
  });
  if (!res.ok || !res.body) throw await errorFrom(res);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  const parser = new SseParser();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (const ev of parser.push(value)) {
      if (ev.event === "tokenguard") {
        handlers.onInspection(JSON.parse(ev.data) as Inspection);
        continue;
      }
      if (ev.data === "[DONE]") continue;
      const chunk = JSON.parse(ev.data) as { choices?: { delta?: { content?: string | null } }[]; error?: { message?: string } };
      if (chunk.error) handlers.onStreamError(chunk.error.message ?? "The provider failed mid-answer.");
      const text = chunk.choices?.[0]?.delta?.content;
      if (text) handlers.onDelta(text);
    }
  }
}
