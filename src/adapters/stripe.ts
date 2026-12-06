/**
 * Payments through Stripe Checkout, on the club's own Stripe account, using Stripe's REST API
 * directly: two calls do not need an SDK.
 *
 * Not yet run against Stripe. The request fields and the signature scheme follow Stripe's
 * documentation (Checkout Sessions, "Verify webhook signatures manually"); verify in test mode
 * before the first real payment.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import { InvalidSignature } from "../ports.ts";
import type { CheckoutSession, CheckoutRequest, PaidEvent, Payments } from "../ports.ts";

/**
 * The API version every request asks for, so an upgrade of the account's default in the Dashboard
 * changes nothing here. Every webhook endpoint, test and live, must be a Snapshot destination on
 * this same version: `paidEvent` reads the session from `data.object`, which a Thin event does not
 * carry, and an event it cannot read is answered 200 and ignored. If the Dashboard offers only a
 * newer version when an endpoint is made, move this one forward to it (after Stripe's changelog for
 * Checkout Sessions) and make any other endpoint again on it: a destination's version is set only
 * when it is made.
 */
export const STRIPE_API_VERSION = "2026-11-18.endive";

export type StripeConfig = {
  /** sk_test_... or sk_live_...; from the environment, never from code. */
  readonly secretKey: string;
  /** whsec_...: the signing secret of the webhook endpoint. */
  readonly webhookSecret: string;
  readonly fetch?: typeof fetch;
};

/** How old a signed delivery may be. Stripe's own libraries use the same five minutes. */
const TOLERANCE_S = 300;

/** Cards confirm at once; the async event only fires for delayed methods, should one be enabled. */
const PAID_EVENTS = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** Header: t=<unix seconds>,v1=<hex hmac>[,v1=...]. The signed text is "<t>.<raw body>". */
export function verifySignature(rawBody: string, header: string, secret: string, now: Date): void {
  const parts = header.split(",").map((part) => part.split("=", 2));
  const timestamp = parts.find(([key]) => key === "t")?.[1] ?? "";
  if (!/^\d+$/.test(timestamp) || Math.abs(now.getTime() / 1000 - Number(timestamp)) > TOLERANCE_S) throw new InvalidSignature("timestamp missing or outside the tolerance");
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest();
  const matches = parts.some(([key, value]) => {
    if (key !== "v1" || !value || !/^[0-9a-f]{64}$/.test(value)) return false;
    return timingSafeEqual(Buffer.from(value, "hex"), expected);
  });
  if (!matches) throw new InvalidSignature("no matching v1 signature");
}

export function stripePayments(config: StripeConfig): Payments {
  const send = config.fetch ?? fetch;
  const live = config.secretKey.startsWith("sk_live_");
  if (!live && !config.secretKey.startsWith("sk_test_")) throw new Error("The Stripe key must be a secret key (sk_test_ or sk_live_)");

  return {
    live,

    async createCheckout(request: CheckoutRequest): Promise<CheckoutSession> {
      const form = new URLSearchParams({
        mode: "payment",
        success_url: request.successUrl,
        cancel_url: request.cancelUrl,
        customer_email: request.email,
        // The webhook has nothing but this to join a payment back to a signup.
        "metadata[household_id]": request.householdId,
      });
      request.lines.forEach((line, i) => {
        form.set(`line_items[${i}][quantity]`, "1");
        form.set(`line_items[${i}][price_data][currency]`, "sek");
        form.set(`line_items[${i}][price_data][unit_amount]`, String(line.amountKr * 100));
        form.set(`line_items[${i}][price_data][product_data][name]`, line.label);
      });
      const response = await send("https://api.stripe.com/v1/checkout/sessions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.secretKey}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "Stripe-Version": STRIPE_API_VERSION,
          // A retried request for the same household returns the same session, not a second one.
          "Idempotency-Key": `checkout-${request.householdId}`,
        },
        body: form,
        signal: AbortSignal.timeout(20_000),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok || !isRecord(body)) throw new Error(`Stripe checkout failed (HTTP ${response.status})`);
      const { id, url } = body;
      if (typeof id !== "string" || typeof url !== "string") throw new Error("Stripe checkout has no id or URL");
      return { id, url };
    },

    paidEvent(rawBody: string, signature: string, now: Date): PaidEvent | null {
      verifySignature(rawBody, signature, config.webhookSecret, now);
      const event: unknown = JSON.parse(rawBody);
      if (!isRecord(event) || typeof event["type"] !== "string" || !PAID_EVENTS.has(event["type"])) return null;
      const session = isRecord(event["data"]) ? event["data"]["object"] : null;
      if (!isRecord(session)) return null;
      // `completed` also fires for a delayed method that has not paid yet; only money counts.
      if (session["payment_status"] !== "paid") return null;
      const householdId = isRecord(session["metadata"]) ? session["metadata"]["household_id"] : null;
      const { id: checkoutId, amount_total: amount, currency } = session;
      if (typeof event["id"] !== "string" || typeof checkoutId !== "string" || typeof householdId !== "string" || typeof amount !== "number" || currency !== "sek") return null;
      return { eventId: event["id"], checkoutId, householdId, amountKr: Math.round(amount / 100), live: event["livemode"] === true };
    },
  };
}
