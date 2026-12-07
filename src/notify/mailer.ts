/**
 * Outgoing email. ResendMailer sends through Resend's HTTP API; MemoryMailer keeps messages for
 * tests. Without RESEND_API_KEY there is no mailer: callers skip email and carry on.
 *
 * Email never decides whether an action succeeds: callers catch and log send failures. Logs
 * name the template, never the recipient or the body (both can hold personal data).
 */
import { z } from 'zod';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  /** Template name, for logs and tests ("invite", "payment_failed", ...). */
  tag: string;
  replyTo?: string;
}

export interface Mailer {
  send(message: EmailMessage): Promise<void>;
}

export class MailerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'MailerError';
  }
}

export interface ResendOptions {
  apiKey: string;
  from: string;
  baseUrl: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class ResendMailer implements Mailer {
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: ResendOptions) {
    this.fetcher = options.fetch ?? fetch;
  }

  async send(message: EmailMessage): Promise<void> {
    let res: Response;
    try {
      res = await this.fetcher(`${this.options.baseUrl.replace(/\/+$/, '')}/emails`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.options.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          from: this.options.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          tags: [{ name: 'type', value: message.tag }],
          ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch {
      throw new MailerError(0, 'The email service is unreachable.');
    }
    if (!res.ok) {
      const body = z.object({ message: z.string().optional() }).safeParse(await res.json().catch(() => null));
      throw new MailerError(res.status, `The email service refused the message (${res.status}${body.success && body.data.message ? `: ${body.data.message.slice(0, 200)}` : ''}).`);
    }
  }
}

/** Keeps every message (tests). `failing` makes send throw like an outage. */
export class MemoryMailer implements Mailer {
  readonly sent: EmailMessage[] = [];
  failing = false;

  async send(message: EmailMessage): Promise<void> {
    if (this.failing) throw new MailerError(503, 'memory mailer failing');
    this.sent.push({ ...message });
  }

  byTag(tag: string): EmailMessage[] {
    return this.sent.filter((m) => m.tag === tag);
  }
}
