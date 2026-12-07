/**
 * Restores placeholders in streamed text. A placeholder can be split anywhere across chunks
 * ("[[PII_EM" + "AIL_1]]"), so the tail that could still become one is held back and released
 * as soon as it completes or clearly is not a placeholder.
 */
import type { ChatChunk } from '../providers/types.js';
import type { PiiSession } from './session.js';

/**
 * A possibly unfinished placeholder (tolerant form) that runs to the end of the text. The type
 * part allows letters, digits, `_` and `-`, which covers built-in types and custom ones
 * ("CUSTOM_EMPLOYEE_ID"). Single character classes only: linear to test.
 */
const PARTIAL = /^\[{0,2}\s*(?:P(?:I(?:I(?:[\s_-]*(?:[A-Z][A-Z0-9_-]{0,44}(?:\s*(?:\d+(?:\s*\]?)?)?)?)?)?)?)?)?$/i;
/** Longest tail worth holding: "[[ PII_CUSTOM_<32-char name>_12345 ]" is under this. */
const MAX_HOLD = 72;

/** Where the held-back tail starts (text.length = nothing to hold). */
export function holdFrom(text: string): number {
  const min = Math.max(0, text.length - MAX_HOLD);
  for (let i = min; i < text.length; i++) {
    const c = text[i];
    const bracket = c === '[';
    // A bare placeholder ("PII_EMAIL_1") must start a word.
    const bare = (c === 'P' || c === 'p') && (i === 0 || !/\w/.test(text[i - 1] ?? ''));
    if ((bracket || bare) && PARTIAL.test(text.slice(i))) return i;
  }
  return text.length;
}

export class StreamRestorer {
  private pending = '';

  constructor(private readonly session: PiiSession) {}

  /** Adds streamed text; returns what can be sent now, restored. */
  push(text: string): string {
    this.pending += text;
    const at = holdFrom(this.pending);
    const ready = this.pending.slice(0, at);
    this.pending = this.pending.slice(at);
    return this.session.restore(ready);
  }

  /** The held tail, restored (end of the field). */
  flush(): string {
    const out = this.session.restore(this.pending);
    this.pending = '';
    return out;
  }

  get holding(): boolean {
    return this.pending.length > 0;
  }
}

/**
 * Restores whole chat chunks: content, refusal and each tool call's arguments, per choice.
 * Held text is released into the chunk that carries the choice's finish_reason, or by
 * `flush()` when the stream ends without one.
 */
export class ChunkRestorer {
  private readonly fields = new Map<string, { choice: number; field: 'content' | 'refusal' | 'tool'; tool: number; restorer: StreamRestorer }>();

  constructor(private readonly session: PiiSession) {}

  private restorer(choice: number, field: 'content' | 'refusal' | 'tool', tool = 0): StreamRestorer {
    const id = `${choice}:${field}:${tool}`;
    let entry = this.fields.get(id);
    if (!entry) {
      entry = { choice, field, tool, restorer: new StreamRestorer(this.session) };
      this.fields.set(id, entry);
    }
    return entry.restorer;
  }

  /** A restored copy of `chunk` (the original is not changed). */
  transform(chunk: ChatChunk): ChatChunk {
    return {
      ...chunk,
      choices: chunk.choices.map((choice) => {
        const index = choice.index ?? 0;
        const delta = choice.delta ? { ...choice.delta } : undefined;
        if (delta) {
          if (typeof delta.content === 'string') delta.content = this.restorer(index, 'content').push(delta.content);
          if (typeof delta.refusal === 'string') delta.refusal = this.restorer(index, 'refusal').push(delta.refusal);
          if (delta.tool_calls) {
            delta.tool_calls = delta.tool_calls.map((call, position) => {
              const args = call.function?.arguments;
              if (typeof args !== 'string' || !call.function) return call;
              const tool = typeof call.index === 'number' ? call.index : position;
              return { ...call, function: { ...call.function, arguments: this.restorer(index, 'tool', tool).push(args) } };
            });
          }
        }
        if (!choice.finish_reason) return { ...choice, ...(delta ? { delta } : {}) };
        return { ...choice, delta: this.release(index, delta ?? {}) };
      }),
    };
  }

  /** A chunk with everything still held (no finish_reason), or null if nothing is held. */
  /** `base` = the stream's id / object / created / model fields. */
  flush(base: Record<string, unknown>): ChatChunk | null {
    const choices = [...new Set([...this.fields.values()].filter((f) => f.restorer.holding).map((f) => f.choice))];
    if (choices.length === 0) return null;
    return { ...base, choices: choices.map((index) => ({ index, delta: this.release(index, {}), finish_reason: null })) };
  }

  /** Appends the choice's held text to `delta`. */
  private release(choice: number, delta: NonNullable<ChatChunk['choices'][number]['delta']>): NonNullable<ChatChunk['choices'][number]['delta']> {
    const out = { ...delta };
    for (const f of this.fields.values()) {
      if (f.choice !== choice || !f.restorer.holding) continue;
      const rest = f.restorer.flush();
      if (f.field === 'content') out.content = (typeof out.content === 'string' ? out.content : '') + rest;
      else if (f.field === 'refusal') out.refusal = (typeof out.refusal === 'string' ? out.refusal : '') + rest;
      else {
        const calls = [...(out.tool_calls ?? [])];
        const at = calls.findIndex((c, position) => (typeof c.index === 'number' ? c.index : position) === f.tool);
        const existing = at >= 0 ? calls[at] : undefined;
        if (existing) {
          const fn = existing.function ?? {};
          calls[at] = { ...existing, function: { ...fn, arguments: (typeof fn.arguments === 'string' ? fn.arguments : '') + rest } };
        } else {
          calls.push({ index: f.tool, function: { arguments: rest } });
        }
        out.tool_calls = calls;
      }
    }
    return out;
  }
}
