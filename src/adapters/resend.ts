/**
 * Mail through Resend's HTTP API, with fetch: one call per message, no SDK.
 *
 * The outbox id travels as the Idempotency-Key, so a message sent again within Resend's 24 hours
 * (a drain that died after sending and before recording it) is delivered once.
 */
import { MailRefused } from "../ports.ts";
import type { Mailer } from "../ports.ts";

export type ResendConfig = {
  /** re_...; from the environment, never from code. */
  readonly apiKey: string;
  /** "Name <address>", on a domain verified in Resend. */
  readonly from: string;
  readonly replyTo?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
};

const nextUtcMidnight = (at: Date): Date => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1));

export function resendMailer(config: ResendConfig): Mailer {
  const send = config.fetch ?? fetch;
  const now = config.now ?? (() => new Date());

  return {
    async send(mail) {
      const response = await send("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json", "Idempotency-Key": mail.idempotencyKey },
        body: JSON.stringify({
          from: config.from,
          to: [mail.to],
          subject: mail.subject,
          text: mail.text,
          ...(mail.html ? { html: mail.html } : {}),
          // Inline images: shown in the HTML by their content id, as cid:<content_id>.
          ...(mail.inline?.length ? { attachments: mail.inline.map((image) => ({ content: image.base64, filename: image.filename, content_id: image.contentId, content_type: image.contentType })) } : {}),
          ...(config.replyTo ? { reply_to: config.replyTo } : {}),
        }),
        signal: AbortSignal.timeout(config.timeoutMs ?? 15_000),
      });
      // Read to its end either way, so the connection is reused.
      const body: unknown = await response.json().catch(() => null);
      if (response.ok) return;

      const name = typeof body === "object" && body !== null && typeof (body as Record<string, unknown>)["name"] === "string" ? String((body as Record<string, unknown>)["name"]) : "";
      // The status and Resend's error name only: its message can quote the address back.
      const what = `Resend ${response.status}${name ? ` ${name}` : ""}`;
      // The daily quota is a UTC calendar day; the monthly one follows the billing cycle, so look again tomorrow.
      if (name === "daily_quota_exceeded") throw new MailRefused(what, nextUtcMidnight(now()));
      if (name === "monthly_quota_exceeded") throw new MailRefused(what, new Date(now().getTime() + 24 * 3_600_000));
      // Too many requests a second: wait as long as Resend asks, a minute if it does not say.
      if (name === "rate_limit_exceeded") throw new MailRefused(what, new Date(now().getTime() + 1000 * (Number(response.headers.get("retry-after")) || 60)));
      // A key or a sender domain not set up yet: no message can go until a person fixes it, and none
      // should be given up meanwhile. Look again in an hour.
      if (response.status === 401 || response.status === 403) throw new MailRefused(what, new Date(now().getTime() + 3_600_000));
      // Requests Resend will never take, whatever the time: the message itself is wrong.
      if (response.status === 400 || response.status === 422 || name === "invalid_idempotent_request") throw new MailRefused(what);
      // 409 while a twin is in flight, another 429, 5xx, the network: another attempt may work.
      throw new Error(what);
    },
  };
}
