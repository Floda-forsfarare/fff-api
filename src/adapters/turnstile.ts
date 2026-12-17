/**
 * Cloudflare Turnstile, the check on the fault report form that a person sent it. The widget on the
 * page gives the browser a token; the server asks Cloudflare whether it passes, with the secret key.
 * Each token passes once.
 */
import type { Captcha } from "../ports.ts";

const VERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export function turnstile(secret: string, send: typeof fetch = fetch): Captcha {
  return {
    async passes(token, clientIp) {
      if (!token) return false;
      try {
        const body = new URLSearchParams({ secret, response: token, ...(clientIp ? { remoteip: clientIp } : {}) });
        const response = await send(VERIFY, { method: "POST", body, signal: AbortSignal.timeout(5_000) });
        const answer = (await response.json()) as { success?: unknown };
        return response.ok && answer.success === true;
      } catch {
        return false;
      }
    },
  };
}
