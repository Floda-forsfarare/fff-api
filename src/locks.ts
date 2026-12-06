/**
 * The club's locks: who gets a key, to what, for how long. Today one kind, the member's key to the
 * clubhouse for the season, made in Parakey through the DoorAccess port. A booking's key for a stay
 * belongs here beside it when bookings are built. Called after every confirmed signup, whichever
 * checkout confirmed it (src/confirmation.ts).
 */
import { createHash } from "node:crypto";

import type { Deps } from "./deps.ts";
import { scrub } from "./log.ts";
import type { GrantResult } from "./ports.ts";

/**
 * The whole key step waits this long for Parakey: background work in a Worker gets about 30 s, and
 * the alert must be reached before that.
 */
export const GRANT_BUDGET_MS = 15_000;

/** One key: an address, the name the key is made under, and the key already made for it, if any. */
export type KeyHolder = {
  /** Lowercased, so a lookup finds the same key however the member typed it. */
  readonly address: string;
  /** Names the key in Parakey (its alias tag), so asking again finds the key instead of making a second. */
  readonly name: string;
  readonly keyId: string | null;
};

/** What became of one address: Parakey's answer, or null when it did not answer in time or was not asked. */
export type KeyOutcome = { readonly address: string; readonly result: GrantResult | null };

/** A key's name for an address alone, for a signup with nothing stored: the same address, the same key. */
export const keyNameForAddress = (address: string): string => `m${createHash("sha256").update(address).digest("hex").slice(0, 12)}`;

/**
 * The member's key to the clubhouse for the season, one per address. An address whose key is already
 * known is not asked about again. Never rejects: a key that could not be made is told to a person,
 * who makes it by hand.
 */
export async function grantMemberSeasonKeys(
  { door, alert, log }: Deps,
  signup: { readonly reference: string; readonly season: number; readonly holders: readonly KeyHolder[] },
): Promise<KeyOutcome[]> {
  const outcomes: KeyOutcome[] = [];
  const deadline = Date.now() + GRANT_BUDGET_MS;
  for (const holder of signup.holders) {
    if (holder.keyId) {
      outcomes.push({ address: holder.address, result: { ok: true, keyId: holder.keyId } });
      continue;
    }
    // Once the time is spent, an address the door would really ask Parakey about is not asked: a call
    // given up on could still make a key beside one the board makes by hand. One the door skips
    // without asking (off the allowlist) is still put to it, so its answer stays a quiet skip.
    const left = deadline - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result: GrantResult | null =
      left <= 0 && (door.allows?.(holder.address) ?? true)
        ? null
        : await Promise.race([
            door.grant({ email: holder.address, personId: holder.name, season: signup.season }).catch((error: unknown): GrantResult => ({ ok: false, skipped: false, error: error instanceof Error ? error.message : String(error) })),
            new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, left)))),
          ]).finally(() => clearTimeout(timer));
    outcomes.push({ address: holder.address, result });
    if (result === null) {
      // The call given up on may still finish, and make the key: the alert cannot say it was not made.
      log("error", "door.not_granted", { reference: signup.reference, skipped: false, error: "no answer from Parakey in time, or not asked once the time was spent" });
      await alert(
        "A clubhouse key may not have been created",
        `For signup ${signup.reference}, for one of its addresses (the spreadsheet's "Nyckel till" column) Parakey did not answer in time, or was not asked once the time was spent. Look in Parakey for a key on that address, and make one by hand only if there is none.`,
      ).catch(() => undefined);
      continue;
    }
    if (result.ok) {
      log("info", "door.granted", { reference: signup.reference });
      continue;
    }
    // Parakey's own words may quote the member back: scrubbed before they are logged or sent on.
    const error = scrub(result.error);
    log(result.skipped ? "info" : "error", "door.not_granted", { reference: signup.reference, skipped: result.skipped, error });
    if (!result.skipped) {
      await alert(
        "A clubhouse key could not be created",
        `For signup ${signup.reference}, the key for one of its addresses (the spreadsheet's "Nyckel till" column) could not be made: ${error}. Make it by hand in Parakey.`,
      ).catch(() => undefined);
    }
  }
  return outcomes;
}
