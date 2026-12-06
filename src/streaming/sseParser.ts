/**
 * Line-buffered Server-Sent Events parser (WHATWG event-stream rules).
 *
 * Upstream TCP chunks can end anywhere: in the middle of a line, between "\r" and "\n", or in
 * the middle of a multi-byte UTF-8 character; one chunk can also carry several events. The
 * parser keeps the unfinished tail and only emits complete events.
 */
export interface SseEvent {
  /** The `event:` field, if any (OpenAI-style streams don't use it). */
  event?: string;
  /** All `data:` lines of the event, joined with "\n". */
  data: string;
  id?: string;
}

export class SseParser {
  private readonly decoder = new TextDecoder('utf-8'); // strips a leading BOM
  private buffer = '';
  private dataLines: string[] = [];
  private eventName: string | undefined;
  private eventId: string | undefined;
  private hasData = false;

  /** Feeds bytes (or text) and returns the events completed by them. */
  push(chunk: Uint8Array | string): SseEvent[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    return this.drainLines(false);
  }

  /**
   * Call when the stream ends. A last event whose lines were complete but that lacks the final
   * blank line is still delivered; a cut-off last line is dropped (it is incomplete data).
   */
  end(): SseEvent[] {
    this.buffer += this.decoder.decode();
    const events = this.drainLines(true);
    const last = this.dispatch();
    if (last) events.push(last);
    return events;
  }

  private drainLines(final: boolean): SseEvent[] {
    const events: SseEvent[] = [];
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (ch !== '\n' && ch !== '\r') continue;
      // A "\r" at the very end may be the first half of "\r\n": wait for the next chunk.
      if (ch === '\r' && i === this.buffer.length - 1 && !final) break;
      const line = this.buffer.slice(start, i);
      if (ch === '\r' && this.buffer[i + 1] === '\n') i++;
      start = i + 1;
      const event = this.processLine(line);
      if (event) events.push(event);
    }
    this.buffer = this.buffer.slice(start);
    if (final) this.buffer = ''; // an unterminated last line is incomplete data
    return events;
  }

  private processLine(line: string): SseEvent | null {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) return null; // comment (keep-alive)
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'data':
        this.dataLines.push(value);
        this.hasData = true;
        break;
      case 'event':
        this.eventName = value;
        break;
      case 'id':
        if (!value.includes('\0')) this.eventId = value;
        break;
      default:
        break; // "retry" and unknown fields are ignored
    }
    return null;
  }

  private dispatch(): SseEvent | null {
    const event: SseEvent | null = this.hasData
      ? {
          data: this.dataLines.join('\n'),
          ...(this.eventName !== undefined ? { event: this.eventName } : {}),
          ...(this.eventId !== undefined ? { id: this.eventId } : {}),
        }
      : null;
    this.dataLines = [];
    this.eventName = undefined;
    this.hasData = false;
    return event;
  }
}
