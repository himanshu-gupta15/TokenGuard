import { csrfToken, errorFrom } from "./api";
import { SseParser } from "./sse";
import type { ChatMessage, Inspection } from "./types";

export interface PlaygroundHandlers {
  onDelta: (text: string) => void;
  onInspection: (inspection: Inspection) => void;
  /** An error reported inside the stream (after it started). */
  onStreamError: (message: string) => void;
}

/** Streams one playground request. Throws ApiError if the request is refused before streaming. */
export async function streamPlayground(orgId: string, body: { model: string; messages: ChatMessage[]; temperature?: number }, handlers: PlaygroundHandlers, signal: AbortSignal): Promise<void> {
  const res = await fetch(`/api/app/orgs/${orgId}/playground/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream", "x-csrf-token": csrfToken() },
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
