/**
 * Parakey: the only code that talks to the door system.
 *
 * Ported from the earlier membership app, whose calls were verified against the club's real door.
 * Single-item endpoints only:
 *
 *   GET    /access-keys?domainId&accessId&email
 *   POST   /access-keys/create
 *   DELETE /access-keys/:id
 *
 * Never the batch, sync or filter-delete endpoints: a declarative sync with a loose filter can
 * wipe real members' keys, and these are real doors.
 *
 * What the code depends on: grants are not idempotent, so always look up before creating; revoke
 * is idempotent (404 means already gone); Parakey sends its own invite email for a new key.
 */
import type { DoorAccess, GrantResult, RevokeResult } from "../ports.ts";

export type ParakeyConfig = {
  readonly baseUrl: string;
  /** From the environment. Never in code, a log or an error message. */
  readonly token: string;
  readonly domainId: string;
  readonly accessId: string;
  /** Prefix of the alias tag, so this club's keys are recognisable in Parakey's own admin. */
  readonly clubSlug: string;
  /**
   * Who may be given a key. During testing this is a short list, because the other default
   * creates real users in a real door system from made-up signups. "everyone" is a launch decision.
   */
  readonly allowedEmails: readonly string[] | "everyone";
  readonly fetch?: typeof fetch;
};

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** The fields of a refusal that say why; whatever else Parakey sends stays out of the logs. */
const REASON_FIELDS = ["message", "error", "code", "reason", "detail"] as const;

export function parakeyDoor(config: ParakeyConfig): DoorAccess {
  const send = config.fetch ?? fetch;

  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const response = await send(`${config.baseUrl}${path}`, {
      method,
      headers: { "Access-Token": config.token, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    // An empty body is fine (DELETE).
    return { status: response.status, json: await response.json().catch(() => null) };
  }

  async function existingKey(email: string, aliasTag: string): Promise<string | null> {
    const query = new URLSearchParams({ domainId: config.domainId, accessId: config.accessId, email });
    const { status, json } = await call("GET", `/access-keys?${query}`);
    if (status !== 200) throw new Error(`Parakey list failed (${status})`);
    const keys: unknown = Array.isArray(json) ? json : isRecord(json) ? json["items"] : [];
    if (!Array.isArray(keys)) return null;
    const key = keys.find((k): k is Json => isRecord(k) && k["aliasTag"] === aliasTag);
    return key && typeof key["id"] === "string" ? key["id"] : null;
  }

  const allowed = (email: string): boolean =>
    config.allowedEmails === "everyone" || config.allowedEmails.some((e) => e.trim().toLowerCase() === email.trim().toLowerCase());

  return {
    allows: allowed,

    /** Look up first, create only if absent, one retry. Never throws: the caller persists the outcome. */
    async grant({ email, personId, season }): Promise<GrantResult> {
      if (!allowed(email)) return { ok: false, skipped: true, error: "skipped: not on the test-phase allowlist" };
      const aliasTag = `${config.clubSlug}-${season}-${personId}`;
      let error = "unreachable";
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const existing = await existingKey(email, aliasTag);
          if (existing) return { ok: true, keyId: existing };
          const { status, json } = await call("POST", "/access-keys/create", {
            input: {
              access: { id: config.accessId },
              user: { email },
              aliasTag,
              // The season's last second in Sweden: 23:59:59 on 31 December, winter time (UTC+1),
              // so the key ends within the club's access for the season, which ends at New Year in
              // Swedish time. Parakey refused (400) a key that ended an hour later, on an access not
              // yet started; which of the two it objected to is not confirmed. Built from the season
              // number, never from a stored date: a date read back at local midnight and
              // serialised here would expire the key a day early east of UTC.
              expirationDate: `${season}-12-31T22:59:59.000Z`,
            },
            options: { sendPush: true },
          });
          if (status >= 200 && status < 300) {
            const nested = isRecord(json) ? json["access-key"] : null;
            const id = isRecord(json) && typeof json["id"] === "string" ? json["id"] : isRecord(nested) && typeof nested["id"] === "string" ? nested["id"] : null;
            // Created but the id was not where expected: recover it by looking the key up.
            const keyId = id ?? (await existingKey(email, aliasTag));
            return keyId ? { ok: true, keyId } : { ok: false, skipped: false, error: "created, but the key id could not be read" };
          }
          // Parakey's reason, when it gives one, so the log says why: only the top-level fields that
          // explain an error, never the whole body, so an account Parakey quotes in another field
          // stays out. A name or phone number inside one of these fields would pass, since scrub
          // masks only addresses and personnummer: no real refusal body has been seen yet, so look
          // at the first ones. The caller scrubs the reason before it is logged or stored.
          const reason = isRecord(json) ? REASON_FIELDS.filter((k) => typeof json[k] === "string").map((k) => `${k}=${String(json[k])}`).join(", ") : "";
          error = reason ? `Parakey create ${status}: ${reason}` : `Parakey create ${status}`;
        } catch (e) {
          error = message(e);
        }
      }
      return { ok: false, skipped: false, error };
    },

    async revoke(keyId): Promise<RevokeResult> {
      try {
        const { status } = await call("DELETE", `/access-keys/${encodeURIComponent(keyId)}`);
        return (status >= 200 && status < 300) || status === 404 ? { ok: true } : { ok: false, error: `Parakey delete ${status}` };
      } catch (e) {
        return { ok: false, error: message(e) };
      }
    },
  };
}
